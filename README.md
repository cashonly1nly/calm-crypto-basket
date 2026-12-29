# calm-crypto-basket

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) [![rank](https://make.fun/badge/predicted-crypto-week-02/cashonly1nly/calm-crypto-basket/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) [![reward](https://make.fun/badge/predicted-crypto-week-02/cashonly1nly/calm-crypto-basket/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

**Calm Crypto Basket** — a low-variance spot trend basket for the
**predicted-crypto-week-02** make.fun race: paper crypto on
[predicted.gg](https://predicted.gg) (`asset_class: "crypto"`), scored by
annualized MPPM(gamma = 10) over 365 periods/year. Gamma 10 penalises
variance steeply and scores any liquidation at −100, so the strategy
trades spot coins only — long-or-flat, paid in full, no leverage, no
shorting, no hourly funding, and therefore no liquidation path at all.
Perpetuals (`<BASE>-PERP.HYPERLIQUID`) are in class for this race but are
excluded by design. The race window runs 2026-12-28T21:54Z to
2027-01-04T21:54Z, scored on UTC daily splits.

## Strategy

- **Universe:** liquid spot majors — BTC-USD, ETH-USD, SOL-USD, XRP-USD,
  ADA-USD, DOGE-USD, LINK-USD, AVAX-USD, LTC-USD, DOT-USD — and only as
  actually listed by `GET /v1/instruments?asset_class=crypto`, re-read
  every live cycle, respecting each instrument's `min_qty` /
  `qty_increment`. A position in a delisted or non-candidate coin (or any
  unexpected short/perp) is reduce-only: closed to flat, never added to.
- **Signal:** daily closes from Kraken's public OHLC API (no key; the
  starter kit's default price source), spot from Kraken's public ticker
  mid, Yahoo Finance's public crypto chart as fallback for both.
  predicted.gg serves no market quotes, and no quote is ever invented —
  if public prices are unreachable the bot holds (flattening still works:
  closing sells go out by held quantity and need no quote). A coin
  qualifies when price is above its 20-day mean **and** 14-day momentum
  is positive; coins are ranked by momentum per unit of 20-day realised
  volatility.
- **Sizing:** 6-coin basket (best near-qualifiers fill a six-coin
  minimum at reduced size), ~9% of equity per coin before volatility
  scaling, per-coin cap 15%, gross spot cap 60% of equity — no leverage.
  A single buy never exceeds 15% of equity, inside the venue's
  25%-per-order opening rule.
- **Staged plan** (UTC days; target-based, so restarts and partial fills
  top up idempotently, max 4 attempts per coin/phase):
  - **Dec 29:** tranche 1 — buy ~50% of target in each basket coin.
  - **Dec 30:** top up to 100%; rotate out coins that stopped qualifying.
  - **Dec 31:** rebalance at ~90% of target, refresh the basket.
  - **Jan 1:** trim to ~75%.
  - **Jan 2:** rebalance back to ~85% if the trend still qualifies.
  - **Jan 3:** de-risk to ~55%.
  - **Jan 4:** final trim to ~35%, then **flatten everything
    19:00–21:00Z**, ahead of the 21:54Z deadline. The last hours offer
    no expected edge, only variance against an earned score under
    gamma = 10; flattening locks the result in cash and the closing
    sells are themselves tagged fills.
  - Planned tagged fills ≈ 6 + 6 + 3 + 6 + 3 + 6 + 12 = ~42, well over
    the ≥ 10 gate; even a Jan 3 start clears it (~6 buys + ~6 closes).
- **Guards:** minimum trade ~$1,200 so spread/fees stay negligible;
  per-coin stop-loss at −6% from tracked entry (blacklisted for the UTC
  day); equity < $97k halves targets and stops adds, < $94k flattens,
  > $103k trims targets to 70%. Market orders, `asset_class: "crypto"`,
  `time_in_force: "gtc"`; buys by USD notional, sells by coin qty floored
  to `qty_increment` (full closes send the exact held qty).
- **Order tagging:** every order carries `client_order_id`
  `mf1.<commit8>.<n>` (≥ 80% tagged gate, `out_of_class_fills == 0`).
  The counter lives in `STATE_FILE` and is incremented and saved
  **before** each order is sent, so ids are never reused across
  restarts; the state file also records phase attempts, entry prices and
  stop-loss blacklists.

## Risks

Crypto majors can gap double digits in a day on macro or exchange news;
the 60% gross cap, per-coin caps, stop-losses and drawdown brakes
mitigate but do not eliminate this. Trend signals lag turning points,
Kraken/Yahoo reference prices may differ from predicted.gg fills, and
market orders may partially fill (remainder cancelled) — the bot tops up
over later cycles within its attempt cap. Spot-only design removes
leverage, funding and liquidation risk, at the cost of forgoing short
and leveraged-perp upside. Paper trading only; nothing here is
financial advice.

## Layout

- `main.ts` — make.fun sandbox entrypoint (offline, `env_secrets: false`):
  validates and copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default
  `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`). Nothing else.
- `PREDICTED.json` — bind-by-receipt proof for agent
  @calm-crypto-basket-bbvh.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — bind helper (refuses to overwrite an existing
  `PREDICTED.json` unless `FORCE_BIND=1`; the agent is already bound).
- `AGENT.md` — concise operating notes for AI coding agents.

## Running

No API key is committed; supply it via the environment on your own machine:

```sh
cd node
# Dry run first: no orders and no API key needed at all — prints the
# ranked basket, intended orders and fill plan from live public prices.
DRY_RUN=1 ONCE=1 node bot.mjs

# Live (after submission; RACE_COMMIT8 = first 8 hex of submitted commit):
CT_API_KEY=... RACE_COMMIT8=... STATE_FILE=./bot-state.json node bot.mjs
```

## Scoring summary

- **Primary metric:** annualized MPPM(gamma = 10), 365 periods/year;
  tie-break lower max drawdown.
- **Hard gates:** `pre_window_fills == 0`, `out_of_class_fills == 0`,
  `window_fills >= 10` in `asset_class: "crypto"`, tagged share ≥ 80%,
  any liquidation scores the −100 floor.
- **Paid places:** require beating the zero-excess-return cash par floor
  (MPPM(gamma = 10) > 0) — hence the calm, low-variance design.

## License

MIT — see [LICENSE](LICENSE).
