// Burst-and-bail: a deterministic paper-trading bot for the pump.fun 6h replay.
//
// Idea, in one line: only buy a coin while strangers are still piling in faster than
// anyone is leaving, and bail the moment that pile-in stalls or reverses.
//
// What the dev window taught this design (checked against the kit's own dataset):
//   - Most bonding curves that complete do so within a couple of slots of looking
//     hot, i.e. before a latency-delayed order can land. Chasing completions is a
//     mirage; the reachable money is the continuation move after a fresh burst.
//   - A burst with almost no selling and many distinct recent buyers continues far
//     more often than a burst carried by one or two wallets or already being sold
//     into. So entry demands breadth (distinct buyers) and near-zero sell pressure.
//   - The median coin falls after any entry point, so exits are the strategy:
//     a hard stop, a take-profit, a trailing stop once in profit, a stall exit when
//     buying dries up, and an instant exit if the creator sells.
//
// Sizing respects the harness caps: at most 5 open positions, each reply's buy at
// most the per-mint cap (1% of real reserves), accumulated over consecutive batches
// up to a per-coin target. A small "filler" mode late in the window keeps the
// 20-coin round-trip guardrail reachable if real signals were scarce.
// No randomness, no network, no clock: the same batches always give the same orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry gates -----------------------------------------------------------
const BURST_WINDOW_SLOTS = 30; // look-back for "still piling in"
const MIN_REAL_SOL = 12; // curve must already hold real SOL (cap must allow size)
const MAX_REAL_SOL = 70; // past this the remaining upside no longer pays for risk
const MIN_RECENT_BUY_SOL = 12; // buy flow inside the burst window
const MAX_RECENT_SELL_SHARE = 0.1; // sells as a share of buys inside the window
const MIN_RECENT_BUYERS = 6; // breadth: distinct buyers inside the window
const NEAR_PEAK_SHARE = 0.92; // real reserves must sit near their high-water mark
const CONFIRM_SLOTS = 18; // burst must survive this long before we buy it

// ---- sizing ----------------------------------------------------------------
const BASE_TARGET_SOL = 0.15;
const STRONG_TARGET_SOL = 0.25; // very heavy flow or a deep curve
const ACCUMULATE_SLOTS = 10; // keep adding for this long after first decision
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1000; // exits must land; a rejected sell is worse

// ---- exits -----------------------------------------------------------------
const STOP_RATIO = 0.94; // sell everything at -6% versus cost
const TAKE_PROFIT_RATIO = 1.2; // sell everything at +20%
const TRAIL_ARM_RATIO = 1.08; // trailing stop arms once +8% was seen
const TRAIL_GIVEBACK = 0.94; // ...and fires on a 6% give-back from the peak
const STALL_SLOTS = 120; // no buy trade for this long: the story is over
const PEAK_STALE_SLOTS = 500; // no new reserve high for this long and not winning
const MAX_HOLD_SLOTS = 4_000;

// ---- guardrail filler ------------------------------------------------------
const FILLER_AFTER_SLOTS = 20_000; // only if round trips are still short of 20
const FILLER_TARGET_SOL = 0.02;

interface RecentTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  complete: boolean;
  creatorSold: boolean;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  peakRealSol: number;
  peakRealSlot: number;
  lastBuySlot: number;
  recent: RecentTrade[];
  // our involvement
  traded: boolean; // we have bought (or tried to) before: never re-enter
  firstDecisionSlot: number;
  targetSol: number;
  filler: boolean;
  peakRatio: number;
  exitSent: boolean;
  watchSlot: number; // first burst sighting, -1 = not watching
  watchTargetSol: number;
}

const coins = new Map<string, Coin>();
const boughtSol = new Map<string, number>(); // filled buys per mint
const roundTripped = new Set<string>(); // mints with a filled buy >= 0.01 and a sell
let startSlot = -1;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createSlot: slot,
      creator: '',
      complete: false,
      creatorSold: false,
      buyers: new Set(),
      buySol: 0,
      sellSol: 0,
      peakRealSol: 0,
      peakRealSlot: slot,
      lastBuySlot: -1,
      recent: [],
      traded: false,
      firstDecisionSlot: -1,
      targetSol: 0,
      filler: false,
      peakRatio: 0,
      exitSent: false,
      watchSlot: -1,
      watchTargetSol: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function realSol(state: { curves: Map<string, { real_quote_reserves: bigint }> }, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
}

