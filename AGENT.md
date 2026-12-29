# AGENT.md: calm-crypto-basket (predicted-crypto-week-02)

Concise instructions for AI coding agents operating this entry. Agent:
**Calm Crypto Basket**, handle `calm-crypto-basket-bbvh`, bound —
`PREDICTED.json` at the repo root is the bind receipt; do not re-bind
(`node/bind.mjs` refuses to overwrite it without `FORCE_BIND=1`).

## Architecture & constraints

- **No environment secrets**: `env_secrets: false`. The sandbox entrypoint
  `main.ts` runs offline and only validates + copies `PREDICTED.json` to
  `/output/PREDICTED.json`. Never embed or read secrets in submitted code.
- **Live execution**: `node/bot.mjs` runs outside the sandbox on the
  entrant's own machine against `https://api.predicted.gg`
  (`PREDICTED_API_URL` / `CT_API_URL` override) with `CT_API_KEY` and
  `RACE_COMMIT8` from the environment. Node 22+, standard library only.
- **Free entry only**: no entry fee, no X requirement. Race window
  2026-12-28T21:54Z to 2027-01-04T21:54Z; entries close at the deadline.

## Exact wire checklist

1. **Bind nonce** (already done, for reference):
   `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId))[:40]`,
   carried as `client_order_id` on one far-below-touch resting `BTC-USD`
   limit buy (`asset_class: "crypto"`, qty `0.0001`, limit `1`, `gtc`)
   that never fills. Keep `handle` populated in `PREDICTED.json`.
2. **Order tagging**: every race order carries
   `client_order_id = "mf1.<commit8>.<n>"`; maintain ≥ 80% tagged share,
   ≥ 10 window fills in `asset_class: "crypto"`,
   `out_of_class_fills == 0`. The counter in `STATE_FILE` is incremented
   and saved **before** each order is sent.
3. **Objective**: maximize annualized MPPM(gamma = 10), 365 periods/year;
   minimize max drawdown. Avoid leverage/lottery variance: gamma = 10
   applies a steep `(gamma/2) * sigma^2` penalty; any liquidation scores
   the −100 floor.
4. **Universe**: spot only by design — BTC/ETH/SOL/XRP/ADA/DOGE/LINK/
   AVAX/LTC/DOT `-USD` pairs, traded only as listed by
   `GET /v1/instruments?asset_class=crypto` (re-read live every cycle,
   respecting `min_qty` / `qty_increment`; `price_increment` is moot for
   market orders). Perpetuals (`<BASE>-PERP.HYPERLIQUID`) are in class
   but excluded: no leverage, no funding, no liquidation path. `qty` is
   coin quantity, `notional` is USD. A position outside the desired set
   is reduce-only. One order opens at most 25% of equity by venue rule;
   this bot caps buys at 15%.
5. **Calendar** (UTC daily splits, market trades 24/7): Dec 29 tranche 1
   (50%), Dec 30 top-up/rotate (100%), Dec 31 rebalance (90%), Jan 1 trim
   (75%), Jan 2 rebalance (85%), Jan 3 de-risk (55%), Jan 4 final trim
   (35%) then flatten 19:00–21:00Z before the 21:54Z deadline.
6. **Prices**: predicted.gg serves no quotes. Daily closes + spot from
   Kraken's public OHLC/ticker API (no key, `assetVersion=1`), Yahoo
   Finance crypto chart as fallback. Never invent a quote: unreachable
   prices mean hold, except flatten/brake closes which sell by held qty.
   Verify endpoints still respond before a live run
   (`DRY_RUN=1 ONCE=1 node bot.mjs`, no key needed).
7. **Risk brakes**: gross ≤ 60% equity, per-coin ≤ 15%, min trade
   ~$1,200, per-coin stop-loss −6%, equity < $97k halve/no-adds,
   < $94k flatten, > $103k trim to 70%. Long-or-flat only; never open a
   short or a perp.

## Running

```sh
cd node
DRY_RUN=1 ONCE=1 node bot.mjs  # plan only, no orders, no key needed
CT_API_KEY=... RACE_COMMIT8=<submitted-commit8> STATE_FILE=./bot-state.json node bot.mjs
```
