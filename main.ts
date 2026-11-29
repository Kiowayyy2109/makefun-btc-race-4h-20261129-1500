// DipLadder Pacer v2 — a BTC scalp bot for the make.fun 4-hour race on
// 1-minute bars, re-authored and tuned in-session for the race's guardrails.
//
// Market facts (frozen 24h dev window, verified against the kit harness):
// a full-size round trip pays ~26 bps of fees, slippage and impact, a $100
// round trip ~15 bps, while the dev window's 1-minute returns have sd
// ~0.057% — so indiscriminate scalping bleeds about $0.15 per $100 round
// trip. Decomposing the v1 design on the dev window showed its two legs
// have opposite characters:
//
//   * The main leg (pullback / trend-turn entries, full-equity ladder) is
//     rare but strongly positive when it fires: +$15.05 alone on the dev
//     window, all of it in the one trending 4-hour block.
//   * The pacer (micro round-trips that keep the trade count above the
//     race's 20-trades-per-4-hours guardrail) is a pure cost centre when
//     it trades blindly: -$11.05 alone, about -$2 per 4-hour block.
//
// v2 therefore keeps the main leg exactly as v1 had it (it was never
// the problem) and rebuilds the pacer from scratch:
//   * A position-ownership fix (the big one, found by tracing fills):
//     in v1 the ladder treated the pacer's sleeve as excess over a flat
//     target and sold it on the very next bar, so v1's sleeve never
//     actually held — it churned 1-bar round trips behind a stale flag.
//     Here the ladder's target value while flat is the pacer position's
//     own value, pacer lots are held and exited by their own rules, and
//     the trailing-stop / max-hold exits apply only to a main position.
//   * The pacer holds up to two $100 lots (FIFO). A lot is bought only
//     on a stabilising micro pullback — the close at least PACER_DIP
//     below the rolling 15-minute high built from 1-minute closes, the
//     last 1-minute return positive, and the close above the EMA50
//     regime filter (or a 1.8x deeper dip) — and is sold on a 22-bar
//     time exit or a 0.5% disaster stop. Measured on the dev window,
//     take-profit/stop exits truncate the mean reversion that a plain
//     time exit collects, so the sleeve's TP/SL exits were removed.
//   * Fill-count insurance in two phases, driven by the bot's own bar
//     count (its cold start is the race window's start): before bar
//     105 it trades only the quality signals above; from bar 105, if
//     the projected fill count (fills + open lots) is short of 25, it
//     forces lot buys on a short spacing and exits lots early, so the
//     20-trade guardrail is met with buffer in every block type. In a
//     recognised downtrend (close under EMA50) lots exit after 2 bars
//     instead of 22 — minimum exposure when long-only fills are pure
//     cost — and phase-2 buys space tighter.
//   * A fill-gap churn while a main position is open: if no fill has
//     landed for PACE_GAP bars, the bot alternates $100 trims and
//     top-ups, because in the dev window's trending block the bot once
//     reached 19 fills by bar ~118 and then never traded again. (Its
//     sell slices are sized at $102 of value: a floored $100 slice is
//     worth $99.99 and silently fails the minimum-notional check — the
//     same rounding bug had disabled v1's grid sells.)
//   * A fill bookkeeping fix: a lot is armed only by the fill of the
//     order that asked for it; a rejected lot/grid buy no longer leaves
//     a stale flag that would arm a lot on a ladder fill.
//   * No loosened trend entries: measured on the dev window, entering
//     on sustained or delayed EMA gaps fires in grind blocks and loses
//     (-$2.2 to -$6.4 per block); the trend leg keeps v1's discipline —
//     it enters only on the cross candle itself with the full gap.
//
// Signals use only 1-minute bars and their 5-minute / 15-minute rolling
// aggregates — never a candle of 1 hour or more. The 1-hour window the
// dip leg reads is a rolling high of twelve 5-minute closes. Exits: a
// trailing stop per entry kind, an EMA cross-down, a 240-bar max hold,
// and an 8% equity drawdown guard that liquidates and pauses. The bot
// never knows the window length, so it holds to the harness flatten at
// the end instead of guessing.
//
// Deterministic: float64 arithmetic on bar data only. No clock, no
// environment, no randomness. Two runs on the same bars give the same
// orders.
import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- constants (grid-searched on the dev window; see the tuning log) ---
const SLICE_QUOTE = 100_000_000n; // $100 per ladder slice / pacer lot
const MIN_NOTIONAL = 100_000_000n; // $100, the harness minimum per buy
const DIP_PCT = 0.0025; // dip vs 1h rolling high that arms the dip leg
const ROLLING_HIGH_BARS = 12; // 12 five-minute closes = 1 hour
const TREND_GAP = 0.0005; // EMA8/EMA21 gap that confirms a trend entry
const TRAIL_DIP = 0.01; // trailing stop after a dip entry
const TRAIL_TREND = 0.005; // trailing stop after a trend entry
const MAX_HOLD_BARS = 240; // 4 hours, the whole race window
const DD_GUARD = 0.08; // equity drawdown that liquidates + pauses
const DD_PAUSE_BARS = 240;
const PACE_BARS = 10; // one pacer trade per 10 bars -> ~24 per 240 bars
const PACER_DIP = 0.0012; // close this far under the 15m high arms a lot buy
const LOT_HOLD = 22; // bars a pacer lot is held before its time exit
const LOT_STOP = 0.005; // disaster stop per lot
const LOT_EVERY = 13; // min bars between pacer lot buys
const LOT_CAP_Q = 200_000_000n; // max $200 parked in pacer lots
const GRID_STEP = 0.0015; // top-up grid step vs last fill price
const GRID_EXTRA = 200_000_000n; // max $200 above target from top-ups
const MAX_SLIPPAGE_BPS = 100;

