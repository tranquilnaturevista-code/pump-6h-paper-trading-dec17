// Tidal Gate — deterministic pump.fun paper-trading bot (6h replay).
//
// Protocol: agent-fun/replay/v2. The harness sends one hello message, then
// one batch per slot; each batch is answered with that slot's orders. The
// SDK shim is vendored in vendor/makefun-bot.ts. Paper money only.
//
// Why this shape: the previous sprint's bot (early-convex core, repeated
// pyramiding, minimum-size probes) scored strongly on its dev window yet
// finished unranked on the unseen final window. Experiments for this
// revision showed why: PnL is concentrated in a few runner coins, and
// tightening the entry screen or the exits mostly removes the runner
// while the small losses remain. So the entry/exit geometry that captures
// runners is kept, and robustness is added where it does not block them:
//   * a smaller stake request (0.5 SOL; the 1%-of-reserve cap binds on
//     ordinary curves, so this only trims size on very deep curves);
//   * candidate ranking that penalises already-extended coins earlier;
//   * a cash brake: no fresh core entry once free cash falls below
//     7 SOL, so a bad final window cannot compound into a deep drawdown;
//   * a hard 2.5 SOL ceiling per coin however well the pyramid is going.
// Probes stay at minimum size purely for guardrail coverage: a round trip
// of at least 0.01 SOL on at least 20 coins, drawdown at most 50%, and
// net PnL above zero after fees.
//
// Determinism: no clock, no environment, no randomness, no network. Every
// decision is a pure function of the hello/batch stream; ranking sorts by
// a pure score with the mint string as tie-break, so both graded runs
// emit byte-identical action logs.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- sizing -------------------------------------------------------------
const CORE_STAKE = 500_000_000n; // request; the 1%-of-reserve cap binds first
const ADD_STAKE = 500_000_000n; // pyramid add request, likewise cap-bound
const PROBE_STAKE = 12_000_000n; // 0.012 SOL, just over the 0.01 floor
const MIN_BUY = 11_000_000n; // never buy under the guardrail floor
const CORE_RESERVE = 1_500_000_000n; // core needs >= 1.5 SOL real reserve
const PROBE_RESERVE = 2_500_000_000n; // probes prefer deeper curves
const SLIPPAGE_BPS = 10_000; // a refused fill costs more than slippage here
const MAX_INVESTED = 2_500_000_000n; // 2.5 SOL ceiling per coin
const MAX_ADDS = 20;
const ADD_GAP = 5; // slots between pyramid adds

// ---- core entry screen --------------------------------------------------
const CORE_MIN_AGE = 2; // slots since CreateEvent
const CORE_MIN_TRADES = 3;
const CORE_MOM_LO = 1.02; // 2-35% above creation price: early, not extended
const CORE_MOM_HI = 1.35;
const CORE_NEAR_HIGH = 0.97; // within 3% of the high
const CORE_HIGH_AGE = 50; // high must be fresh
const SLOPE_SLOTS = 25;
const SLOPE_MIN = 1.15; // at least +15% over the last 25 slots
const FLOW_SLOTS = 100;
const FLOW_BUY_MIN = 500_000_000n; // >= 0.5 SOL bought in the flow window
const FLOW_RATIO_NUM = 3n; // buys at least 3x sells
const FLOW_RATIO_DEN = 1n;
const CORE_BUYERS = 5; // distinct buyers seen
const CORE_PER_SLOT = 2; // best two candidates each slot

// ---- probe tier (guardrail coverage) ------------------------------------
const PROBE_MIN_AGE = 40; // core screen gets first claim on every coin
const PROBE_MIN_TRADES = 8;
const PROBE_MOM_LO = 1.03;
const PROBE_MOM_HI = 1.35;
const PROBE_NEAR_HIGH = 0.97;
const PROBE_HIGH_AGE = 40;
const PROBE_BUYERS = 6;
const PROBE_MAX_COMMITTED = 2; // never let probes crowd out core slots
const PROBE_MAX_BOUGHT = 26; // guardrail is 20; buffer for failed fills

