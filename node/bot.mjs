// Calm Crypto Basket — live bot for predicted-crypto-week-02 (Node 22+,
// standard library only).
//
// Objective: annualized MPPM(gamma = 10), 365 periods/year. Gamma 10
// punishes variance steeply ((gamma/2) * sigma^2) and scores any
// liquidation at the -100 floor, so this bot deliberately avoids the
// instruments that can liquidate: spot coins only, long-or-flat, paid in
// full. No leverage, no shorting, no hourly funding. Perpetuals
// (<BASE>-PERP.HYPERLIQUID) are in class for this race but are excluded by
// design — a spot basket cannot be liquidated.
//
// Race window: 2026-12-28T21:54Z to 2027-01-04T21:54Z (UTC daily splits).
// Staged, target-based plan (crypto trades 24/7, so phases are UTC days):
//   2026-12-29  tranche1        buy ~50% of target in each basket coin
//   2026-12-30  topup           buy to 100% of target; rotate out laggards
//   2026-12-31  rebalance       hold ~90% of target, refresh the basket
//   2027-01-01  trim            sell down to ~75% of target
//   2027-01-02  rebalance       back to ~85% if the trend still qualifies
//   2027-01-03  de-risk         sell down to ~55% of target
//   2027-01-04  final-trim      ~35% until 19:00Z, then FLATTEN everything
//                               19:00-21:00Z, ahead of the 21:54Z deadline.
// Flattening before the cut locks the result in cash: under gamma = 10 the
// last hours offer variance, not edge, and the closing sells are tagged
// fills themselves. Planned tagged fills with a 6-coin basket:
// ~6 + ~6 + ~3 + ~6 + ~3 + ~6 + ~6 + ~6 = ~42, far over the >= 10 gate.
// A late start still clears the gate: entering on Jan 3 gives ~6 buys plus
// ~6 closing sells. Every order is asset_class "crypto", market, gtc, and
// tagged mf1.<commit8>.<n> (>= 80% tagged gate, out_of_class_fills = 0).
//
// Universe: liquid spot majors — BTC, ETH, SOL, XRP, ADA, DOGE, LINK,
// AVAX, LTC, DOT — traded ONLY if listed by GET
// /v1/instruments?asset_class=crypto, re-read every live cycle, respecting
// each instrument's min_qty / qty_increment. A held coin that leaves the
// list (or leaves the candidate set) is reduce-only: sold to flat, never
// added to. Any unexpected short/perp position is covered reduce-only.
//
// Signal: daily closes from Kraken's public OHLC API (no key; the starter
// kit's default price source), spot from Kraken's public ticker mid, with
// Yahoo Finance's public crypto chart as fallback for both. predicted.gg
// serves no market quotes. A coin qualifies when price is above its 20-day
// mean and 14-day momentum is positive; coins are ranked by momentum per
// unit of 20-day realised volatility. The basket holds 6 coins (best
// near-qualifiers fill the six-coin floor at reduced size so the book
// stays diversified and the fill gate clears even in a trendless week),
// volatility-scaled, per-coin cap 15% of equity, gross cap 60% — and a
// single order never opens more than 15% of equity, inside the venue's
// 25%-per-order rule.
//
// Guards: minimum trade ~$1,200; per-coin stop-loss at -6% from tracked
// entry (blacklisted for the rest of that UTC day); equity below $97k
// halves targets and stops adds; below $94k flattens; equity above $103k
// trims targets to 70% to bank variance reduction. If public prices are
// unreachable the bot holds — except in flatten/brake states, where sells
// go out by held quantity and need no quote. No quote is ever invented.
//
// State: STATE_FILE persists the order counter, per-phase attempts, entry
// prices and stop-loss blacklists. The counter is incremented and saved
// BEFORE each order is sent, so client_order_ids are never reused across
// restarts. Trading is target-based per phase, so a restart (or a partial
// fill whose remainder is cancelled) re-derives the same target and tops
// up only the shortfall, capped at 4 attempts per coin per phase.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (live only; not needed
//                     at all when DRY_RUN=1)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
//   STATE_FILE        state path (default ./bot-state.json)
//   ONCE=1            run one cycle and exit
//   DRY_RUN=1         place no orders and need no key: try the public
//                     instruments list unauthenticated, fetch public
//                     prices, print the basket, intended orders and plan
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC cycle seconds (default 300)
//   DRY_EQUITY        equity assumed in DRY_RUN (default 100000)

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const SPOT_RE = /^[A-Z0-9]+-USD$/;

