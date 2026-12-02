# btc-race-24h-bot — NEON LEDGER

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/0xidan/btc-race-24h-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/0xidan/btc-race-24h-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A patient, long-only trend bot for make.fun's 24-hour cbBTC race. It trades
paper money ($1,000) against real on-chain cbBTC 1-minute bars — nothing is
traded for real.

## Strategy

Survive first, then profit:

- The 1-minute bars are aggregated into 15-minute bars inside the bot.
- Trend: EMA(9) vs EMA(21) on the 15-minute closes; a fresh upward cross is
  the entry signal, and a confirmed trend that is still on also admits the
  bot after a cooldown (covering a cross that happened while the
  indicators seeded, and re-entry after an exit in a surviving trend).
- Filter: RSI(14) must be under 70 to enter; past 75 the move is treated as
  exhausted and the position is closed.
- Risk: ATR(14) of the 15-minute bars sets a wide stop at entry − 2.5×ATR
  and a take-profit at entry + 6×ATR; an EMA cross back down exits
  regardless. (Local dev-window grades: the brief's tighter 1.5×/2× bands
  churned — 8 trades, net −$0.62 after $3.13 of fees. At 2.5×/6×: 4
  trades, net +$13.63, max drawdown 1.34%, still +$12.05 at 2× fees.)
- Size: ~1% of equity risked per trade (notional = risk / stop distance),
  capped by cash and the position weight cap. One open position, no
  leverage, no shorts.
- A full round trip costs ~26 bps in fees, slippage and price impact, so
  the bot never trades 1-minute noise.

Deterministic: float64 arithmetic only, no clock, no network, no files, no
randomness — the same bars produce the same orders on every run.

## Run it

The grader runs it as:

```sh
node main.ts
```

speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via
the vendored SDK shim in `vendor/makefun-bars.ts` (a byte-identical copy of
the kit's SDK, left out of the authorship counts by the competition rules).
