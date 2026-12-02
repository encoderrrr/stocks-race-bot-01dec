// Two-sleeve trader for tokenized US stocks on 1-minute on-chain bars.
//
// The idea, in one paragraph: these four xStocks drift in multi-hour waves
// and whipsaw on the minute scale, while a full-size round trip costs about
// 42 bps in fees, slippage and pool impact. So the bot earns its money one
// way and earns its trade count another. A trend sleeve rides the slow
// drift: it buys a symbol when the 30-bar return is up, the 60-bar return is
// positive and the close sits above its 60-bar mean, then rides the position
// with a trailing stop until the trend breaks. A dip sleeve works the
// volatile names (NVDA, TSLA) on the side: it buys sharp 15-bar dips inside
// a volatile hour when the 240-bar trend is not down, and takes the bounce
// at +1.2% or cuts it at -1.0%. The two sleeves hold independent
// sub-positions in the same symbol, so a dip trade never blocks a trend
// trade and the bot clears the 20-trade guardrail even on a quiet day.
// A drawdown guard flattens everything and halts trading if equity ever
// falls 6% below its peak.
//
// Everything is computed from the closes the harness sends, in log space,
// with plain float64 arithmetic, and every order is reconciled against the
// fills the next batch reports (matched by client id), so a rejected order
// never leaves a phantom position behind: the same bars always give the
// same orders, run after run. No clock, no network, no randomness, no files.
//
//   - Trend entry (flat sleeve, past cooldown, not in the last 120 bars):
//     30-bar log return above ENTRY_FAST, 60-bar log return positive, close
//     above its 60-bar mean. Buys 50% of equity (the weight cap).
//   - Trend exit: close 1.2% below the highest close since entry (trailing
//     stop), or the 120-bar log return below -0.8% (trend broken), or the
//     position worth less than 93% of its cost (hard stop).
//   - Dip entry (NVDAX/TSLAX only, flat sleeve, past cooldown): the 60-bar
//     log range above 0.5%, the 15-bar log return below -0.3%, and the
//     240-bar log return above -0.5%. Buys 8% of equity.
//   - Dip exit: up 1.2% on cost (take profit), or 0.8% below the peak since
//     entry, or down 1.0% on cost, or the 120-bar log return below -0.5%.
//   - Cooldown: 60 bars after a trend exit, 15 after a dip exit.
//   - Drawdown guard: equity 6% below its running peak flattens every
//     sleeve and halts trading for the rest of the window.
//
// The entrypoint is this file, written for the competition from scratch. The
// protocol shim it imports lives under vendor/ and is the kit's own SDK file,
// copied byte for byte.

import { runBars, type BarsState, type Bar, type Fill, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
/** The only symbols volatile enough for the dip sleeve to pay its way. */
const DIP_SYMBOLS = ['NVDAX', 'TSLAX'];

// Trend sleeve.
const ENTRY_FAST = 0.001;
const ENTRY_SLOW = 0;
const TRAIL = 0.012;
const TREND_EXIT = -0.008;
const HARD_STOP_BPS = 700;
const TREND_COOLDOWN = 60;
const TREND_SIZE_BPS = 5000;
// Dip sleeve.
const DIP_RANGE = 0.005;
const DIP_DROP = -0.003;
const DIP_TREND = -0.005;
const DIP_SIZE_BPS = 800;
const DIP_TP = 0.012;
const DIP_TRAIL = 0.008;
const DIP_STOP = -0.01;
const DIP_MOM_EXIT = -0.005;
const DIP_COOLDOWN = 15;
// Shared.
const DD_GUARD_BPS = 600;
const BUY_SLIP_BPS = 200;
const SELL_SLIP_BPS = 500;
/** No new entries in the last this many bars of the window. */
const NO_ENTRY_TAIL = 120;
/** Bars to wait before retrying a buy the market rejected. */
const REJECT_COOLDOWN = 5;

/** One sleeve's sub-position in one symbol. */
interface Sleeve {
  qty: bigint;
  cost: bigint;
  peak: number;
  /** Client id of a buy decided but not yet answered, or null. */
  pendingCid: string | null;
  pendingSeq: number;
  /** First seq on which the sleeve may enter again. */
  cooldownUntil: number;
}

function newSleeve(): Sleeve {
  return { qty: 0n, cost: 0n, peak: -Infinity, pendingCid: null, pendingSeq: -1, cooldownUntil: -1 };
}

/** Log closes by seq, per symbol (a missing bar leaves its slot empty). */
const logCloses = new Map<string, number[]>();
/** One trend and one dip sleeve per symbol. */
const sleeves = new Map<string, { T: Sleeve; S: Sleeve }>();
/** Set by the drawdown guard; once set, the bot never trades again. */
let halted = false;
/** Running peak of equity, in quote units. */
let peakEquity = 0n;
/** First seq on which no new entry may be decided (warm-up + window - tail). */
let noEntryAfter = 1320;
/** Client-id counter (deterministic: the same bars give the same ids). */
let nextCid = 1;

function sleeveFor(symbol: string): { T: Sleeve; S: Sleeve } {
  let s = sleeves.get(symbol);
  if (s === undefined) {
    s = { T: newSleeve(), S: newSleeve() };
    sleeves.set(symbol, s);
  }
  return s;
}

function logCloseAt(symbol: string, seq: number): number | null {
  const arr = logCloses.get(symbol);
  if (arr === undefined) return null;
  const v = arr[seq];
  return v === undefined ? null : v;
}

/** Log return of the close `n` bars back to the close at `seq`, or null. */
function ret(symbol: string, seq: number, n: number): number | null {
  const now = logCloseAt(symbol, seq);
  const then = logCloseAt(symbol, seq - n);
  if (now === null || then === null) return null;
  return now - then;
}

/** Mean of the last `n` log closes ending at `seq`, or null when any is missing. */
function meanClose(symbol: string, seq: number, n: number): number | null {
  let sum = 0;
  for (let i = seq - n + 1; i <= seq; i++) {
    const v = logCloseAt(symbol, i);
    if (v === null) return null;
    sum += v;
  }
  return sum / n;
}

/** Highest minus lowest log close over the last `n` bars ending at `seq`, or null. */
function logRange(symbol: string, seq: number, n: number): number | null {
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = seq - n + 1; i <= seq; i++) {
    const v = logCloseAt(symbol, i);
    if (v === null) return null;
    if (v > hi) hi = v;
    if (v < lo) lo = v;
  }
  return hi - lo;
}

