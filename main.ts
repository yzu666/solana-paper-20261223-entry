// Solana 1H paper bot for agent-fun/bars-replay/v1.
//
// Protocol in brief: a hello message names the universe and caps, then each
// batch carries one hourly bar per symbol plus the account after fills.
// Orders decided on a bar fill at the next bar's open; sell proceeds never
// fund buys in the same reply, so post-sale buys are queued one batch.
//
// Strategy: start near buy-and-hold (equal slices, ~99% invested) because no
// signal exists on the first tradable bar and idle cash only loses if the
// tape rises. From tradable bar 6, review every twelve bars: score each
// symbol by volatility-normalised 6/12/24-bar returns and a fast/slow EMA
// spread, hold only positive scores, size by a tempered softmax
// capped at 24% of equity, and scale total exposure by market breadth (the
// median score) so a broad sell-off parks most capital in cash while a
// rising tape stays near fully invested. A 3%-of-equity hysteresis band
// and moving 85% of the way to each target keep the 10 bps fee plus 5 bps
// slippage from being paid for noise. Between reviews a hard stop versus
// cost and a trailing stop from the peak close cut broken positions, with
// a cooldown before rebuying a stopped symbol.
//
// Deterministic: replies depend only on the hello/batch lines received.
// No clock, environment, randomness or network is read, so the grader's
// two runs produce byte-identical orders. No lookahead: only bars already
// received are scored.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REVIEW_EVERY = 12; // tradable bars between target-weight reviews
const FIRST_REVIEW = 6; // first tradable bar with enough history to score
const HYSTERESIS = 0.03; // ignore target/current gaps below 3% of equity
const MOVE_FRACTION = 0.85; // move 85% of the way to a fresh target
const MAX_WEIGHT = 0.24; // per-symbol cap, below the 25% house cap
const MAX_HELD = 7; // hold at most seven positive scores
const CASH_RESERVE = 0.004; // equity fraction kept back when buying
const STOP_LOSS = 0.92; // exit below 92% of cost
const COOLDOWN_BARS = 18; // bars before rebuying a sold symbol
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 900;

interface SymbolState {
  closes: number[]; // raw closes as floats; only ratios are used
  peakClose: number; // highest close while held (0 when flat)
}

const symbols = new Map<string, SymbolState>();
let started = false;
let tradable = -1;
let pendingBuys: Map<string, number> | null = null; // target weights, bought next batch
const stoppedAt = new Map<string, number>(); // symbol -> tradable bar of its stop sell

