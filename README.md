# Pump.fun 6H Paper Sprint bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg?repo=Anggit98tkj/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg?repo=Anggit98tkj/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the make.fun bounty [Pump.fun 6H Paper Sprint (Dec 16)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911): trade 10 SOL of paper money on a live six hour pump.fun replay, ranked by net PnL after fees, with a guardrail bar of round trips of at least 0.01 SOL on at least 20 coins and maximum drawdown of 50%.

## Strategy

Bonding curves decay: a coin picked at random, or because it just pumped, tends to lose money over the next few hundred slots once the roughly 1.25% curve fee each way is paid. So this bot trades option-like, small first and bigger only into proven strength:

- **Early bid entries.** Young curves (first few hundred slots) whose real SOL reserve is already building, with at least eight distinct buyers and buy volume at least twice sell volume. The first slice is tiny, capped by both the 1%-of-reserve order cap and a 0.04 SOL limit.
- **Burst entries.** Established curves breaking out hard (up at least 80% over 250 slots) on broad buying, entered the same small way.
- **Winner-only pyramiding.** Add-on buys happen only while a position is already up at least 12% and near its peak, building toward a 0.55 SOL target. Size concentrates in the minority of coins that keep running; the rest are stopped at -7% for a few thousandths of a SOL.
- **Mechanical exits.** Hard stop, exit if the creator sells, exit if the real reserve collapses, a trailing stop once well in profit, a profit-protection floor, and time stops so nothing is held stale.
- **Quota mode.** The 20-coin round-trip bar is tracked from the bot's own fills. Tail entries count toward it; if the bot falls behind pace, it tops up with minimum-size (0.016 SOL) trades on the oldest, most liquid, flattest curves, where the expected cost is little more than the fees.
- **Equity brakes.** Size shrinks both after losses and after building a lead worth protecting, keeping drawdown far below the 50% limit.

The bot is deterministic: orders are a pure function of the batches received, with no clock, randomness, or network access, so two executions produce identical action logs.

## Layout

- `main.ts` is the entrypoint and the whole strategy.
- `vendor/makefun-bot.ts` is the unmodified agent-fun/replay/v2 shim from the competition kit.
- `tools/backtest.ts` replays the strategy over the kit's published dev dataset with an approximation of the harness (two-slot latency, curve fees, tx fees, failed transactions, slippage guards, flattening at the end).

## Local backtest

On the kit dev dataset split into four consecutive six hour windows, with fills priced after the execution slot's events, net PnL was +0.567, -0.101, -0.036, and -0.122 SOL (mean +0.077 SOL per window), with 29 to 38 qualifying round trips per window and maximum drawdown under 3%. Pricing fills before the execution slot's events instead gives a mean of -0.120 SOL per window, so the result is sensitive to exact fill timing and past performance says nothing certain about the final window.

Run it with:

```sh
node tools/backtest.ts <kit-dataset-events-dir> [startOffsetSlots] [spanSlots] [after|before]
```