// Candidate spot majors in preference order. The live instruments list
// decides what is actually tradable; this list only bounds the universe
// to coins liquid enough for a gamma=10 book.
const CANDIDATES = [
  'BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD', 'ADA-USD',
  'DOGE-USD', 'LINK-USD', 'AVAX-USD', 'LTC-USD', 'DOT-USD',
];
// Kit-time majors, used ONLY to label the DRY_RUN plan when the public
// instruments list is unreachable without a key. Live trading never
// trades from this list.
const KIT_LISTED = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD', 'ADA-USD', 'DOGE-USD', 'LINK-USD', 'AVAX-USD', 'LTC-USD', 'DOT-USD'];

const MAX_GROSS_FRAC = 0.6; // gross spot value cap vs equity (no leverage)
const MAX_COIN_FRAC = 0.15; // per-coin cap vs equity; also the max buy size
const BASE_COIN_FRAC = 0.09;
const BASKET_MAX = 6;
const BASKET_MIN = 6; // six-coin floor: diversification + fill-gate margin
const STOP_LOSS = -0.06; // per coin, vs tracked entry price
const BRAKE_HALVE_BELOW = 97_000;
const BRAKE_FLATTEN_BELOW = 94_000;
const PROFIT_TRIM_ABOVE = 103_000;
const MAX_ATTEMPTS_PER_PHASE = 4;

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const warn = (msg) => console.warn(`[${new Date().toISOString()}] ${msg}`);

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function fetchJson(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', ...(init.headers ?? {}) },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function apiJson(cfg, path, init = {}) {
  return fetchJson(`${cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  }, 30_000);
}

// ---------- race calendar (UTC) ----------

/**
 * Trading phase for a UTC instant, or null outside the race window.
 * Target-based phases make a late start or a restart idempotent: the bot
 * simply moves the book toward that phase's scale of the basket target.
 */
function phaseFor(now = new Date()) {
  const date = now.toISOString().slice(0, 10);
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  switch (date) {
    case '2026-12-28':
      // Window opens 21:54Z; a small first tranche is allowed after that.
      return minutes >= 22 * 60 ? { name: 'tranche1', scale: 0.5 } : null;
    case '2026-12-29':
      return { name: 'tranche1', scale: 0.5 };
    case '2026-12-30':
      return { name: 'topup', scale: 1.0 };
    case '2026-12-31':
      return { name: 'rebalance', scale: 0.9 };
    case '2027-01-01':
      return { name: 'trim', scale: 0.75 };
    case '2027-01-02':
      return { name: 'rebalance', scale: 0.85 };
    case '2027-01-03':
      return { name: 'de-risk', scale: 0.55 };
    case '2027-01-04':
      if (minutes < 19 * 60) return { name: 'final-trim', scale: 0.35 };
      if (minutes <= 21 * 60) return { name: 'final-flatten', scale: 0 };
      return null; // after 21:00Z: deadline 21:54Z, do not churn
    default:
      return null;
  }
}

// ---------- public prices (no key) ----------

/**
 * Kraken daily closes + spot mid for one spot coin. assetVersion=1 makes
 * Kraken answer under the plain name (BTC/USD) instead of XXBTZUSD.
 * OHLC rows are [time, open, high, low, close, vwap, volume, count].
 */
async function krakenCoin(symbol) {
  const pair = symbol.replace('-', '/');
  const [ohlc, ticker] = await Promise.all([
    fetchJson(`https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${encodeURIComponent(pair)}&interval=1440`),
    fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${encodeURIComponent(pair)}`),
  ]);
  if (!ohlc.result) throw new Error(`Kraken OHLC ${symbol}: ${(ohlc.error ?? []).join(', ') || 'no result'}`);
  const rows = Object.values(ohlc.result).find((v) => Array.isArray(v)) ?? [];
  const closes = rows.map((r) => Number(r?.[4])).filter((c) => Number.isFinite(c) && c > 0);
  const t = ticker?.result?.[pair];
  const ask = Number(t?.a?.[0]);
  const bid = Number(t?.b?.[0]);
  const spot = ask > 0 && bid > 0 ? (ask + bid) / 2 : closes.at(-1);
  if (closes.length < 25 || !(spot > 0)) throw new Error(`Kraken ${symbol}: insufficient data`);
  return { closes, spot };
}