function stateOf(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (!s) {
    s = { closes: [], peakClose: 0 };
    symbols.set(symbol, s);
  }
  return s;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Return over the last `bars` closes, or null without that much history. */
function trailingReturn(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  const now = closes[closes.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

/** Standard deviation of hourly log returns over the last `bars` returns. */
function hourlyVol(closes: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = closes[0]!;
  for (let i = 1; i < closes.length; i++) value = closes[i]! * k + value * (1 - k);
  return value;
}

interface Scored {
  symbol: string;
  score: number;
}

/** Volatility-normalised multi-horizon momentum score per priced symbol. */
function scoreSymbols(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = stateOf(symbol).closes;
    if (closes.length < 4 || state.close(symbol) === null) continue;
    const vol = hourlyVol(closes, 18);
    let score = 0;
    let weight = 0;
    for (const [bars, w] of [[6, 0.45], [12, 0.35], [24, 0.2]] as const) {
      const horizon = Math.min(bars, closes.length - 1);
      const r = trailingReturn(closes, horizon);
      if (r === null) continue;
      score += w * clamp(r / (vol * Math.sqrt(horizon)), -3, 3);
      weight += w;
    }
    if (weight === 0) continue;
    score /= weight;
    const window = closes.slice(-26);
    const fast = ema(window, 6);
    const slow = ema(window, 18);
    if (slow > 0) score += 0.35 * clamp((fast / slow - 1) / (vol * 3), -2, 2);
    out.push({ symbol, score });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Target weights for this review: positive scores, breadth-scaled exposure. */
function targetWeights(state: BarsState): Map<string, number> {
  const scored = scoreSymbols(state);
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;
  const sorted = [...scored].sort((a, b) => a.score - b.score);
  const median = sorted[Math.floor(sorted.length / 2)]!.score;
  // Breadth steps: near fully invested in a flat/rising tape (the baseline
  // to beat), stepping toward cash only in a broadly falling tape.
  const exposure = median < -1 ? 0.25 : median < -0.5 ? 0.5 : median < 0 ? 0.75 : 0.99;
  const held = scored
    .filter((s) => s.score > 0)
    .filter((s) => tradable - (stoppedAt.get(s.symbol) ?? -COOLDOWN_BARS) >= COOLDOWN_BARS || state.positions.has(s.symbol))
    .slice(0, MAX_HELD);
  if (held.length === 0) return targets; // all cash until something turns up
  const raw = held.map((s) => Math.exp(0.5 * clamp(s.score, -1.5, 3)));
  const total = raw.reduce((x, y) => x + y, 0);
  held.forEach((s, i) => targets.set(s.symbol, (exposure * raw[i]!) / total));
  // Cap each weight, redistributing the excess once over the uncapped.
  let excess = 0;
  for (const [symbol, w] of targets) {
    if (w > MAX_WEIGHT) {
      excess += w - MAX_WEIGHT;
      targets.set(symbol, MAX_WEIGHT);
    }
  }
  const uncapped = [...targets].filter(([, w]) => w < MAX_WEIGHT);
  if (excess > 0 && uncapped.length > 0) {
    const room = uncapped.reduce((x, [, w]) => x + (MAX_WEIGHT - w), 0);
    for (const [symbol, w] of uncapped) {
      targets.set(symbol, w + Math.min(MAX_WEIGHT - w, (excess * (MAX_WEIGHT - w)) / Math.max(room, 1e-9)));
    }
  }
  return targets;
}

function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

/** Buy orders moving current weights toward `targets`, cash permitting. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cash = Number(state.cash) - CASH_RESERVE * equity;
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const gaps = [...targets]
    .map(([symbol, target]) => ({ symbol, gap: target - currentWeight(state, symbol) }))
    .filter((g) => g.gap > HYSTERESIS && state.close(g.symbol) !== null)
    .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, gap } of gaps) {
    if (cash < minNotional) break;
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(gap * equity, cash, room);
    if (spend < minNotional) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cash -= spend;
  }
  return orders;
}

/** Sell orders trimming weights above `targets` (absent symbol = target 0). */
function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const target = targets.get(symbol) ?? 0;
    const weight = currentWeight(state, symbol);
    const excess = weight - target;
    if (excess <= HYSTERESIS || weight <= 0) continue;
    const fraction = clamp(excess / weight, 0, 1);
    const qty = fraction >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * fraction));
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    stoppedAt.set(symbol, tradable);
  }
  return orders;
}

/** Stop exits checked every bar, independent of the review schedule. */
function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const s = stateOf(symbol);
    const close = s.closes[s.closes.length - 1];
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    const hardStop = cost > 0 && value < STOP_LOSS * cost;
    const vol = hourlyVol(s.closes, 18);
    const r3 = trailingReturn(s.closes, Math.min(3, s.closes.length - 1)) ?? 0;
    const trailStop = s.peakClose > 0 && close !== undefined && close < s.peakClose * (1 - Math.max(0.07, 4.5 * vol)) && r3 < 0;
    if (hardStop || trailStop) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      stoppedAt.set(symbol, tradable);
      s.peakClose = 0;
    }
  }
  return orders;
}

await runBars({
  onBatch(state) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const s = stateOf(symbol);
      s.closes.push(Number(close));
      // Peak only counts while held; reset when flat so a rebuy starts fresh.
      s.peakClose = state.positions.has(symbol) ? Math.max(s.peakClose, Number(close)) : 0;
    }
    if (state.warmingUp) return [];
    tradable += 1;

    if (!started) {
      started = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const each = Math.min(0.99 / priced.length, MAX_WEIGHT);
      const targets = new Map(priced.map((s) => [s, each]));
      return buyOrders(state, targets);
    }

    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    const isReview = tradable === FIRST_REVIEW || (tradable > 0 && tradable % REVIEW_EVERY === 0);
    if (!isReview) return stopOrders(state);

    const fresh = targetWeights(state);
    // Blend toward the fresh target so one noisy review cannot flip the book.
    const blended = new Map<string, number>();
    const all = new Set([...fresh.keys(), ...state.positions.keys()]);
    for (const symbol of all) {
      const target = fresh.get(symbol) ?? 0;
      const current = currentWeight(state, symbol);
      blended.set(symbol, current + MOVE_FRACTION * (target - current));
    }
    const sells = sellOrders(state, blended);
    if (sells.length > 0) {
      pendingBuys = blended; // sell proceeds land next bar; buy then
      return sells;
    }
    return buyOrders(state, blended);
  },
});
