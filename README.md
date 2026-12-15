[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/mohamad824/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/mohamad824/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# Confirm-the-Burst — pump.fun 6h paper replay bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds,
no network, no randomness: the same batches always produce the same orders.

## Strategy

A burst of buying is not a buy signal — it is a watchlist entry. Most bursts
die within slots, and buying one means buying its top. The trade is the burst
that is **still alive ~18 slots later**: reserves pinned near their peak and
fresh buy flow still arriving. That survival is the signal.

- **Watch.** A coin is watched when its curve holds 12–70 SOL of real reserves
  near its high-water mark, at least 12 SOL was bought in the last 30 slots
  by at least 6 distinct buyers, sells in that window are under 10% of buys,
  and the creator has not sold. A smaller, almost completely sell-free burst
  (≥10 SOL, sells under 2%, ≥8 buyers) is watched at a smaller size.
- **Confirm, then buy small.** If ~18 slots later reserves are still ≥97% of
  peak and buy flow continues (≥8 SOL in 30 slots, sells under 15%), buy
  0.15 SOL (0.25 SOL on very heavy flow), accumulated over a few batches
  because each reply's buy is capped at 1% of real reserves. Size is kept
  small on purpose: on these curves a large position's own exit impact eats
  the edge. At most 5 open positions; size halves under 8 SOL equity and
  new entries stop under 7 SOL.
- **Exits.** Sell everything on any of: −6% versus cost, +20% take-profit,
  a 6% give-back after being up 8% (trailing stop), no buy trade for 120
  slots, no new reserve high for 500 slots while not winning, reserves
  halving from a ≥20 SOL peak, the creator selling, or 4,000 slots held.
- **Guardrail filler.** If well into the window fewer than 20 coins have
  completed a round trip, small 0.02 SOL trades on active burst coins keep
  the minimum-activity guardrail reachable.

The design follows what the kit's dev window shows: most curves that
complete do so within a couple of slots of looking hot — before a
latency-delayed order can land — so the reachable edge is not graduation
but the continuation of a burst that has already survived its first
shake-out, harvested small with disciplined exits.

## Layout

- `main.ts` — the bot (entrypoint, Node 22+).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.
- `LICENSE` — MIT.

## Run locally

With the competition kit unpacked beside this repository:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
