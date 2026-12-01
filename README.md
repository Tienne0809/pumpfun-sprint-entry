# Six-Hour Pump.fun Paper Trading Sprint — entry

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Tienne0809/pumpfun-sprint-entry/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Tienne0809/pumpfun-sprint-entry/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for the [make.fun](https://make.fun) six-hour pump.fun
replay sprint (`pumpfun-replay/v2`). It trades the replayed bonding-curve
tape causally — every decision uses only events already delivered — and is
fully deterministic: no clock, no randomness, no environment access.

## Strategy

Research on the kit's frozen dev tape showed every reactive signal family
(momentum breakouts, launch sniping, reversion, wallet copy-trading) has
negative expectancy after the curve's ~1.25%-per-side fees, so the bot is
built to bleed as little as possible per trade, keep breadth above the
guardrail floor, cap total loss, and keep a live right tail:

- **REV** — an established curve (peak real reserves ≥ 20 SOL) down to
  ≤ 70% of its peak price with selling exhausted. Stake 0.05 SOL.
- **RECLAIM** — a curve that dipped ≥ 30% from its peak and prints a new
  high on positive 30-slot flow. Stake 0.05 SOL.
- **PROBE** — an active curve (≥ 30 SOL real reserves) within 15% of its
  peak with ≥ 2 SOL of net inflow over 30 slots. Stake 0.02 SOL.
- **SNIPE** — a launch with instant broad demand (net ≥ 8 SOL inside 150
  slots from ≥ 16 distinct buyers, no dominant buyer). Stake 0.02 SOL.

One entry per mint, no pyramiding. Exits: stop at 0.82× cost, fast-fail if
underwater after a short grace, trailing stop armed at +30%, take-profit
at 3×, hard hold caps, at most 3 concurrent positions, and a global equity
floor — below 9.55 SOL of equity no new position opens.

## Local result (kit dev window, grade-local)

Net PnL **−0.4577 SOL** over 200 round trips on 200 coins, win rate 0.20,
max drawdown 4.8%, guardrails met — ahead of all three kit pilot bots on
the same window (momentum −9.60, reversion −3.94, sniper −0.49 SOL).

## Layout

- `main.ts` — the strategy (the only authored trading code).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, copied per the
  kit's sanctioned pattern; excluded from authorship counts.
- `LICENSE` — MIT.
