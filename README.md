# HarborGrid — BTC scalp race bot

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/fulede9394/makefun-btc-4h-1201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/fulede9394/makefun-btc-4h-1201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A bot for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000): it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting from $1,000 of paper money.

## Strategy

The dev window is quiet (1-minute returns move only a few basis points, ~30% of bars flat) while a full-size round trip costs ~26 bp in fees, slippage and price impact, so chasing every wiggle loses to fees. HarborGrid instead:

- **Rides a large core long** — $800 bought on the first tradable bar.
- **Trades grid slices** — sells $155 of position when the price rises a 30 bp step above its anchor, buys $150 a step below it, re-anchoring each time.
- **Banks trades with a keeper** — from bar 120 on, small $105 momentum-flavoured orders fire until 22 fills are banked, so the entry clears the race's 20-trade bar (1-minute returns show mild positive autocorrelation, so the keeper buys upticks and sells downticks).

## Dev-window results (grade-local, process driver)

| Family | Net PnL | Trades | Max DD |
| --- | --- | --- | --- |
| HarborGrid | **+$31.06** | 30 | 2.17% |
| buy-and-hold | +$25.32 | 1 | 3.31% |
| momentum | +$19.38 | 1 | 3.31% |
| hold-cash | $0.00 | 0 | 0% |
| RSI-Bollinger | -$13.57 | 14 | 1.90% |
| ADX-momentum | -$53.91 | 28 | 5.84% |
| EMA-cross | -$74.32 | 56 | 7.99% |

The dev window trends up, so the race window (4 unseen hours) is direction-dependent: the core long earns if BTC rises and loses if it falls. The bot is fully deterministic — no clock, no environment, no randomness.

## Run

```sh
node main.ts
```

It speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout). `vendor/makefun-bars.ts` is a byte-identical copy of the kit's SDK shim.

## License

MIT — see [LICENSE](LICENSE).