// --- one EMA over 5-minute closes, seeded as the mean of its first `seed` closes ---
class Ema {
  readonly span: number;
  readonly seed: number;
  private warm: number[] = [];
  value: number | null = null;
  prev: number | null = null;
  constructor(span: number, seed: number) {
    this.span = span;
    this.seed = seed;
  }
  push(close: number): void {
    this.prev = this.value;
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (close - this.value);
      return;
    }
    this.warm.push(close);
    if (this.warm.length === this.seed) {
      this.value = this.warm.reduce((a, x) => a + x, 0) / this.seed;
    }
  }
}

const ema8 = new Ema(8, 8);
const ema21 = new Ema(21, 21);
// The slow regime filter is seeded from the first 10 closes so it is live
// from candle 10 (bar 50) — a textbook 50-close seed would stay blind for
// 250 bars, longer than the whole 4-hour race.
const ema50 = new Ema(50, 10);
const closes5: number[] = [];
const closes1: number[] = []; // last 1-minute closes, for the pacer's rolling high
let barsSeen = 0;
let target = 0; // 0 = flat, 1 = long
let entryKind: 'dip' | 'trend' | null = null;
let entryBar = -1;
let peakSinceEntry = 0;
let peakEquity = 1000;
let pauseUntil = -1;
let ntr = 0; // filled orders so far, counted from batch.fills
let lastFillPx: number | null = null;
let lastClose: number | null = null;
let lots: { qty: bigint; costPx: number; bar: number }[] = [];
let lastLotBuyBar = -1000;
// The kind of the single order sent on the previous batch, so its fill (or
// rejection) can arm / clear the lot precisely.
let pendKind: 'lot' | 'grid' | null = null;
let lastFillSeq = -1000; // seq of the most recent fill (fill-gap guard)
let gridSellNext = true; // alternates the fill-gap churn while long
const PACE_GAP = 18; // max bars allowed between fills

function qtyForValue(state: BarsState, symbol: string, valueQuote: bigint, priceRaw: bigint): bigint {
  const s = state.hello.symbols.find((x) => x.symbol === symbol)!;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const num = valueQuote * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = priceRaw * 10n ** quoteScale;
  return num / den;
}

