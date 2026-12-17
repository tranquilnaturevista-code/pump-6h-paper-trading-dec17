# Pump.fun 6H Paper Trading Sprint — Tidal Gate

[![Pump.fun 6H Paper Trading Sprint: Free Entry, Top 10 Paid](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![Rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/tranquilnaturevista-code/pump-6h-paper-trading-dec17/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![Reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/tranquilnaturevista-code/pump-6h-paper-trading-dec17/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Entry for the [make.fun bounty "Pump.fun 6H Paper Trading Sprint: Free
Entry, Top 10 Paid"](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
($2 pot, top 10 paid; free to enter; closes 18 Dec 2026 03:55 WIB).

## What it does

`main.ts` is a deterministic paper-trading bot for the house pump.fun
replay harness (`agent-fun/replay/v2`, template `pumpfun-replay`). It
trades 10 SOL of paper money on replayed bonding-curve events
(CreateEvent / TradeEvent / CompleteEvent), ranked by Net PnL, aiming to
clear the guardrails: a round trip of at least 0.01 SOL on at least 20
different coins, max drawdown at most 50%, and Net PnL above 0 SOL to be
prize-eligible. The final is scored on six hours of chain data collected
after entries close, so the strategy is built for robustness on unseen
data rather than fitted to the dev window.

## Strategy

The previous sprint's bot — early-convex core entries, repeated
pyramiding, minimum-size probes — scored strongly on its dev window yet
finished unranked on the unseen final window. Experiments for this
revision showed why: PnL is concentrated in a few runner coins, and
tightening the entry screen or the exits mostly removes the runner while
the small losses remain (a stricter screen scored −0.03 SOL on dev
against +0.74 SOL for the runner-capturing geometry). So that geometry
is kept, and robustness is added where it does not block runners: a
smaller stake request (0.5 SOL; the 1%-of-reserve cap binds on ordinary
curves, so this only trims size on very deep curves), ranking that
penalises already-extended coins earlier, a cash brake (no fresh core
entry once free cash falls below 7 SOL), and a hard 2.5 SOL ceiling per
coin.

- **Core tier:** a fresh riser 2–35% above its creation price, near a
  fresh high, at least 15% up over the last 25 slots, at least 0.5 SOL
  of buys in the last 100 slots outpacing sells 3:1, at least 5 distinct
  buyers, at least 1.5 SOL of real reserve. Candidates are ranked each
  slot; the best two are taken. The first order is small because the
  harness caps any order at 1% of real reserve.
- **Pyramid:** while a core position is green against its average entry
  and buy flow still dominates, the bot adds again every few slots (up
  to 20 adds, 2.5 SOL per coin). False starts stay tiny; a runner
  accumulates real size as its reserve grows.
- **Probe tier (0.012 SOL):** a looser fresh-high screen at minimum
  size, only while fewer than 26 coins have been bought and fewer than
  2 positions are committed — guardrail coverage bought cheaply.
- **Exits:** core positions ride a 7% trailing stop once 10% ahead, cut
  at −5%, abandon after 45 slots if not green, hard 900-slot maximum
  hold. Probes scalp out at +8% / −5% / 120 slots. One fresh entry per
  coin ever; open-position and per-batch order caps are read from the
  hello message.

On the kit's dev window (`grade-local --driver process`) this scored
**+0.744 SOL** net PnL over 32 coins (107 fills, 32 round trips) with
1.19% max drawdown, guardrails met, and the two graded executions
produced identical action logs. Gains are concentrated in the best
coins, as expected from a convex design; stress copies of the dev
window mostly lose a few hundredths of a SOL, which is the bleed the
cash brake and per-coin ceiling are there to bound.

## Determinism

No clock, no environment, no randomness, no network. Every decision is a
pure function of the delivered hello/batch stream; candidate ranking
sorts by a pure score with the mint string as tie-break, so the two
graded executions produce byte-identical action logs. Diagnostics go to
stderr only; stdout carries replies alone.

## Run it

The grader runs it as `node /bot/main.ts` (Node 22, TypeScript stripped
natively, no build, no install; the SDK shim is vendored in
`vendor/makefun-bot.ts`). Local check against the kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

Paper money only; no real funds are traded.
