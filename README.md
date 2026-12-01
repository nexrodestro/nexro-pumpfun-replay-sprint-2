# nexro-pumpfun-replay-sprint-2 — "rq-ladder rider", sprint edition

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/nexrodestro/nexro-pumpfun-replay-sprint-2/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/nexrodestro/nexro-pumpfun-replay-sprint-2/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Paper bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) (`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`). Free to enter,
winner-take-all, prize only for net PnL > 0 SOL after every fee on the
6-hour final window recorded after entries close.

Strategy: buy the real-SOL cross upward through 8 SOL on coins with
dispersed buyers, positive net flow, creator never sold, price near its
recent high; pyramid to 1.5 SOL at real-SOL rungs 16/32; sell all at
+22% take profit, -8% stop, trailing stop once +12%, dump-flow/stale
exits, 1500-slot max hold; drawdown guard halts new entries at -25%
equity. Fully deterministic — no clock, no randomness, no I/O.

Dev grade (frozen dev window, dataset b661ceee…): net PnL +0.635 SOL,
126 round trips, 109 coins, win 26%, max drawdown 3.6%, fees 0.71 SOL.
Stress (20 rebuilt copies): median -0.915 SOL, 0/20 positive — the dev
score leans on a few coins, so on the unseen final window this is a
near-breakeven diversified ticket, not a proven edge.

## Run

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree --json
```
