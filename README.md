# CoreAnchor — BTC scalp bot for the 4-hour race

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/itzalisha99/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/itzalisha99/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the make.fun "BTC scalp race on 1-minute bars" bounty. It trades
Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with $1,000 of
paper money, long only, every order filling at the next bar's open.

## The idea

I measured the dev window before writing any strategy. Two facts fell out:

1. **1-minute signals have no edge after costs.** A round trip pays about 6 bps in
   fees and slippage, and every fast signal I tested (dip buys, momentum buys,
   EMA reversion, both directions, holds of 15–120 bars) lost money on the dev
   window — the signals are worth roughly zero gross, so costs eat them.
2. **The drift pays.** The dev window rose 286 bps end to end. Being long captures
   it; sitting in cash does not.

So the bot does not chase signals. It holds one big core and one small sleeve:

- **Core — $850.** Bought once, early, when the 15-minute return is not in a cliff
  (above −50 bps), then held to the end. No stop: on both windows I tested, a
  stop sold the bottom and the re-buy came too late.
- **Sleeve — $100 at a time.** One slice, re-bought at least 6 bars after each
  sale, so the bot paces out the 20 trades the race bar demands. It sells when
  its book reaches the regime target: +20 / −25 bps, or 30 bars, while the
  15-minute return is up; +12 / −12 bps, or 12 bars, while it is down. The exits
  flip fast when the market falls, so the sleeve never rides a drop.
- **Top-up on sleeve sales.** A partial sell worth under $100 at the latest close
  is rejected by the replay, so a sleeve sale adds a sliver of the core to reach
  $100.10. (When the sleeve is the whole position no top-up is needed: emptying
  the position skips the minimum.)

Everything is a pure function of the bars: no clock, no randomness, no environment,
no network. Two runs on the same data produce the same orders.

## Measured results (grade-local, dev window, 1,440 bars)

- **Net PnL: +$5.42** — above $0, so the entry passes the dev gate and races.
- **203 trades, 0 rejected**, max drawdown 3.40% (race bar: ≥20 trades, ≤25% drawdown).
- Same design on the earlier flat 24-hour window (+15 bps drift): −$16.77, 185 trades,
  0 rejected, max drawdown 2.52% — the loss there is the core riding a −200 bps
  4-hour block fall, a regime where every long bot loses; the sleeve costs about
  $2 per 4-hour block. Honest numbers, not a cherry-picked window.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

`main.ts` is the entrypoint (Node 22, erasable TypeScript, standard library only).
`vendor/makefun-bars.ts` is the kit's SDK shim, copied byte for byte.

## License

MIT — see `LICENSE`.