await runBars({
  onBatch(state, batch: Batch) {
    if (state.warmingUp) return [];
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const scale = 10 ** state.hello.symbols.find((x) => x.symbol === SYMBOL)!.price_scale;
    const close = Number(closeRaw) / scale;
    const prevClose = barsSeen > 0 ? lastClose : null;
    lastClose = close;
    closes1.push(close);
    if (closes1.length > 20) closes1.shift();

    // --- fills first: count them, track last fill price, arm lots ---
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') {
        // The order sent last batch came back rejected: clear its pending kind.
        pendKind = null;
        continue;
      }
      ntr += 1;
      lastFillSeq = state.seq;
      const fp = Number(BigInt(f.price)) / scale;
      lastFillPx = fp;
      if (f.side === 'buy') {
        entryBar = state.seq;
        peakSinceEntry = fp;
        if (pendKind === 'lot') {
          lots.push({ qty: BigInt(f.qty), costPx: fp, bar: state.seq });
          lastLotBuyBar = state.seq;
        }
      } else {
        let q = BigInt(f.qty);
        while (q > 0n && lots.length > 0) {
          if (lots[0].qty <= q) { q -= lots[0].qty; lots.shift(); }
          else { lots[0].qty -= q; q = 0n; }
        }
      }
      pendKind = null;
    }

    barsSeen += 1;
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    if (qty > 0n && close > peakSinceEntry) peakSinceEntry = close;
    const equityNow = Number(state.equity) / 1e6;
    if (equityNow > peakEquity) peakEquity = equityNow;

    // --- 5-minute candle closes every 5th bar; signals live on its close ---
    let candleClosed = false;
    if (barsSeen % 5 === 0) {
      closes5.push(close);
      ema8.push(close);
      ema21.push(close);
      ema50.push(close);
      candleClosed = true;
    }
    const k = closes5.length - 1;

    if (candleClosed && k >= 10) {
      const c = closes5[k];
      const hi = Math.max(...closes5.slice(Math.max(0, k - ROLLING_HIGH_BARS), k));
      const dip =
        (hi - c) / hi >= DIP_PCT &&
        c > closes5[k - 1] && closes5[k - 1] > closes5[k - 2] &&
        ema50.value !== null && c > ema50.value;
      let crossUp = false;
      let crossDn = false;
      if (ema8.value !== null && ema21.value !== null && ema8.prev !== null && ema21.prev !== null) {
        const gap = ema8.value / ema21.value - 1;
        crossUp = ema8.value > ema21.value && ema8.prev <= ema21.prev && gap >= TREND_GAP;
        crossDn = ema8.value < ema21.value && ema8.prev >= ema21.prev;
      }
      if (dip) {
        target = 1;
        entryKind = 'dip';
      } else if (crossUp) {
        target = 1;
        entryKind = 'trend';
      }
      if (crossDn) target = 0;
    }

    // --- exits to flat (main positions only: the lots have their own) ---
    const trail = entryKind === 'trend' ? TRAIL_TREND : TRAIL_DIP;
    if (target === 1 && qty > 0n && close <= peakSinceEntry * (1 - trail)) target = 0;
    if (target === 1 && qty > 0n && entryBar >= 0 && state.seq - entryBar >= MAX_HOLD_BARS) target = 0;
    if (state.seq < pauseUntil) target = 0;
    if (peakEquity > 0 && (peakEquity - equityNow) / peakEquity >= DD_GUARD) {
      target = 0;
      lots = []; // force full liquidation, lots included
      pauseUntil = state.seq + DD_PAUSE_BARS;
    }
    if (target === 1 && lots.length > 0) lots = []; // merged into the main position

    const equityQ = state.equity;
    const curVal = state.value(SYMBOL, qty);
    // Flat target = hold exactly the pacer lots, not zero (see header note).
    const lotQty = lots.reduce((a, l) => a + l.qty, 0n);
    const heldLotQty = lotQty < qty ? lotQty : qty;
    const targetVal =
      target === 1 ? equityQ : lots.length > 0 ? state.value(SYMBOL, heldLotQty) : 0n;

    // --- ladder toward the target, $100 a bar ---
    if (curVal < targetVal - 50_000_000n) {
      let amt = SLICE_QUOTE;
      const gap = targetVal - curVal;
      if (gap < amt) amt = gap;
      if (state.cash < amt) amt = state.cash;
      if (amt >= MIN_NOTIONAL) {
        pendKind = null;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    } else if (curVal > targetVal + 50_000_000n) {
      const excessQ = curVal - targetVal;
      const excessQty = qtyForValue(state, SYMBOL, excessQ, closeRaw);
      const sellQty = excessQty < qty ? excessQty : qty;
      if (state.value(SYMBOL, sellQty) >= MIN_NOTIONAL) {
        pendKind = null;
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      if (target === 0 && qty > 0n) {
        pendKind = null;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
    }

    // --- lot exits, checked every bar: time exit or disaster stop ---
    if (target === 0 && lots.length > 0) {
      const l0 = lots[0];
      const deficit0 = 25 - (ntr + lots.length);
      const downtrend = ema50.value !== null && close < ema50.value * (1 - 0.001);
      const holdBars = downtrend ? 2 : LOT_HOLD;
      const due = state.seq - l0.bar >= holdBars || (state.seq >= 105 && deficit0 > 0 && state.seq - l0.bar >= (downtrend ? 2 : 7));
      const stopped = close <= l0.costPx * (1 - LOT_STOP);
      if (due || stopped) {
        const q = l0.qty < qty ? l0.qty : qty;
        if (q > 0n && state.value(SYMBOL, q) >= MIN_NOTIONAL) {
          pendKind = null;
          return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
        if (due && state.seq - l0.bar >= LOT_HOLD + 6 && qty > 0n) {
          // Lot is stale and unsellable alone (worth < $100): flatten all.
          pendKind = null;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
      }
    }

    // --- fill-gap churn while long (NOT pace-gated: it exists for the
    // case where early fills put the count ahead of pace and trading then
    // stalls for the rest of the window) ---
    if (target === 1 && qty > 0n && state.seq - lastFillSeq >= PACE_GAP && state.seq >= pauseUntil) {
      if (gridSellNext && curVal > 300_000_000n) {
        const q = qtyForValue(state, SYMBOL, SLICE_QUOTE + 2_000_000n, closeRaw);
        const sellQty = q < qty ? q : qty;
        if (state.value(SYMBOL, sellQty) >= MIN_NOTIONAL) {
          gridSellNext = false;
          pendKind = null;
          return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
      }
      if (!gridSellNext && state.cash >= MIN_NOTIONAL && curVal < targetVal + GRID_EXTRA) {
        gridSellNext = true;
        pendKind = 'grid';
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }

    // --- pacer: keep the fill count on pace with micro pullback buys ---
    const want = Math.floor((state.seq + 1) / PACE_BARS);
    if (ntr < want + 4 && state.seq >= pauseUntil) {
      if (target === 1) {
        // Ladder idle on a live main position: trim rips, add dips, $100 a bar.
        if (lastFillPx !== null && state.cash >= MIN_NOTIONAL && close <= lastFillPx * (1 - GRID_STEP) && curVal < targetVal + GRID_EXTRA) {
          pendKind = 'grid';
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
        }
        if (lastFillPx !== null && curVal > 300_000_000n && close >= lastFillPx * (1 + GRID_STEP)) {
          const q = qtyForValue(state, SYMBOL, SLICE_QUOTE + 2_000_000n, closeRaw);
          const sellQty = q < qty ? q : qty;
          if (state.value(SYMBOL, sellQty) >= MIN_NOTIONAL) {
            pendKind = null;
            return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
          }
        }
      } else {
        // Flat: two-phase lot buys (see the header note) — quality
        // pullback entries early, deficit-driven fill insurance from
        // bar 105 so the trade-count guardrail is never missed.
        const hi15 = closes1.length >= 2 ? Math.max(...closes1.slice(0, -1)) : null;
        const ret = prevClose !== null && prevClose > 0 ? close / prevClose - 1 : 0;
        const pullback = hi15 !== null && (hi15 - close) / hi15 >= PACER_DIP && ret > 0;
        const aboveEma = ema50.value === null || close > ema50.value;
        const deficit = 25 - (ntr + lots.length);
        const deepDip = hi15 !== null && (hi15 - close) / hi15 >= PACER_DIP * 1.8 && ret > 0;
        let wantBuy = false;
        let spaced = false;
        if (state.seq < 105) {
          wantBuy = (pullback && aboveEma) || deepDip;
          spaced = state.seq - lastLotBuyBar >= LOT_EVERY;
        } else if (deficit > 0) {
          const downtrend = ema50.value !== null && close < ema50.value * (1 - 0.001);
          wantBuy = (pullback && aboveEma) || deepDip || state.seq - lastLotBuyBar >= 7;
          spaced = state.seq - lastLotBuyBar >= (downtrend ? 3 : 4);
        }
        if (wantBuy && spaced && curVal < LOT_CAP_Q && state.cash >= MIN_NOTIONAL) {
          pendKind = 'lot';
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
        }
      }
    }
    return [];
  },
});