function priceOf(state: { curves: Map<string, { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }> }, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

interface Burst {
  buySol: number;
  sellSol: number;
  buyers: number;
}

function burstOf(c: Coin, slot: number): Burst {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of c.recent) {
    if (t.slot <= slot - BURST_WINDOW_SLOTS) continue;
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold fills into our round-trip ledger (guardrail accounting).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(f.quote_lamports) / SOL);
      } else if ((boughtSol.get(f.mint) ?? 0) >= 0.01) {
        roundTripped.add(f.mint);
      }
    }

    // Learn from this batch's events: hello said the universe, now the flow.
    for (const e of batch.events) {
      touched.add(e.mint);
      const c = coinFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.createSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        const sol = Number(e.sol_amount) / SOL;
        if (e.is_buy) {
          c.buySol += sol;
          c.buyers.add(e.user);
          c.lastBuySlot = e.slot;
        } else {
          c.sellSol += sol;
          if (e.user === e.creator || (c.creator !== '' && e.user === c.creator)) c.creatorSold = true;
        }
        c.recent.push({ slot: e.slot, sol, isBuy: e.is_buy, user: e.user });
        if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
        const r = Number(e.real_quote_reserves) / SOL;
        if (r > c.peakRealSol) {
          c.peakRealSol = r;
          c.peakRealSlot = e.slot;
        }
      }
    }

    const pendingBuySol = new Map<string, number>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuySol.set(p.order.mint, (pendingBuySol.get(p.order.mint) ?? 0) + Number(p.order.quote_lamports) / SOL);
      } else {
        pendingSell.add(p.order.mint);
      }
    }

    // ---- exits first: freeing a slot matters more than opening one ----------
    for (const [mint, holding] of state.positions) {
      const c = coins.get(mint);
      if (c === undefined || c.complete || pendingSell.has(mint)) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      const valueSol = (Number(holding.token_amount) * priceOf(state, mint)) / SOL;
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const heldSlots = c.firstDecisionSlot >= 0 ? slot - c.firstDecisionSlot : 0;
      const real = realSol(state, mint);
      const bail =
        c.creatorSold ||
        ratio <= STOP_RATIO ||
        ratio >= TAKE_PROFIT_RATIO ||
        (c.peakRatio >= TRAIL_ARM_RATIO && ratio <= c.peakRatio * TRAIL_GIVEBACK) ||
        (heldSlots >= STALL_SLOTS && slot - c.lastBuySlot >= STALL_SLOTS) ||
        (slot - c.peakRealSlot >= PEAK_STALE_SLOTS && ratio < 1.05) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (c.peakRealSol >= 20 && real <= c.peakRealSol * 0.5);
      if (bail && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        c.exitSent = true;
      }
    }

    // ---- entries and accumulation -------------------------------------------
    const equitySol =
      Number(state.cash) / SOL +
      [...state.positions].reduce((sum, [mint, h]) => sum + (Number(h.token_amount) * priceOf(state, mint)) / SOL, 0);
    const sizeScale = equitySol < 8 ? 0.5 : 1;
    const allowNew = equitySol >= 7;
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = Number(state.freeCashLamports()) / SOL;

    interface Candidate {
      c: Coin;
      score: number;
      target: number;
      filler: boolean;
    }
    const candidates: Candidate[] = [];
    const fillerNeeded = roundTripped.size + state.committedPositionCount() < 20 && slot - startSlot > FILLER_AFTER_SLOTS;

    for (const mint of touched) {
      const c = coins.get(mint);
      if (c === undefined || c.complete || c.exitSent) continue;
      const held = state.positions.has(mint) || pendingBuySol.has(mint);
      if (held) {
        // Accumulate toward the target only while the burst is still alive:
        // reserves near their peak and sellers still quiet. Averaging down
        // into a fading burst is how a small loss becomes a big one.
        const burst = burstOf(c, slot);
        const alive =
          realSol(state, mint) >= 0.9 * c.peakRealSol &&
          burst.sellSol <= 0.15 * Math.max(burst.buySol, 1e-9);
        if (c.firstDecisionSlot >= 0 && slot - c.firstDecisionSlot <= ACCUMULATE_SLOTS && !c.creatorSold && alive) {
          candidates.push({ c, score: 1_000, target: c.targetSol, filler: c.filler });
        }
        continue;
      }
      if (c.traded || !allowNew || freeSlots <= 0) continue;
      const real = realSol(state, mint);
      const age = slot - c.createSlot;
      const burst = burstOf(c, slot);
      void age;
      // A burst only earns a place on the watchlist. Buying the burst itself
      // means buying its top: most bursts die within slots. The trade is the
      // burst that is *still* alive ~18 slots later — reserves pinned near
      // their peak and fresh buy flow still arriving. That survival is the
      // signal; the burst alone is not.
      const burstOk =
        real >= MIN_REAL_SOL &&
        real <= MAX_REAL_SOL &&
        burst.buySol >= MIN_RECENT_BUY_SOL &&
        burst.sellSol <= MAX_RECENT_SELL_SHARE * burst.buySol &&
        burst.buyers >= MIN_RECENT_BUYERS &&
        real >= NEAR_PEAK_SHARE * c.peakRealSol &&
        !c.creatorSold;
      // Second tier: a smaller burst that is almost completely sell-free.
      const quietBurst =
        real >= MIN_REAL_SOL &&
        real <= MAX_REAL_SOL &&
        burst.buySol >= 10 &&
        burst.sellSol <= 0.02 * burst.buySol &&
        burst.buyers >= 8 &&
        real >= NEAR_PEAK_SHARE * c.peakRealSol &&
        !c.creatorSold;
      if (c.watchSlot < 0 && (burstOk || quietBurst)) {
        c.watchSlot = slot;
        const strong = burst.buySol >= 25 || real >= 25;
        c.watchTargetSol = (burstOk ? (strong ? STRONG_TARGET_SOL : BASE_TARGET_SOL) : 0.08) * sizeScale;
      }
      const confirmed =
        c.watchSlot >= 0 &&
        slot - c.watchSlot >= CONFIRM_SLOTS &&
        slot - c.watchSlot <= 200 &&
        real >= 0.97 * c.peakRealSol &&
        burst.buySol >= 8 &&
        burst.sellSol <= 0.15 * burst.buySol &&
        !c.creatorSold;
      if (confirmed) {
        candidates.push({ c, score: burst.buySol + burst.buyers, target: c.watchTargetSol, filler: false });
      } else if (
        fillerNeeded &&
        real >= 5 &&
        real <= 50 &&
        burst.buySol >= 6 &&
        burst.sellSol <= 0.2 * burst.buySol &&
        burst.buyers >= 5 &&
        !c.creatorSold
      ) {
        candidates.push({ c, score: burst.buySol, target: FILLER_TARGET_SOL, filler: true });
      }
    }

    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

    for (const cand of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const c = cand.c;
      const isNew = !state.positions.has(c.mint) && !pendingBuySol.has(c.mint);
      if (isNew && freeSlots <= 0) continue;
      const spent =
        (state.positions.has(c.mint) ? Number(state.positions.get(c.mint)!.cost_lamports) / SOL : 0) +
        (pendingBuySol.get(c.mint) ?? 0);
      const remaining = cand.target - spent;
      if (remaining < 0.01) continue;
      const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
      const amount = Math.min(capSol * 0.98, remaining, freeCash - 0.01);
      if (amount < 0.01) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= amount;
      if (isNew) {
        freeSlots -= 1;
        c.traded = true;
        c.firstDecisionSlot = slot;
        c.targetSol = cand.target;
        c.filler = cand.filler;
        c.peakRatio = 0;
      }
    }

    return orders;
  },
});