/** The sleeve a client id belongs to: `T-SYMBOL-n` or `S-SYMBOL-n`. */
function sleeveOfCid(cid: string): { symbol: string; kind: 'T' | 'S' } | null {
  const m = /^([TS])-([A-Z0-9]+)-\d+$/.exec(cid);
  if (m === null) return null;
  return { symbol: m[2]!, kind: m[1] as 'T' | 'S' };
}

/** Fold one answered fill into the sleeve it belongs to. */
function applyFill(fill: Fill, seq: number): void {
  const target = sleeveOfCid(fill.client_id);
  if (target === null) return;
  const both = sleeveFor(target.symbol);
  const sl: Sleeve = target.kind === 'T' ? both.T : both.S;
  if (fill.status === 'rejected') {
    // A buy that never landed leaves no position; a sell that never landed
    // leaves the sleeve holding, and its exit rule fires again next bar.
    if (sl.pendingCid === fill.client_id && fill.side === 'buy') {
      sl.pendingCid = null;
      sl.peak = -Infinity;
      sl.cooldownUntil = seq + REJECT_COOLDOWN;
    }
    return;
  }
  if (fill.side === 'buy') {
    if (sl.pendingCid === fill.client_id) sl.pendingCid = null;
    sl.qty += BigInt(fill.qty);
    sl.cost += BigInt(fill.notional_quote_units);
    return;
  }
  // A sell: shrink the sleeve that sent it.
  const qty = BigInt(fill.qty);
  if (sl.qty === 0n) return;
  const before = sl.qty;
  const take = qty < before ? qty : before;
  if (take === 0n) return;
  sl.cost = before > take ? sl.cost - (sl.cost * take) / before : 0n;
  sl.qty = before - take;
  if (sl.qty === 0n) {
    sl.cost = 0n;
    sl.peak = -Infinity;
    sl.cooldownUntil = seq + (sl === both.T ? TREND_COOLDOWN : DIP_COOLDOWN);
  }
}

