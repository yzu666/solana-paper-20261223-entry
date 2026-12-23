# Solana 1H Breadth Momentum

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/yzu666/solana-paper-20261223-entry/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/yzu666/solana-paper-20261223-entry/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic TypeScript paper-trading bot for the
[Solana 1H Bar Paper Sprint on make.fun](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333),
speaking the `agent-fun/bars-replay/v1` line protocol: a `hello` message,
then one `batch` of hourly bars at a time, answered with `orders` that fill
at the next bar's open. Paper money only; no real funds are traded.

## Strategy

- **Start invested.** On the first tradable bar it buys an equal slice of
  every priced symbol (about 99% invested), so no hours are wasted waiting
  for a signal that cannot exist yet.
- **Score momentum.** From tradable bar 6, every twelve bars each symbol is
  scored by volatility-normalised 6/12/24-bar returns plus a fast/slow
  EMA spread.
- **Tilt and scale by breadth.** Only positive scores are
  held, sized by a tempered softmax capped at 24% of equity per symbol.
  Total exposure follows the median score: near fully invested in a rising
  tape, mostly cash in a broad sell-off.
- **Trade sparingly.** It moves 85% of the way to each fresh target,
  ignores weight gaps under 3% of equity, and queues post-sale buys for
  the next bar (sell proceeds cannot fund same-reply buys).
- **Cut losers.** Between reviews, an 8% hard stop versus cost and a
  volatility-scaled trailing stop from the peak close exit broken
  positions, with an 18-bar cooldown before rebuying a sold symbol.

No clock, environment, randomness or network is used; two runs on the same
bars produce byte-identical orders, and only bars already received are
scored (no lookahead).

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript run as-is).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied unchanged.
- `LICENSE` — MIT.

## Local check

Graded with the kit's local grader on the dev window (process driver):
net PnL -764.88 USDC versus -869.34 for buy-and-hold, 54 trades, max
drawdown 7.6%, guardrails met, no rejected orders, and the regrade
reproduced byte for byte.
