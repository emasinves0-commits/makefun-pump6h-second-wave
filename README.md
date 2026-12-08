# Second-Wave Creator-Flow Momentum

A deterministic paper-trading bot for the make.fun pump.fun 6H replay sprint:
10 SOL of paper money, ranked by net PnL after every fee.

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/emasinves0-commits/makefun-pump6h-second-wave/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/emasinves0-commits/makefun-pump6h-second-wave/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Competition: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8

## Strategy

Every coin's tape is watched from its CreateEvent. A coin is bought only when
its recent tape shows broad, accelerating buy flow — several distinct buyers,
no single wallet dominating, net SOL flowing in faster in the newer half of
the window — and its creator has not sold. Two entry shapes are taken: fresh
momentum near the window high, and the second wave (a coin that ran, pulled
back at least 10%, then reclaimed its high on fresh inflow), which gets the
bigger stake. Buys start small and pyramid into strength, sized by the
curve's real SOL depth. Exits are layered: hard stop, tranche take-profit,
trailing stop, flow-fade exit, instant exit on a creator sell, and
time/staleness limits. Cheap guardrail probes on deep, quiet curves keep the
round-tripped coin count above the minimum bar, and a drawdown governor
halves stakes, then stops new entries, long before the drawdown guardrail
could bind.

The bot is a pure function of the replay batches: no clock, no randomness,
no network. Two runs over the same data emit byte-identical orders.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — the trading strategy and its parameters
- `vendor/makefun-bot.ts` — the kit's replay protocol shim, vendored as-is

Paper money only; no real funds are traded.