// ---- exits --------------------------------------------------------------
const CORE_STOP = 0.95; // cut core at -5%
const TRAIL_ARM = 1.1; // trailing stop arms at +10%
const TRAIL_KEEP = 0.93; // ... and banks after a 7% give-back from peak
const CORE_STALE_SLOTS = 45; // abandon a core that is not green by then
const CORE_STALE_FRAC = 1.0;
const CORE_MAX_HOLD = 900;
const PROBE_TAKE = 1.08;
const PROBE_STOP = 0.95;
const PROBE_STALE_SLOTS = 30;
const PROBE_MAX_HOLD = 120;
const ADD_MIN_GAIN = 1.02; // pyramid only while +2% ahead
const ADD_FLOW_BUY_MIN = 1_000_000_000n; // and >= 1 SOL fresh buying

interface Coin {
  born: number | null;
  openPrice: number;
  high: number;
  highSlot: number;
  trades: number;
  buyers: Set<string>;
  flow: Array<[number, bigint, bigint]>; // [slot, buyLamports, sellLamports]
  trail: Array<[number, number]>; // [slot, price], capped
}

interface Hold {
  tokens: bigint;
  entry: number; // lamports paid (net of curve fees) per token
  peak: number;
  since: number;
  adds: number;
  lastAdd: number;
  invested: bigint;
  core: boolean;
}

const coins = new Map<string, Coin>();
const holds = new Map<string, Hold>();
const pendingBuy = new Map<string, string>();
const pendingSell = new Map<string, string>();
const everBought = new Set<string>();
let bought = 0;
let seq = 1;

function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function foldFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      if (f.side === 'sell') holds.delete(f.mint); // harness-forced close
      continue;
    }
    if (f.status !== 'filled') {
      pendingBuy.delete(f.client_id);
      pendingSell.delete(f.client_id);
      continue;
    }
    if (f.side === 'buy') {
      pendingBuy.delete(f.client_id);
      const tokens = BigInt(f.token_amount);
      if (tokens === 0n) continue;
      const paid = BigInt(f.quote_lamports) - BigInt(f.fee_lamports);
      const old = holds.get(f.mint);
      if (old) {
        old.entry =
          (old.entry * Number(old.tokens) + Number(paid)) /
          Number(old.tokens + tokens);
        old.tokens += tokens;
        old.invested += BigInt(f.quote_lamports);
      } else {
        const px = Number(paid) / Number(tokens);
        holds.set(f.mint, {
          tokens,
          entry: px,
          peak: px,
          since: f.slot,
          adds: 0,
          lastAdd: f.slot,
          invested: BigInt(f.quote_lamports),
          core: BigInt(f.quote_lamports) > PROBE_STAKE,
        });
      }
      if (!everBought.has(f.mint)) {
        everBought.add(f.mint);
        bought += 1;
      }
    } else {
      pendingSell.delete(f.client_id);
      const h = holds.get(f.mint);
      if (h) {
        h.tokens -= BigInt(f.token_amount);
        if (h.tokens <= 0n) holds.delete(f.mint);
      }
    }
  }
  // The account snapshot outranks our own bookkeeping.
  for (const mint of [...holds.keys()]) {
    if (!state.positions.has(mint) && ![...pendingBuy.values()].includes(mint)) {
      holds.delete(mint);
    }
  }
  for (const [mint, p] of state.positions) {
    if (!holds.has(mint)) {
      const px = priceOf(state, mint);
      if (px !== null) {
        holds.set(mint, {
          tokens: BigInt(p.token_amount),
          entry: px,
          peak: px,
          since: state.slot,
          adds: MAX_ADDS, // unknown origin: never pyramid into it
          lastAdd: state.slot,
          invested: 0n,
          core: false,
        });
      }
    }
  }
}

function foldEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CompleteEvent') {
      coins.delete(e.mint);
      continue;
    }
    const px = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
    let c = coins.get(e.mint);
    if (!c) {
      c = {
        born: null,
        openPrice: px,
        high: px,
        highSlot: e.slot,
        trades: 0,
        buyers: new Set(),
        flow: [],
        trail: [],
      };
      coins.set(e.mint, c);
    }
    if (e.event === 'CreateEvent') {
      c.born = e.slot;
      c.openPrice = px;
      c.high = px;
      c.highSlot = e.slot;
    } else {
      c.trades += 1;
      if (px > c.high) {
        c.high = px;
        c.highSlot = e.slot;
      }
      const amt = BigInt(e.sol_amount);
      c.flow.push([e.slot, e.is_buy ? amt : 0n, e.is_buy ? 0n : amt]);
      if (e.is_buy && c.buyers.size < 64) c.buyers.add(e.user);
    }
    c.trail.push([e.slot, px]);
    if (c.trail.length > 160) c.trail.shift();
  }
}

function slope(c: Coin, slot: number, px: number): number | null {
  const cut = slot - SLOPE_SLOTS;
  let base: number | null = null;
  for (const [s, p] of c.trail) {
    if (s <= cut) base = p;
    else break;
  }
  return base === null ? null : px / base;
}

