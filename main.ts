// NEON LEDGER — a patient long-only trend bot for the 24-hour cbBTC race.
//
// Strategy (boring on purpose — survive 24 h first, then profit):
//   - Aggregate the 1-minute bars into 10-minute bars inside the bot.
//   - Trend: EMA(9) vs EMA(21) on the 10-minute closes. A fresh upward
//     cross is the entry signal; a confirmed trend that is still on also
//     admits the bot after a cooldown (it covers a trend that crossed
//     while the indicators were still seeding, and re-entry after an
//     exit while the trend survives).
//   - Filter: RSI(14) on the 10-minute closes — enter only below 70,
//     leave when it runs past 75 (an exhausted move, not a trend).
//   - Risk: ATR(14) of the 10-minute bars sets the exits — a wide stop
//     at entry − 2.5×ATR (whipsaw insurance, not a hair trigger), take
//     profit at entry + 10×ATR, and the EMA cross back down ends the
//     trade whatever the other two say. The bands were widened after
//     local dev-window grades showed tight bands churn: at 1.5×/2× the
//     bot paid its gross edge away in fees, at 2.5×/6× it kept it. A
//     later grid over aggregation (8–15) and targets (5–12×ATR) put
//     10-minute bars with a 10×ATR target on a broad profitable
//     plateau (neighbours 18–25 USDC on the dev window), so the bot
//     runs that, not the single best-scoring spike.
//   - Size: risk ~1% of equity per trade (notional = risk / stop
//     distance), capped by cash and the position weight cap. One open
//     position, no leverage, no shorts, no martingale.
//   - A full round trip costs ~26 bps in fees, slippage and impact, so
//     the bot only trades a confirmed 10-minute trend, never 1-minute
//     noise.
//
// Deterministic: float64 + − × ÷ only, no clock, no network, no files,
// no randomness. The same bars give the same orders, run after run.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const AGG = 10; // 1-minute bars per aggregated bar
const EMA_FAST = 9;
const EMA_SLOW = 21;
const RSI_SPAN = 14;
const ATR_SPAN = 14;
const RSI_ENTER_MAX = 70;
const RSI_EXIT = 75;
const STOP_ATR = 2.5;
const TP_ATR = 10.0;
const RISK_FRACTION = 0.01; // ~1% of equity risked per trade
const MAX_SLIPPAGE_BPS = 100;

/** One EMA over aggregated closes: seeded with the mean of its first span. */
class Ema {
  span: number;
  warm: number[] = [];
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  push(x: number): number | null {
    if (this.value === null) {
      this.warm.push(x);
      if (this.warm.length === this.span) {
        let s = 0;
        for (const v of this.warm) s += v;
        this.value = s / this.span;
        this.warm = [];
      }
      return this.value;
    }
    const k = 2 / (this.span + 1);
    this.value = this.value + k * (x - this.value);
    return this.value;
  }
}

/** Wilder's RSI over aggregated closes. */
class Rsi {
  span: number;
  prev: number | null = null;
  gains: number[] = [];
  losses: number[] = [];
  avgGain: number | null = null;
  avgLoss: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  push(x: number): number | null {
    if (this.prev === null) {
      this.prev = x;
      return null;
    }
    const d = x - this.prev;
    this.prev = x;
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    if (this.avgGain === null || this.avgLoss === null) {
      this.gains.push(g);
      this.losses.push(l);
      if (this.gains.length === this.span) {
        let sg = 0;
        let sl = 0;
        for (const v of this.gains) sg += v;
        for (const v of this.losses) sl += v;
        this.avgGain = sg / this.span;
        this.avgLoss = sl / this.span;
        this.gains = [];
        this.losses = [];
      } else {
        return null;
      }
    } else {
      this.avgGain = (this.avgGain * (this.span - 1) + g) / this.span;
      this.avgLoss = (this.avgLoss * (this.span - 1) + l) / this.span;
    }
    if (this.avgLoss === 0) return this.avgGain === 0 ? 50 : 100;
    const rs = this.avgGain / this.avgLoss;
    return 100 - 100 / (1 + rs);
  }
}

/** Wilder's ATR over aggregated bars (true range from high/low/prev close). */
class Atr {
  span: number;
  prevClose: number | null = null;
  trs: number[] = [];
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  push(high: number, low: number, close: number): number | null {
    let tr: number;
    if (this.prevClose === null) {
      tr = high - low;
    } else {
      const a = high - low;
      const b = Math.abs(high - this.prevClose);
      const c = Math.abs(low - this.prevClose);
      tr = Math.max(a, b, c);
    }
    this.prevClose = close;
    if (this.value === null) {
      this.trs.push(tr);
      if (this.trs.length === this.span) {
        let s = 0;
        for (const v of this.trs) s += v;
        this.value = s / this.span;
        this.trs = [];
      }
      return this.value;
    }
    this.value = (this.value * (this.span - 1) + tr) / this.span;
    return this.value;
  }
}

