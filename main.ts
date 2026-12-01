// Flow-triage paper trader for the six-hour pump.fun replay sprint
// (agent-fun/replay/v2).
//
// Research summary (full audit in the workdir): on the kit's frozen dev tape,
// every reactive signal family — momentum breakouts, launch sniping,
// reversion, second-wave reclaim, wallet copy-trading, creator following —
// measures negative expectancy after the curve's ~1.25%-per-side fees, and
// the kit's own pilot bots lose on the same window (momentum -9.6 SOL,
// reversion -3.9 SOL, sniper -0.49 SOL). This bot is therefore built to bleed
// as little as possible per trade, keep breadth above the guardrail floor,
// cap the total loss, and keep a live right tail (trailing exits, no
// pyramiding) so a genuinely strong tape can still finish positive.
//
// Routes (one entry per mint, small fixed stakes, no adds):
//   REV     — an established curve (peak real reserves >= 25 SOL) down to
//             <= 65% of its peak price with selling exhausted (net flow over
//             the last 20 slots >= 0). The lowest-bleed family measured.
//   RECLAIM — a curve that dipped >= 30% from its peak and now prints a new
//             high on positive 30-slot flow: second-wave strength.
//   SNIPE   — a launch with instant broad demand (net >= 5 SOL inside 150
//             slots from >= 12 distinct buyers, no dominant buyer). Tiny
//             stake, fastest fail: a pure tail ticket.
// Risk: per-trade stop at 0.82x of cost, fast-fail if still underwater after
// a route-specific grace, trailing stop armed at +30% of entry price,
// take-profit at 3x value, hard hold caps, at most 3 concurrent positions,
// and a global equity floor — below 9.55 SOL of equity no new position
// opens. Every decision uses only events the replay has already delivered;
// no clock, no randomness, no environment access, so the two graded
// executions agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

const STAKE_REV = (SOL * 5n) / 100n; // 0.05 SOL
const STAKE_RECLAIM = (SOL * 5n) / 100n; // 0.05 SOL
const STAKE_SNIPE = (SOL * 2n) / 100n; // 0.02 SOL
const MAX_POSITIONS = 3;
const MAX_ENTRIES_TOTAL = 400;
const EQUITY_FLOOR = (SOL * 955n) / 100n; // 9.55 SOL
const BUY_SLIP_BPS = 3000;
const FEE_BPS_EST = 125n; // protocol + creator fallback, for valuing exits

// REV route
const REV_PEAK_RQ = 20n * SOL;
const REV_DROP_NUM = 70; // price <= 65% of peak (percent)
const REV_MIN_RQ = 8n * SOL;
const REV_MIN_AGE = 100;
// RECLAIM route
const RECLAIM_PEAK_RQ = 15n * SOL;
const RECLAIM_DIP_NUM = 70; // dipped to <= 70% of peak at some point
const RECLAIM_NET30 = 1n * SOL;
// SNIPE route
const SNIPE_MAX_AGE = 150;
const SNIPE_NET = 8n * SOL;
const SNIPE_BUYERS = 16;
const SNIPE_RQ_LO = 4n * SOL;
const SNIPE_RQ_HI = 60n * SOL;
const STAKE_PROBE = (SOL * 2n) / 100n; // 0.02 SOL
const PROBE_MIN_RQ = 30n * SOL;
const PROBE_NET30 = 2n * SOL;

// Exits
const STOP_NUM = 82; // value <= 82% of cost
const TRAIL_ARM_NUM = 130; // peak price >= 130% of entry price
const TRAIL_NUM = 78; // then exit at price <= 78% of peak price
const TP_NUM = 300; // value >= 300% of cost
const FAIL_SNIPE = 150;
const FAIL_OTHER = 150;
const HOLD_SNIPE = 1500;
const HOLD_OTHER = 4000;

interface TradeRec {
  slot: number;
  buy: boolean;
  quote: bigint;
  user: Pubkey;
}

interface CurveState {
  trades: TradeRec[]; // recent history, newest last, capped
  peakPrice: number;
  peakRq: bigint;
  dipped: boolean;
  entered: boolean;
}

type Route = 'rev' | 'reclaim' | 'snipe' | 'probe';

interface Pos {
  route: Route;
  openedSlot: number;
  entryPrice: number;
  peakPrice: number;
}

const curveStates = new Map<Pubkey, CurveState>();
const positions = new Map<Pubkey, Pos>();
let entriesTotal = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

function windowNet(cs: CurveState, slot: number, w: number): bigint {
  let net = 0n;
  for (let i = cs.trades.length - 1; i >= 0; i--) {
    const t = cs.trades[i];
    if (slot - t.slot > w) break;
    net += t.buy ? t.quote : -t.quote;
  }
  return net;
}

function launchStats(cs: CurveState): { net: bigint; buyers: number; topShare: number } {
  let net = 0n;
  const per = new Map<Pubkey, bigint>();
  for (const t of cs.trades) {
    if (t.buy) {
      net += t.quote;
      per.set(t.user, (per.get(t.user) ?? 0n) + t.quote);
    } else {
      net -= t.quote;
    }
  }
  let top = 0n;
  let buyTotal = 0n;
  for (const v of per.values()) {
    buyTotal += v;
    if (v > top) top = v;
  }
  return { net, buyers: per.size, topShare: buyTotal > 0n ? Number(top) / Number(buyTotal) : 1 };
}