function flow(c: Coin, slot: number): { buys: bigint; sells: bigint } {
  const cut = slot - FLOW_SLOTS;
  while (c.flow.length > 0 && c.flow[0][0] < cut) c.flow.shift();
  let buys = 0n;
  let sells = 0n;
  for (const [, b, s] of c.flow) {
    buys += b;
    sells += s;
  }
  return { buys, sells };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    let newBuys = 0;

    foldFills(state, batch);
    foldEvents(batch);

    // Prune long-dead candidates so scans stay cheap; slot-driven, hence
    // deterministic.
    if (slot % 250 === 0) {
      for (const [mint, c] of coins) {
        if (holds.has(mint)) continue;
        if (c.born !== null && slot - c.born > 3000) coins.delete(mint);
      }
    }

    const committed = (): number => state.committedPositionCount() + newBuys;

    const buy = (mint: string, stake: bigint): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stake ? cap : stake;
      if (amount < MIN_BUY || free < amount + txFee) return false;
      const id = `b${seq++}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingBuy.set(id, mint);
      free -= amount + txFee;
      newBuys += 1;
      return true;
    };

    // Exits first: a closing slot frees room for a fresh entry.
    for (const [mint, h] of [...holds.entries()]) {
      if (orders.length >= maxOrders) break;
      if ([...pendingSell.values()].includes(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || h.tokens === 0n) continue;
      const px = priceOf(state, mint);
      if (px === null) continue;
      if (px > h.peak) h.peak = px;
      const ratio = px / h.entry;
      const held = slot - h.since;
      const leave = h.core
        ? ratio <= CORE_STOP ||
          (h.peak >= h.entry * TRAIL_ARM && px <= h.peak * TRAIL_KEEP) ||
          held >= CORE_MAX_HOLD ||
          (held >= CORE_STALE_SLOTS && ratio <= CORE_STALE_FRAC)
        : ratio >= PROBE_TAKE ||
          ratio <= PROBE_STOP ||
          held >= PROBE_MAX_HOLD ||
          (held >= PROBE_STALE_SLOTS && ratio <= 1.0);
      if (!leave || free < txFee) continue;
      const id = `s${seq++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: h.tokens,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingSell.set(id, mint);
      free -= txFee;
    }

    // Pyramid into a winning core position only while fresh buying is
    // heavy and dominant. Each order is capped at 1% of real reserve, so
    // size in a runner is accumulated over many slots — and only while
    // the position is clearly green against its average entry.
    for (const [mint, h] of holds) {
      if (orders.length >= maxOrders) break;
      if (!h.core || h.adds >= MAX_ADDS) continue;
      if (slot - h.lastAdd < ADD_GAP) continue;
      if (h.invested >= MAX_INVESTED) continue;
      if ([...pendingBuy.values()].includes(mint)) continue;
      if ([...pendingSell.values()].includes(mint)) continue;
      const c = coins.get(mint);
      const px = priceOf(state, mint);
      if (!c || px === null) continue;
      if (px < h.entry * ADD_MIN_GAIN) continue;
      const { buys, sells } = flow(c, slot);
      if (buys < ADD_FLOW_BUY_MIN || buys * 2n < sells * 3n) continue;
      if (buy(mint, ADD_STAKE)) {
        h.adds += 1;
        h.lastAdd = slot;
      }
    }

    const fresh = (mint: string): Coin | null => {
      if (everBought.has(mint) || holds.has(mint)) return null;
      if ([...pendingBuy.values()].includes(mint)) return null;
      const c = coins.get(mint);
      if (!c || c.born === null) return null;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) return null;
      return c;
    };

    // Rank core candidates and take the best two this slot; ranking
    // penalises coins already extended above their creation price.
    const core: Array<{ mint: string; score: number }> = [];
    for (const [mint] of coins) {
      const c = fresh(mint);
      if (!c || c.born === null) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.real_quote_reserves < CORE_RESERVE) continue;
      if (c.trades < CORE_MIN_TRADES || slot - c.born < CORE_MIN_AGE) continue;
      const px = priceOf(state, mint);
      if (px === null) continue;
      const mom = px / c.openPrice;
      if (mom < CORE_MOM_LO || mom > CORE_MOM_HI) continue;
      if (px < c.high * CORE_NEAR_HIGH || slot - c.highSlot > CORE_HIGH_AGE) continue;
      if (c.buyers.size < CORE_BUYERS) continue;
      const sl = slope(c, slot, px);
      if (sl === null || sl < SLOPE_MIN) continue;
      const { buys, sells } = flow(c, slot);
      if (buys < FLOW_BUY_MIN) continue;
      if (buys * FLOW_RATIO_DEN < sells * FLOW_RATIO_NUM) continue;
      const flowRatio = Number(buys) / Math.max(1, Number(sells));
      const score =
        (sl - 1) * 4 +
        Math.min(flowRatio, 10) * 0.05 +
        Math.min(c.buyers.size, 40) * 0.01 +
        Math.min(Number(buys) / 1e9, 5) * 0.05 -
        Math.max(0, mom - 1.2) * 0.6;
      core.push({ mint, score });
    }
    core.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    // Cash brake: below 7 SOL free, only exits and pyramids into proven
    // winners may spend; fresh entries stop so a bad window stays shallow.
    let coreTaken = free < 7_000_000_000n ? CORE_PER_SLOT : 0;
    for (const { mint } of core) {
      if (coreTaken >= CORE_PER_SLOT) break;
      if (orders.length >= maxOrders || committed() >= maxPositions) break;
      if (buy(mint, CORE_STAKE)) coreTaken += 1;
    }

    // Probe tier: minimum-size guardrail coverage only, best candidate.
    if (bought + newBuys < PROBE_MAX_BOUGHT && committed() < PROBE_MAX_COMMITTED) {
      const probes: Array<{ mint: string; score: number }> = [];
      for (const [mint] of coins) {
        const c = fresh(mint);
        if (!c || c.born === null) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.real_quote_reserves < PROBE_RESERVE) continue;
        if (c.trades < PROBE_MIN_TRADES || slot - c.born < PROBE_MIN_AGE) continue;
        if (c.buyers.size < PROBE_BUYERS) continue;
        const px = priceOf(state, mint);
        if (px === null) continue;
        const mom = px / c.openPrice;
        if (mom < PROBE_MOM_LO || mom > PROBE_MOM_HI) continue;
        if (px < c.high * PROBE_NEAR_HIGH || slot - c.highSlot > PROBE_HIGH_AGE) continue;
        probes.push({ mint, score: mom + c.buyers.size * 0.01 });
      }
      probes.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      if (probes.length > 0) buy(probes[0].mint, PROBE_STAKE);
    }

    return orders;
  },
});
