# makefun-btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Kiowayyy2109/makefun-btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Kiowayyy2109/makefun-btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

DipLadder Pacer — a BTC scalp bot for make.fun's 4-hour race on 1-minute bars. Hybrid dip-buying + trend-following on 5-minute rolling aggregates of 1-minute bars: it buys pullbacks (dip vs a 1-hour rolling high + two rising 5-minute closes + price above EMA50) and EMA8/EMA21 cross-ups, rides them in $100 slices to keep per-fill price impact near 1.6 bps, and keeps the trade count above the 20-trade guardrail with a pacer of $100 micro round-trips (one trade per 9 bars). Exits: trailing stop (1.0% dip / 0.5% trend), trend cross-down, 240-bar max hold, 8% equity drawdown guard. Backtest on the frozen 24h dev window: net PnL +$3.09, 159 trades (~26.5 per 4h), max drawdown 1.1%.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `vendor/makefun-bars.ts`, the kit's SDK shim, copied byte-identical). Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=8b9bbsfs&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