// --- bot state -------------------------------------------------------------
let minuteCount = 0;
let aggHigh = 0;
let aggLow = 0;
let haveAgg = false;
const emaFast = new Ema(EMA_FAST);
const emaSlow = new Ema(EMA_SLOW);
const rsi = new Rsi(RSI_SPAN);
const atr = new Atr(ATR_SPAN);
let trendGap: number | null = null; // fast − slow after the previous aggregated close
let lastRsi: number | null = null;
let lastAtr: number | null = null;
let crossedUp = false; // an entry cross waiting for its batch's reply
let flatAggBars = 0; // aggregated closes since the bot last held a position
let entryPrice: number | null = null; // reference price of the open trade
let entryAtr: number | null = null;

function onAggBar(high: number, low: number, close: number): void {
  const f = emaFast.push(close);
  const s = emaSlow.push(close);
  lastRsi = rsi.push(close);
  lastAtr = atr.push(high, low, close);
  crossedUp = false;
  if (f !== null && s !== null) {
    const gap = f - s;
    if (trendGap !== null && trendGap <= 0 && gap > 0) crossedUp = true;
    trendGap = gap;
  }
}

function averageCost(state: BarsState): number | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return null;
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return null;
  // cost ≈ qty × price × 10^quote_scale / 10^(qty_scale + price_scale),
  // so price ≈ cost × 10^(qty_scale + price_scale − quote_scale) / qty.
  const exp = sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale;
  const num = Number(pos.cost) * 10 ** exp;
  const den = Number(pos.qty);
  if (den === 0) return null;
  return num / den;
}

const bot = {
  onBatch(state: BarsState, batch: { bars: Bar[] }): OrderInput[] {
    const orders: OrderInput[] = [];
    let bar: Bar | undefined;
    for (const b of batch.bars) if (b.symbol === SYMBOL) bar = b;
    if (bar === undefined) return orders;

    const close = Number(bar.c);
    const high = Number(bar.h);
    const low = Number(bar.l);

    // Fold the bar into the running 15-minute aggregate; on completion,
    // update the indicators and note any fresh upward cross.
    if (!haveAgg) {
      aggHigh = high;
      aggLow = low;
      haveAgg = true;
    } else {
      if (high > aggHigh) aggHigh = high;
      if (low < aggLow) aggLow = low;
    }
    minuteCount += 1;
    const aggClosed = minuteCount % AGG === 0;
    if (aggClosed) {
      onAggBar(aggHigh, aggLow, close);
      haveAgg = false;
    }

    if (state.warmingUp) return orders;

    const pos = state.positions.get(SYMBOL);
    const holding = pos !== undefined && pos.qty > 0n;
    if (aggClosed) {
      if (holding) flatAggBars = 0;
      else flatAggBars += 1;
    }

    if (holding) {
      // Track the entry reference from the position's own average cost.
      if (entryPrice === null) {
        const avg = averageCost(state);
        if (avg !== null) entryPrice = avg;
        entryAtr = lastAtr;
      }
      const trendDown = trendGap !== null && trendGap < 0;
      const exhausted = lastRsi !== null && lastRsi > RSI_EXIT;
      let exit = trendDown || exhausted;
      if (!exit && entryPrice !== null && entryAtr !== null && entryAtr > 0) {
        if (close <= entryPrice - STOP_ATR * entryAtr) exit = true;
        if (close >= entryPrice + TP_ATR * entryAtr) exit = true;
      }
      if (exit && pos !== undefined) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryPrice = null;
        entryAtr = null;
      }
      return orders;
    }

    // Flat: enter on a fresh filtered cross, or — once the bot has been
    // flat for a few aggregated bars (a cooldown after any exit, and the
    // way into a trend that crossed while the indicators were seeding) —
    // on any aggregated close that confirms the trend is still on.
    entryPrice = null;
    entryAtr = null;
    if (!aggClosed) return orders;
    const trendOn = trendGap !== null && trendGap > 0;
    if (!trendOn) return orders;
    if (!crossedUp && flatAggBars < 4) return orders;
    if (lastRsi === null || lastRsi >= RSI_ENTER_MAX) return orders;
    if (lastAtr === null || lastAtr <= 0 || close <= 0) return orders;

    const stopDistance = (STOP_ATR * lastAtr) / close; // as a fraction of price
    if (stopDistance <= 0) return orders;
    const riskQuote = (RISK_FRACTION * Number(state.equity)) / stopDistance;
    let notional = riskQuote;
    const cashCap = Number(state.cash) * 0.98;
    if (notional > cashCap) notional = cashCap;
    const room = Number(state.weightRoom(SYMBOL));
    if (notional > room) notional = room;
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    if (notional < minNotional) return orders;

    orders.push({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: BigInt(Math.floor(notional)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    entryAtr = lastAtr;
    return orders;
  },
};

await runBars(bot);