/** Yahoo Finance daily closes + spot for BTC-USD style symbols (fallback). */
async function yahooCoin(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=3mo&interval=1d`;
  const doc = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
    (c) => Number.isFinite(c) && c > 0,
  );
  const spot = Number(result?.meta?.regularMarketPrice) || closes.at(-1);
  if (closes.length < 25 || !(spot > 0)) throw new Error(`Yahoo ${symbol}: insufficient data`);
  return { closes, spot };
}

async function coinData(symbol) {
  try {
    return await krakenCoin(symbol);
  } catch (krakenErr) {
    try {
      return await yahooCoin(symbol);
    } catch {
      throw krakenErr;
    }
  }
}

// ---------- signal & sizing ----------

function analyse(symbol, closes, spot) {
  const last = closes.at(-1);
  const ma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
  const mom14 = last / closes.at(-15) - 1;
  const rets = [];
  for (let i = closes.length - 20; i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const volDaily = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  const volAnn = Math.max(volDaily * Math.sqrt(365), 0.2); // floor: a quiet tape must not invite oversizing
  return {
    symbol, spot, last, ma20, mom14, volAnn,
    score: mom14 / Math.max(volDaily * Math.sqrt(14), 1e-6), // vol-normalised momentum
    qualifies: last > ma20 && mom14 > 0,
  };
}

/**
 * Rank analysed coins, pick a 6-coin basket (best near-qualifiers fill
 * the minimum at reduced size), and size it under the gross/per-coin
 * caps. Returns Map symbol -> target fraction of equity at scale 1.0.
 */
function buildBasket(analysed) {
  const ranked = [...analysed].sort((a, b) => b.score - a.score);
  const qualifiers = ranked.filter((a) => a.qualifies).slice(0, BASKET_MAX);
  const basket = [...qualifiers];
  if (basket.length < BASKET_MIN) {
    for (const a of ranked) {
      if (basket.length >= BASKET_MIN) break;
      if (!basket.includes(a)) basket.push(a);
    }
  }
  const targets = new Map();
  basket.forEach((a, i) => {
    // Volatility scaling around a ~55% annualised-vol reference coin.
    const volScale = Math.max(0.5, Math.min(1.3, 0.55 / a.volAnn));
    const rankFactor = 1 - i * 0.05;
    const qualifierFactor = a.qualifies ? 1 : 0.6;
    const frac = Math.min(MAX_COIN_FRAC, BASE_COIN_FRAC * volScale * rankFactor * qualifierFactor);
    targets.set(a.symbol, { ...a, frac });
  });
  const gross = [...targets.values()].reduce((s, t) => s + t.frac, 0);
  if (gross > MAX_GROSS_FRAC) {
    for (const t of targets.values()) t.frac *= MAX_GROSS_FRAC / gross;
  }
  return { ranked, targets };
}

// ---------- instruments / account / positions ----------

function parseInstruments(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.instruments ?? doc?.data ?? [];
  const out = new Map();
  for (const it of items) {
    const symbol = String(it?.symbol ?? it?.name ?? '');
    if (!SPOT_RE.test(symbol)) continue; // spot only: perps excluded by design
    if (it?.asset_class && it.asset_class !== ASSET_CLASS) continue;
    out.set(symbol, {
      symbol,
      minQty: Number(it?.min_qty ?? 0) || 0,
      qtyIncrement: Number(it?.qty_increment ?? 0) || 0,
      priceIncrement: Number(it?.price_increment ?? 0) || 0,
    });
  }
  return out;
}

function parsePositions(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.positions ?? doc?.data ?? [];
  const out = new Map();
  for (const p of items) {
    const symbol = String(p?.symbol ?? '');
    if (!symbol) continue;
    out.set(symbol, {
      symbol,
      qty: Number(p?.qty ?? 0),
      qtyText: String(p?.qty ?? '0'),
      assetClass: p?.asset_class ?? null,
    });
  }
  return out;
}

// ---------- persistent state ----------

function loadState(path) {
  const fresh = { seq: 0, attempts: {}, entries: {}, blacklist: {} };
  if (!existsSync(path)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { ...fresh, ...parsed };
  } catch {
    warn(`state file ${path} unreadable; starting fresh (counter may collide — check before trading)`);
    return fresh;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path); // atomic: a crash never leaves a torn counter
}

// ---------- order helpers ----------

function decimalsOf(increment) {
  if (!(increment > 0)) return 6;
  const s = increment.toFixed(10).replace(/0+$/, '');
  return Math.min(8, (s.split('.')[1] ?? '').length);
}

function floorToIncrement(qty, increment) {
  if (!(increment > 0)) return Math.floor(qty * 1e6) / 1e6;
  return Math.floor(qty / increment + 1e-9) * increment;
}

async function placeOrder(cfg, state, orderRequest) {
  // Counter incremented and persisted BEFORE the order is sent: a crash or
  // a refused order burns the id rather than ever reusing it.
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  saveState(cfg.stateFile, state);
  const accepted = await apiJson(cfg, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, ...orderRequest }),
  });
  const status = accepted?.order?.status ?? 'accepted';
  const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  log(`${orderRequest.side} ${orderRequest.symbol} ${orderRequest.notional ? `$${orderRequest.notional}` : `qty ${orderRequest.qty}`} id=${clientOrderId} order=${orderId} status=${status}`);
  return accepted;
}

// ---------- main cycle ----------

async function gatherAnalysis(symbols) {
  const analysed = [];
  const spots = new Map();
  await Promise.all(symbols.map(async (symbol) => {
    try {
      const { closes, spot } = await coinData(symbol);
      spots.set(symbol, spot);
      analysed.push(analyse(symbol, closes, spot));
    } catch (err) {
      warn(`${symbol}: public price fetch failed (${err.message})`);
    }
  }));
  return { analysed, spots };
}

async function cycle(cfg, state) {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const phase = phaseFor(now);
  if (!phase) {
    log(`outside race window (${now.toISOString()}); holding`);
    return;
  }

  const [account, posDoc, instDoc] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
    apiJson(cfg, `/v1/instruments?asset_class=${ASSET_CLASS}`),
  ]);
  const equity = Number(account?.equity ?? account?.nav ?? account?.balance ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
  const positions = parsePositions(posDoc);
  const instruments = parseInstruments(instDoc);
  if (instruments.size === 0) throw new Error('no spot crypto instruments returned; refusing to trade blind');
  const listed = CANDIDATES.filter((s) => instruments.has(s));
  if (listed.length === 0) throw new Error('none of the candidate majors are listed; refusing to trade blind');

  // Drawdown / profit brakes override the phase scale.
  let scale = phase.scale;
  let allowBuys = phase.scale > 0;
  if (equity < BRAKE_FLATTEN_BELOW) {
    warn(`equity $${equity.toFixed(0)} < $${BRAKE_FLATTEN_BELOW}: flattening`);
    scale = 0; allowBuys = false;
  } else if (equity < BRAKE_HALVE_BELOW) {
    warn(`equity $${equity.toFixed(0)} < $${BRAKE_HALVE_BELOW}: halving targets, no adds`);
    scale *= 0.5; allowBuys = false;
  } else if (equity > PROFIT_TRIM_ABOVE && scale > 0) {
    log(`equity $${equity.toFixed(0)} > $${PROFIT_TRIM_ABOVE}: trimming targets to 70%`);
    scale *= 0.7;
  }

  const flattening = scale === 0;
  const { analysed, spots } = flattening
    ? { analysed: [], spots: new Map() }
    : await gatherAnalysis(listed);
  if (!flattening && analysed.length === 0) {
    warn('no usable public price data this cycle; holding (no invented quotes)');
    return;
  }
  const { targets } = flattening ? { targets: new Map() } : buildBasket(analysed);
  log(`phase=${phase.name} scale=${scale.toFixed(2)} equity=$${equity.toFixed(0)} basket=${[...targets.keys()].join(',') || '(flatten)'}`);

  const minTrade = Math.max(1200, equity * 0.012);
  const attemptKey = (symbol) => `${date}:${phase.name}:${symbol}`;

  // Desired USD value per candidate symbol (0 = flat / rotate out / stopped).
  const desired = new Map();
  for (const symbol of listed) {
    const t = targets.get(symbol);
    let value = t ? equity * t.frac * scale : 0;
    const entry = state.entries[symbol];
    const spot = spots.get(symbol);
    if (entry?.price > 0 && spot > 0 && spot / entry.price - 1 <= STOP_LOSS) {
      warn(`${symbol} stop-loss: spot ${spot} vs entry ${entry.price}; exiting, blacklisted today`);
      state.blacklist[symbol] = date;
      value = 0;
    }
    if (state.blacklist[symbol] === date) value = 0;
    desired.set(symbol, value);
  }
  // Held crypto outside the desired set (delisted, non-candidate, or a
  // perp this bot never opens): reduce-only to flat.
  for (const pos of positions.values()) {
    if (pos.qty !== 0 && !desired.has(pos.symbol)
        && (pos.assetClass === null || pos.assetClass === ASSET_CLASS)) {
      desired.set(pos.symbol, 0);
    }
  }

  for (const [symbol, targetValue] of desired) {
    const inst = instruments.get(symbol);
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const spot = spots.get(symbol);
    const currentValue = spot > 0 ? pos.qty * spot : 0;
    const delta = targetValue - currentValue;
    const closing = targetValue === 0 && pos.qty !== 0;
    if (!closing && Math.abs(delta) < minTrade) continue;
    if ((state.attempts[attemptKey(symbol)] ?? 0) >= MAX_ATTEMPTS_PER_PHASE) continue;

    let orderRequest = null;
    if (pos.qty < 0) {
      // Unexpected short (spot cannot short; a perp this bot never opens):
      // cover reduce-only by exact quantity.
      orderRequest = {
        symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market',
        qty: String(Math.abs(pos.qty)), time_in_force: TIME_IN_FORCE,
      };
    } else if (delta > 0 && allowBuys && inst && spot > 0) {
      const notional = Math.min(delta, equity * MAX_COIN_FRAC);
      if (notional < minTrade) continue;
      if (inst.minQty > 0 && notional / spot < inst.minQty) {
        warn(`${symbol}: $${notional.toFixed(0)} below min_qty ${inst.minQty}; skipping`);
        continue;
      }
      orderRequest = {
        symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market',
        notional: notional.toFixed(2), time_in_force: TIME_IN_FORCE,
      };
    } else if (pos.qty > 0 && (delta < 0 || closing)) {
      // Sell by coin qty, floored to qty_increment; a full close sends the
      // exact held qty so no dust position survives. A close needs no
      // quote, so flattening works even if public prices are down.
      let sellQty;
      if (closing || !(spot > 0)) {
        sellQty = pos.qtyText;
      } else {
        const raw = Math.min(pos.qty, Math.abs(delta) / spot);
        const floored = floorToIncrement(raw, inst?.qtyIncrement ?? 0);
        if (!(floored > 0) || (inst?.minQty > 0 && floored < inst.minQty)) continue;
        sellQty = floored.toFixed(decimalsOf(inst?.qtyIncrement ?? 0));
      }
      orderRequest = {
        symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market',
        qty: sellQty, time_in_force: TIME_IN_FORCE,
      };
    }
    if (!orderRequest) continue;

    state.attempts[attemptKey(symbol)] = (state.attempts[attemptKey(symbol)] ?? 0) + 1;
    saveState(cfg.stateFile, state);
    try {
      await placeOrder(cfg, state, orderRequest);
    } catch (err) {
      warn(`${symbol} order refused: ${err.message}`);
      continue;
    }
    // Track entry price for the stop-loss (spot at order time, value-weighted).
    if (orderRequest.side === 'buy' && orderRequest.notional && spot > 0) {
      const prev = state.entries[symbol];
      const prevValue = Math.max(currentValue, 0);
      const added = Number(orderRequest.notional);
      const price = prev?.price > 0 && prevValue > 0
        ? (prev.price * prevValue + spot * added) / (prevValue + added)
        : spot;
      state.entries[symbol] = { price, since: prev?.since ?? date };
    }
    if (closing) delete state.entries[symbol];
    saveState(cfg.stateFile, state);
  }
}

// ---------- dry run ----------

async function dryRun(cfg) {
  const equity = Number(process.env.DRY_EQUITY) || 100_000;

  // Verify the instruments shape live if the endpoint is public; fall back
  // to the kit-time majors, clearly labelled, if it needs a key. No key is
  // sent and no order is placed either way.
  let instruments = null;
  let instrumentsSource = 'kit-time assumed list (public instruments list unreachable without a key)';
  try {
    const doc = await fetchJson(`${cfg.baseUrl.replace(/\/+$/, '')}/v1/instruments?asset_class=${ASSET_CLASS}`, {}, 10_000);
    const parsed = parseInstruments(doc);
    if (parsed.size > 0) {
      instruments = parsed;
      instrumentsSource = `live public GET /v1/instruments?asset_class=${ASSET_CLASS} (${parsed.size} spot symbols)`;
    }
  } catch (err) {
    warn(`public instruments check failed (${err.message}); using assumed list for the plan only`);
  }
  if (!instruments) {
    instruments = parseInstruments(KIT_LISTED.map((symbol) => ({ symbol, asset_class: ASSET_CLASS })));
  }
  const listed = CANDIDATES.filter((s) => instruments.has(s));
  const { analysed } = await gatherAnalysis(listed);
  if (analysed.length === 0) throw new Error('dry run: no public price data reachable');
  const { ranked, targets } = buildBasket(analysed);

  console.log('DRY RUN — no orders, no API key used. Live bot re-reads GET /v1/instruments?asset_class=crypto with its key every cycle.');
  console.log(`Instruments: ${instrumentsSource}`);
  console.log(`Assumed equity $${equity.toFixed(0)}; commit8=${cfg.commit8}; tags would be mf1.${cfg.commit8}.<n>`);
  console.log('\nRanked coins (vol-normalised 14d momentum; qualify = above 20d mean and mom14 > 0):');
  for (const a of ranked) {
    const t = targets.get(a.symbol);
    console.log(
      `  ${a.symbol.padEnd(9)} spot=${a.spot} mom14=${(a.mom14 * 100).toFixed(2)}% ` +
      `volAnn=${(a.volAnn * 100).toFixed(1)}% score=${a.score.toFixed(2)} ` +
      `${a.qualifies ? 'QUALIFIES' : 'near     '} ` +
      (t ? `target=${(t.frac * 100).toFixed(1)}% ($${(equity * t.frac).toFixed(0)})` : 'not in basket'),
    );
  }
  const gross = [...targets.values()].reduce((s, t) => s + t.frac, 0);
  const n = targets.size;
  const phase = phaseFor() ?? { name: 'tranche1', scale: 0.5 };
  console.log(`\nBasket: ${n} coins, gross ${(gross * 100).toFixed(1)}% of equity at scale 1.0 (cap ${MAX_GROSS_FRAC * 100}%, per-coin cap ${MAX_COIN_FRAC * 100}%, spot only, no leverage)`);
  console.log(`Intended orders for the current phase (${phase.name}, scale ${phase.scale}), from flat:`);
  let seq = 0;
  for (const [symbol, t] of targets) {
    const notional = Math.min(equity * t.frac * phase.scale, equity * MAX_COIN_FRAC);
    seq += 1;
    console.log(`  buy ${symbol} notional=$${notional.toFixed(2)} asset_class=crypto type=market tif=gtc client_order_id=mf1.${cfg.commit8}.${seq}`);
  }
  console.log('Phase plan (UTC):');
  console.log(`  2026-12-29 tranche1     buy 50% of target x ${n} coins   -> ~${n} fills`);
  console.log(`  2026-12-30 topup        buy to 100% / rotate out         -> ~${n} fills`);
  console.log('  2026-12-31 rebalance    hold 90%, refresh basket         -> ~3 fills');
  console.log(`  2027-01-01 trim         sell to 75%                      -> ~${n} fills`);
  console.log('  2027-01-02 rebalance    back to 85% if trend qualifies   -> ~3 fills');
  console.log(`  2027-01-03 de-risk      sell to 55%                      -> ~${n} fills`);
  console.log(`  2027-01-04 final-trim   sell to 35%, then flatten 19-21Z -> ~${n * 2} fills`);
  console.log(`Planned tagged crypto fills: ~${n * 6 + 6} (gate >= 10, tagged >= 80%, out_of_class = 0)`);
  console.log(`Guards: min trade $${Math.max(1200, equity * 0.012).toFixed(0)}, stop-loss ${STOP_LOSS * 100}%/coin, brakes < $${BRAKE_HALVE_BELOW} halve/no-adds, < $${BRAKE_FLATTEN_BELOW} flatten, > $${PROFIT_TRIM_ABOVE} trim to 70%; spot long-or-flat only, no perps/leverage/funding/liquidation.`);
}

// ---------- entry ----------

async function main() {
  const dry = process.env.DRY_RUN === '1';
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    // Dry run needs no key at all and never sends one.
    apiKey: dry ? null : requiredEnv('CT_API_KEY'),
    commit8: (dry ? (process.env.RACE_COMMIT8?.trim() || '00000000') : requiredEnv('RACE_COMMIT8')).toLowerCase(),
    stateFile: resolve(process.env.STATE_FILE?.trim() || './bot-state.json'),
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300),
  };
  if (!COMMIT8_RE.test(cfg.commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');

  if (dry) {
    await dryRun(cfg);
    return;
  }
  const state = loadState(cfg.stateFile);
  log(`Calm Crypto Basket starting (asset_class=${ASSET_CLASS}, commit8=${cfg.commit8}, state=${cfg.stateFile}, seq=${state.seq})`);
  while (true) {
    try {
      await cycle(cfg, state);
    } catch (err) {
      warn(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