await runBars({
  onHello(state: BarsState): void {
    // The window is 1,440 bars; entries stop 120 bars before its end.
    noEntryAfter = state.warmupBars + 1440 - NO_ENTRY_TAIL;
  },
  onBatch(state: BarsState, batch: { bars: Bar[]; fills: Fill[] }): OrderInput[] {
    if (state.warmingUp) return [];
    for (const bar of batch.bars) {
      let arr = logCloses.get(bar.symbol);
      if (arr === undefined) {
        arr = [];
        logCloses.set(bar.symbol, arr);
      }
      arr[batch.seq] = Math.log(Number(bar.c));
    }
    for (const fill of batch.fills) applyFill(fill, batch.seq);
    // A pending buy with no answer two bars on is dead; drop it.
    for (const { T, S } of sleeves.values()) {
      for (const sl of [T, S]) {
        if (sl.pendingCid !== null && batch.seq > sl.pendingSeq + 1) {
          sl.pendingCid = null;
          sl.peak = -Infinity;
          sl.cooldownUntil = batch.seq + REJECT_COOLDOWN;
        }
      }
    }

    const seq = batch.seq;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Drawdown guard first: it overrides everything else.
    if (peakEquity === 0n || state.equity > peakEquity) peakEquity = state.equity;
    if (!halted && state.equity * 10000n < peakEquity * BigInt(10000 - DD_GUARD_BPS)) {
      halted = true;
      const orders: OrderInput[] = [];
      for (const symbol of SYMBOLS) {
        const { T, S } = sleeveFor(symbol);
        const kinds: Array<['T' | 'S', Sleeve]> = [['T', T], ['S', S]];
        for (const [kind, sl] of kinds) {
          if (sl.qty > 0n) {
            orders.push({ side: 'sell', symbol, qty: sl.qty, max_slippage_bps: SELL_SLIP_BPS, client_id: `${kind}-${symbol}-${nextCid++}` });
          }
        }
      }
      return orders;
    }
    if (halted) return [];

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    /** Notional already planned for a symbol in this reply (buys not yet in the position). */
    const planned = new Map<string, bigint>();

    const tryBuy = (symbol: string, kind: 'T' | 'S', sizeBps: number): void => {
      const sl = kind === 'T' ? sleeveFor(symbol).T : sleeveFor(symbol).S;
      const close = logCloseAt(symbol, seq);
      if (close === null) return;
      let spend = (state.equity * BigInt(sizeBps)) / 10000n;
      if (spend > cashLeft) spend = cashLeft;
      const room = state.weightRoom(symbol) - (planned.get(symbol) ?? 0n);
      if (spend > room) spend = room;
      if (spend < minNotional) return;
      cashLeft -= spend;
      planned.set(symbol, (planned.get(symbol) ?? 0n) + spend);
      const cid = `${kind}-${symbol}-${nextCid++}`;
      sl.pendingCid = cid;
      sl.pendingSeq = seq;
      sl.peak = close;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIP_BPS, client_id: cid });
    };

    for (const symbol of SYMBOLS) {
      const { T, S } = sleeveFor(symbol);
      const close = logCloseAt(symbol, seq);
      if (close === null) continue;

      // --- Trend sleeve ---
      if (T.qty > 0n) {
        if (close > T.peak) T.peak = close;
        const value = state.value(symbol, T.qty);
        const r120 = ret(symbol, seq, 120);
        const trailing = close < T.peak - TRAIL;
        const trendBroken = r120 !== null && r120 < TREND_EXIT;
        const hardStop = value * 10000n < T.cost * BigInt(10000 - HARD_STOP_BPS);
        if (trailing || trendBroken || hardStop) {
          orders.push({ side: 'sell', symbol, qty: T.qty, max_slippage_bps: SELL_SLIP_BPS, client_id: `T-${symbol}-${nextCid++}` });
        }
      } else if (T.pendingCid === null && seq >= T.cooldownUntil && seq <= noEntryAfter) {
        const r30 = ret(symbol, seq, 30);
        const r60 = ret(symbol, seq, 60);
        const sma60 = meanClose(symbol, seq, 60);
        if (r30 !== null && r60 !== null && sma60 !== null && r30 > ENTRY_FAST && r60 > ENTRY_SLOW && close > sma60) {
          tryBuy(symbol, 'T', TREND_SIZE_BPS);
        }
      }

      // --- Dip sleeve ---
      if (DIP_SYMBOLS.includes(symbol)) {
        if (S.qty > 0n) {
          if (close > S.peak) S.peak = close;
          const value = state.value(symbol, S.qty);
          const lrp = value > 0n && S.cost > 0n ? Math.log(Number(value) / Number(S.cost)) : 0;
          const r120 = ret(symbol, seq, 120);
          const takeProfit = lrp > DIP_TP;
          const trailing = close < S.peak - DIP_TRAIL;
          const stopOut = lrp < DIP_STOP;
          const momentumGone = r120 !== null && r120 < DIP_MOM_EXIT;
          if (takeProfit || trailing || stopOut || momentumGone) {
            orders.push({ side: 'sell', symbol, qty: S.qty, max_slippage_bps: SELL_SLIP_BPS, client_id: `S-${symbol}-${nextCid++}` });
          }
        } else if (S.pendingCid === null && seq >= S.cooldownUntil && seq <= noEntryAfter) {
          const range = logRange(symbol, seq, 60);
          const r15 = ret(symbol, seq, 15);
          const r240 = ret(symbol, seq, 240);
          if (range !== null && r15 !== null && range > DIP_RANGE && r15 < DIP_DROP && (r240 === null || r240 > DIP_TREND)) {
            tryBuy(symbol, 'S', DIP_SIZE_BPS);
          }
        }
      }
    }
    return orders;
  },
});
