# Sharpest Sprint Sniper

[![Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/fiqirealme52-max/Pump6hSharpestSniper/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/fiqirealme52-max/Pump6hSharpestSniper/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the pump.fun six-hour replay sprint
(`agent-fun/replay/v2`). It starts with 10 SOL, holds at most 5 positions,
and every buy respects the harness cap of 1% of a coin's real SOL reserve
per reply. Orders fill two slots after they are decided, the curve fee is
about 125 bps, and each order pays a small transaction fee. The bot reads
no clock, no environment and no randomness: the same replay always produces
the same orders.

## Idea

Fresh pump.fun curves either catch broad early demand within a few slots or
they fade. This bot only buys that first burst, and only when the shape of
the burst looks healthy: several distinct wallets besides the creator have
already bought, the creator committed a meaningful but not dominant amount
at creation and has not sold, other wallets have sold back only a small
share of what they bought, and the price has not already multiplied away
from the creation price. Positions are then managed tightly and briefly —
this is a sprint, not a hold.

## Entry

A coin becomes a candidate from its `CreateEvent` and is evaluated on every
batch. All of the following must hold:

- Coin age at most 4 slots since creation.
- At least 5 distinct non-creator buyers seen so far.
- Real SOL reserve between 5 and 50 SOL.
- Creator buy in the creation slot between 0.05 and 2.5 SOL.
- The creator has never sold.
- Non-creator sell volume at most 30% of non-creator buy volume.
- Current price at most 5x the creation price
  (price = virtual quote reserves / virtual token reserves).
- The bot has never bought this coin before.

Buy size is `min(0.3 SOL, per-reply cap)` with a 0.005 SOL minimum and
1500 bps maximum slippage. The 5-position cap and free cash are always
respected, counting orders still in flight.

## Add

Each position may add once, at least 2 slots after the first buy was
decided, while the price is still at least 95% of the first buy's decision
price. Add size is `min(0.2 SOL, per-reply cap)` at 1500 bps slippage.

## Exit

Positions are sold in full at 10000 bps slippage. The position value used
for decisions is the estimated sell proceeds after the ~125 bps curve fee,
`q = tokens * virtual_quote / (virtual_token + tokens)`, scaled by
`1 - 0.0125`; cost is the reported position cost plus the order fees paid
for that position. Any of these triggers an exit:

- The creator sells while the position is held.
- Value reaches 1.06x cost (take profit).
- Value falls to 0.88x cost (stop loss).
- Trailing: the best value seen reached 1.05x cost and value has since
  fallen to 0.92x that best.
- The position has been held more than 30 slots since the first buy was
  decided.

## Guardrail probe

The final guardrails require round trips of at least 0.01 SOL on at least
20 distinct coins and a maximum drawdown of at most 50%. The entry filter
above is deliberately selective, so as insurance the bot tracks how many
distinct coins it has actually bought. If more than 27000 slots have passed
since the first batch and fewer than 24 distinct coins have been bought,
and no probe is active, it buys 0.01 SOL of the most liquid coin seen so
far (real reserve at least 20 SOL, never bought before, not completed, cap
large enough) at 3000 bps slippage, then sells the whole position as soon
as that buy fills. Probes repeat one at a time until 24 distinct coins have
been bought or the window ends. A probe uses one of the 5 position slots;
main entries continue alongside it.

## Layout

- `main.ts` — entry point; hands the strategy to the vendored shim.
- `strategy.ts` — the whole strategy: per-coin tracking from create/trade
  events, entry/add/exit rules and the guardrail probe.
- `vendor/makefun-bot.ts` — the replay protocol shim (vendored, unmodified).

Run with `node main.ts`; the harness speaks one JSON line per batch on
stdin and expects one reply line per batch on stdout.

## Risk limits

Exposure is bounded three ways: at most 5 positions at once, at most
0.3 SOL per entry plus one 0.2 SOL add per position, and every position is
force-closed after 30 slots or earlier on the stop-loss, trailing,
creator-sell and take-profit triggers above. Rejected or failed orders are
handled explicitly: a failed main entry may be re-evaluated while the coin
is still young, a failed probe mint is not retried, and a rejected exit is
sent again on the next batch.