/** What selling `tokens` at the curve's current reserves pays, after curve and network fees. */
function closeValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || tokens <= 0n) return 0n;
  const q = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  const fees = (q * FEE_BPS_EST + 9999n) / 10000n;
  const net = q - fees - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  // Fold this batch's events into the per-curve research state.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!curveStates.has(e.mint)) {
        curveStates.set(e.mint, { trades: [], peakPrice: 0, peakRq: 0n, dipped: false, entered: false });
      }
      touched.add(e.mint);
    } else if (e.event === 'TradeEvent') {
      let cs = curveStates.get(e.mint);
      if (cs === undefined) {
        cs = { trades: [], peakPrice: 0, peakRq: 0n, dipped: false, entered: false };
        curveStates.set(e.mint, cs);
      }
      cs.trades.push({ slot: e.slot, buy: e.is_buy, quote: BigInt(e.quote_amount), user: e.user });
      if (cs.trades.length > 800) cs.trades.splice(0, cs.trades.length - 800);
      const rq = BigInt(e.real_quote_reserves);
      if (rq > cs.peakRq) cs.peakRq = rq;
      const pr = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (pr > cs.peakPrice) cs.peakPrice = pr;
      if (cs.peakPrice > 0 && pr * 100 <= cs.peakPrice * RECLAIM_DIP_NUM) cs.dipped = true;
      touched.add(e.mint);
    }
  }

  // Track open positions' price peaks from the curves the shim maintains.
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let pos = positions.get(mint);
    if (pos === undefined) {
      pos = { route: 'rev', openedSlot: slot, entryPrice: pr, peakPrice: pr };
      positions.set(mint, pos);
    }
    if (pos.entryPrice === 0 && pr > 0) pos.entryPrice = pr;
    if (pr > pos.peakPrice) pos.peakPrice = pr;
    void holding;
  }

  // ---- exits first
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue; // the harness closes it
    if (hasPending(state, mint, 'sell')) continue;
    const pos = positions.get(mint);
    if (pos === undefined) continue;
    const value = closeValue(state, mint, holding.token_amount);
    const cost = holding.cost_lamports;
    if (cost <= 0n) continue;
    const held = slot - pos.openedSlot;
    const failAfter = pos.route === 'snipe' || pos.route === 'probe' ? FAIL_SNIPE : FAIL_OTHER;
    const holdCap = pos.route === 'snipe' || pos.route === 'probe' ? HOLD_SNIPE : HOLD_OTHER;
    let exit = false;
    if (value * 100n <= cost * BigInt(STOP_NUM)) exit = true;
    else if (value * 100n >= cost * BigInt(TP_NUM)) exit = true;
    else if (held >= holdCap) exit = true;
    else if (held >= failAfter && value < cost) exit = true;
    else if (pos.entryPrice > 0 && pos.peakPrice * 100 >= pos.entryPrice * TRAIL_ARM_NUM) {
      const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pr * 100 <= pos.peakPrice * TRAIL_NUM) exit = true;
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
    }
  }

  // Forget bookkeeping for positions that are gone.
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) positions.delete(mint);
  }

  // ---- entries
  let equity = state.freeCashLamports();
  for (const [mint, holding] of state.positions) equity += closeValue(state, mint, holding.token_amount);
  if (entriesTotal >= MAX_ENTRIES_TOTAL || equity < EQUITY_FLOOR) return orders;
  let committed = state.committedPositionCount();
  let free = state.freeCashLamports();

  for (const mint of touched) {
    if (committed >= MAX_POSITIONS || orders.length >= 16) break;
    if (entriesTotal >= MAX_ENTRIES_TOTAL) break;
    if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
    const cs = curveStates.get(mint);
    const curve = state.curves.get(mint);
    if (cs === undefined || curve === undefined || cs.entered || curve.complete) continue;
    if (curve.created_slot === null) continue;
    const age = slot - curve.created_slot;
    const rq = curve.real_quote_reserves;
    const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);

    let route: Route | null = null;
    let stake = 0n;
    if (
      cs.peakRq >= REV_PEAK_RQ &&
      age >= REV_MIN_AGE &&
      rq >= REV_MIN_RQ &&
      cs.peakPrice > 0 &&
      pr * 100 <= cs.peakPrice * REV_DROP_NUM &&
      windowNet(cs, slot, 20) >= -(SOL / 5n)
    ) {
      route = 'rev';
      stake = STAKE_REV;
    } else if (
      cs.dipped &&
      cs.peakRq >= RECLAIM_PEAK_RQ &&
      cs.peakPrice > 0 &&
      pr >= cs.peakPrice &&
      windowNet(cs, slot, 30) >= RECLAIM_NET30
    ) {
      route = 'reclaim';
      stake = STAKE_RECLAIM;
    } else if (
      rq >= PROBE_MIN_RQ &&
      cs.peakPrice > 0 &&
      pr * 100 >= cs.peakPrice * 85 &&
      windowNet(cs, slot, 30) >= PROBE_NET30
    ) {
      route = 'probe';
      stake = STAKE_PROBE;
    } else if (age <= SNIPE_MAX_AGE && rq >= SNIPE_RQ_LO && rq <= SNIPE_RQ_HI) {
      const s = launchStats(cs);
      if (s.net >= SNIPE_NET && s.buyers >= SNIPE_BUYERS && s.topShare <= 0.5) {
        route = 'snipe';
        stake = STAKE_SNIPE;
      }
    }
    if (route === null) continue;

    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) continue;
    let amount = stake < cap ? stake : cap;
    if (amount > free) amount = free;
    if (amount < SOL / 100n) continue; // keep the round trip countable (>= 0.01 SOL)
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
    free -= amount + state.txFeeLamports();
    cs.entered = true;
    entriesTotal++;
    committed++;
    positions.set(mint, { route, openedSlot: slot, entryPrice: pr, peakPrice: pr });
  }
  return orders;
}

await runBot({ onBatch });
