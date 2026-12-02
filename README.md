# two-sleeve-stocks

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/encoderrrr/stocks-race-bot-01dec/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/encoderrrr/stocks-race-bot-01dec/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A two-sleeve trading bot for tokenized US stocks entered in make.fun's "Race a tokenized stock trading bot live for 24 hours" competition. It trades the xStocks NVDAx, QQQx, SPYx and TSLAx against USDC on 1-minute on-chain bars, starting with 1,000 USDC of paper money.

## Strategy

These four stocks drift in multi-hour waves and whipsaw on the minute scale, while a full-size round trip costs about 42 bps in fees, slippage and pool impact. So the bot earns its money one way and earns its trade count another:

- **Trend sleeve (the money):** buys a symbol when the 30-bar log return is above +0.10%, the 60-bar log return is positive, and the close sits above its 60-bar mean. It buys 50% of equity (the weight cap) and rides the position with a 1.2% trailing stop until the 120-bar trend breaks or the position falls 7% below cost. Cooldown 60 bars after an exit.
- **Dip sleeve (the trades):** works the volatile names (NVDA, TSLA) on the side. It buys sharp 15-bar dips (below −0.30%) inside a volatile hour (60-bar range above 0.5%) when the 240-bar trend is not down, at 8% of equity, and takes the bounce at +1.2% or cuts it at −1.0%. Cooldown 15 bars.
- The two sleeves hold independent sub-positions in the same symbol, reconciled against the fills each batch reports (matched by client id), so a dip trade never blocks a trend trade and a rejected order never leaves a phantom position behind.
- **Drawdown guard:** if equity ever falls 6% below its running peak, the bot flattens everything and halts trading for the rest of the window. No new entries in the last 120 bars.

## Dev-window result

Graded locally on the published dev window with the kit's own grader (`grade-local --driver process`):

| | |
| --- | --- |
| Net PnL | **+$15.67** |
| Trades | 40 |
| Max drawdown | 1.51% |
| Fees | $4.93 |

For comparison on the same window: buy-and-hold +$1.96, momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51, hold-cash $0.00. Two local runs produce byte-identical action logs (deterministic).

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout): one `hello`, then one batch per minute, one reply per batch. Node 22, standard library only; the protocol shim is vendored unchanged under `vendor/`.

## Files

- `main.ts` — the bot (entrypoint, written for this competition)
- `vendor/makefun-bars.ts` — the kit's protocol SDK shim, byte-identical copy
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet
