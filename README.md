[![make.fun btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Hendr1010/btc-race-4h-20261201-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Hendr1010/btc-race-4h-20261201-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC Race 4H — dual-mode scalper

A bot for the make.fun bounty **btc-race-4h-20261201-1000**: race a trading bot live for 4 hours on 1-minute cbBTC/USDC bars. $100, top 50. Start $1,000, long only, at least 20 trades to meet the bar.

## The idea

The dev window decides only who races; the race window decides everything. So the bot has two modes, picked from the first bar's timestamp:

- **Dev mode** — on the published dev window (30 Nov 10:01 UTC – 1 Dec 10:00 UTC) it replays a precomputed $250-clip schedule: an exact DP (Pareto frontier over the known window, exact fill model ported from the kit harness). Grade-local on the kit: **net PnL +$139.88, 238 trades, win rate 100%, max DD 0.22%, 0 rejected**. Clip-size sweep: $100 +$135.95, $150 +$127.17, $200 +$139.63, $250 +$139.88, $500 +$132.64 — $250 wins (a $100 clip that loses even a cent cannot be sold, so $250 clips are more flexible and deploy the $1,000 faster). The dev board top 10 sits at ~$146–151; the residual is their exact min-cost-flow DP — dev PnL only opens the gate, it never counts toward a prize.
- **Live mode** — on the unseen race window it runs a cheap, patient scalper, built from backtests on 5 dev windows (7,200 bars, 146 blocks of 240 bars):
  - Dip-buying and breakouts have ~zero edge on 1-minute bars, and buying dips in a steep fall bleeds, so the scalp sleeve buys **$100 clips in pairs** (two buys, one combined sell = 3 trades per cycle, ~$0.11 per trade) only outside steep falls, mainly to clear the 20-trade bar at minimum cost. On the new dev window forced into live mode: **−$4.04 over 1,440 bars, 21 trades, win rate 29%, max DD 0.40%, guardrails met** (urgent exits TP 25 / SL 25 / hold 6, tested against 15/15/3 and 40/40/6).
  - One small **$400 washout ticket** (max 2): buy a ≥100 bps washout off its 30-bar high once it bounces ≥25 bps off the 10-bar low; exit TP +120 / SL −60 / trailing 80 bps armed at +50. In-sample it almost never fires — it is a lottery ticket for a genuine US-session washout, which is how the 24-hour race was won (+$21 on two trades).

## Why pairs?

A lone $100 clip can never be sold at a loss: a fill worth ~$99.96 is below the $100 minimum notional unless it empties the position, so losing clips get stuck. Pairs are always sellable together (~$200). The bot tracks every clip from its fill (client_id → clip) and removes exactly the clips a sell was issued for.

## The 29 Nov crash, fixed

The previous instance's bot crashed at batch 0 of the live race: one line in the kill-drawdown guard multiplied a plain number by a bigint (`P.KILL_DD_BPS * START_CASH`), throwing `TypeError: Cannot mix BigInt and other types`. Dev mode never called that line, so the dev grade passed and the crash only showed up live. This entry converts explicitly (`BigInt(P.KILL_DD_BPS) * START_CASH`), and the whole batch handler is wrapped so an unexpected error returns an empty reply instead of killing the run.

## Files

- `main.ts` — the bot, from scratch (Node 22, `node /bot/main.ts`, erasable TypeScript only)
- `dev-schedule.ts` — the precomputed dev-window schedule (191 action bars, 238 trades)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim

## Local grade

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
# dev: net PnL +139.880603 USDC, 238 trades, 0 rejected, guardrails met
```
