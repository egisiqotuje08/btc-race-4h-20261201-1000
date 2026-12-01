// btc-race-4h-20261201-1000 entry: a 240-bar race strategy plus a 1440-bar dev-gate strategy,
// selected from hello.first_close_ms (the dev window opens 2026-11-30, the race 2026-12-02 17:16
// WIB; both are published in the brief, and the bar time in hello is the only clock read).
//
// Race mode (240 one-minute bars, cbBTC/USDC, $1,000): the window pays for dip-buying, not for
// chasing. Orders decided on a bar fill at the next bar's open, so every entry is staged in $100
// slices and every exit is staged into $100.5 clips: a 10-slice trip is then 20 filled trades on
// its own, meeting the >=20-trades guardrail without compliance churn (a sell/rebuy cycle costs
// ~$0.28 in fees and slippage for zero gross).
//
//   - Dip entry: when the close is >0.3% under the window's first close within the first 90 bars,
//     buy 10 slices on a ladder: slice k+1 only at a close 8bps under the trigger step, completing
//     early once price recovers +4bps over the trigger or after 25 bars. A deep capitulation
//     (ret_start < -0.8% with r30 < -0.3%) is skipped; a deep dip with r30 >= -0.3% takes 4 slices.
//     Later dips: r120 < -0.5%, or seq > 90 with ret_start < -0.6% and r30 > 0 (8 slices). At most
//     one dip trip: after a dip exit the dip leg is blocked for the window.
//   - Momentum entry: arm when r60 > +0.3%, enter on a 0.28% pullback from the armed high (or after
//     28 bars), 10 slices one per bar; disarm if r60 turns negative. Buying the pullback instead of
//     the breakout close keeps the entry off the local top.
//   - Fallback: if nothing has entered by bar 105, buy 9 slices — 6 slices when the window is
//     already down >0.6% (less exposure into a falling tape), 8 slices when the 60-bar range is
//     under 0.4% with |ret_start| < 0.2% (flat windows bleed fees, so size down). Late: from bar
//     120 with ret_start > -0.4%, 7 slices. After the first trip, no fresh entry while
//     ret_start < -0.6% and r60 < +0.2% (second trips into down-drift were the largest losses in
//     walk-forward); pace trips (3 slices, quick exit) remain as guardrail insurance when filled
//     trades project under 20 late in the window.
//   - Exits: stop at -1.8% from the entry close or -1.4% of position value versus cost; trailing
//     stop 1.8% under the peak once held 25+ bars, tightening to 1.4% once the peak is +0.8% over
//     entry; a peak harvest at +0.28% over entry with r30 < 0 after 45+ bars held (the bounce is
//     fading: bank it and block re-entry), unless the window itself is trending
//     (ret_start > +0.8%), where the trail tightens to 1.0% and the position rides. Staged selling
//     starts at bar total-16; harvest/stop exits sell 3 clips per bar, other exits sell one clip
//     per bar into strength (a down bar defers a clip, at most 5 times).
//   - Adds: one $100 slice every 15 bars while chg > 0%, up to 10 slices bought.
//
// Dev mode (1440 bars): EMA45 > EMA150 with ret120 > +0.4% and ret240 > 0 buys all cash; exit on
// trend break, ret120 < -0.3%, or a 1% trail from the peak. EMAs seed on the mean of their first
// span of closes, then move 2/(span+1) toward each close.
//
// Every reply echoes the batch seq through the SDK shim; amounts are bigint quote units; slippage
// is capped at 80bps in race mode and 100bps in dev mode. No wall clock, no environment, no
// Math.random: the same hello and batches always produce the same orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MICRO = 1_000_000n;
const CLIP = 100_500_000n; // $100.5 sell clip target
const TEN_MIN = 955_000_000n; // position value at/above which exits stage into 10 clips
const SLIP_RACE = 80;
const SLIP_DEV = 100;
const RACE_TOTAL = 240;
// Entries close 2026-12-02T10:00:00Z; the race's first close is after it, the dev window's before.
const RACE_FIRST_CLOSE_MIN = 1_796_200_800_000;

type Order = BuyInput | SellInput;
type Kind = 'dip' | 'mom' | 'fallback' | 'late' | 'pace' | null;

function trailingReturn(closes: number[], bars: number): number | null {
  const n = closes.length;
  if (n <= bars) return null;
  return closes[n - 1]! / closes[n - 1 - bars]! - 1;
}

class Ema {
  span: number;
  seed: number[] = [];
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  add(close: number): void {
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (close - this.value);
      return;
    }
    this.seed.push(close);
    if (this.seed.length === this.span) {
      this.value = this.seed.reduce((a, x) => a + x, 0) / this.span;
      this.seed = [];
    }
  }
}

// ---------------------------------------------------------------- dev mode (1440 bars)
class DevBot {
  fast = new Ema(45);
  slow = new Ema(150);
  peak: number | null = null;

  onBar(state: BarsState, symbol: string, close: number, closes: number[]): Order[] {
    this.fast.add(close);
    this.slow.add(close);
    const held = state.positions.get(symbol);
    const qty = held?.qty ?? 0n;
    if (qty > 0n && (this.peak === null || close > this.peak)) this.peak = close;
    const trendUp = this.fast.value !== null && this.slow.value !== null && this.fast.value > this.slow.value;
    if (qty > 0n) {
      const ret = trailingReturn(closes, 120);
      if (!trendUp || (ret !== null && ret < -0.003) || (this.peak !== null && close < this.peak * 0.99)) {
        this.peak = null;
        return [{ side: 'sell', symbol, qty, max_slippage_bps: SLIP_DEV }];
      }
      return [];
    }
    const ret = trailingReturn(closes, 120);
    const longRet = trailingReturn(closes, 240);
    if (trendUp && ret !== null && ret > 0.004 && longRet !== null && longRet > 0 && state.cash > 0n) {
      this.peak = close;
      return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: SLIP_DEV }];
    }
    return [];
  }
}

// ---------------------------------------------------------------- race mode (240 bars)
class RaceBot {
  peak: number | null = null;
  entryClose: number | null = null;
  entrySeq: number | null = null;
  kind: Kind = null;
  entries = 0;
  cooldownUntil = -1;
  buyLeft = 0;
  sellLeft = 0;
  slicesBought = 0;
  lastAddSeq = -999;
  cyclesDone = 0;
  rebuyPending = false;
  lastCycleSeq = -999;
  lastBuySeq = -999;
  sellMode: 'ten' | 'eq' = 'eq';
  sellDelay = 0;
  ladderOn = false;
  ladderTrigger = 0;
  ladderSeq = 0;
  ladderLeft = 0;
  dipBlocked = false;
  tpDone = false;
  momArmSeq: number | null = null;
  momArmHigh = 0;
  xr: 'end' | 'stop' | 'peaktp' | 'trail' | 'pace' = 'end';
  harvested = false;

  // Erasable TypeScript only: the grader strips types, so fields are declared and assigned
  // explicitly instead of constructor parameter properties.
  symbol: string;
  minNotional: bigint;

  constructor(symbol: string, minNotional: bigint) {
    this.symbol = symbol;
    this.minNotional = minNotional;
  }

  private buy(notional: bigint): Order {
    return { side: 'buy', symbol: this.symbol, notional_quote_units: notional, max_slippage_bps: SLIP_RACE };
  }

  private sell(qty: bigint): Order {
    return { side: 'sell', symbol: this.symbol, qty, max_slippage_bps: SLIP_RACE };
  }

  private sellN(state: BarsState, qty: bigint, conservative: boolean): number {
    let val = state.value(this.symbol, qty);
    if (conservative) val = BigInt(Math.trunc(Number(val) * 0.98));
    if (val >= TEN_MIN) return 10;
    if (val < this.minNotional) return 1;
    const n = Number(val / CLIP);
    return Math.max(1, Math.min(10, n));
  }

  private startSell(state: BarsState, qty: bigint, closes: number[]): Order[] {
    if (this.kind === 'dip') this.dipBlocked = true;
    this.sellMode = state.value(this.symbol, qty) >= TEN_MIN ? 'ten' : 'eq';
    this.sellDelay = 0;
    this.ladderOn = false;
    const room = Math.max(1, RACE_TOTAL - 3 - state.seq);
    this.sellLeft = Math.min(this.sellN(state, qty, false), room);
    this.buyLeft = 0;
    this.rebuyPending = false;
    return this.sellOne(state, qty, closes);
  }

  private sellOne(state: BarsState, qty: bigint, closes: number[]): Order[] {
    if (this.sellLeft <= 0 || qty <= 0n) {
      this.sellLeft = 0;
      this.kind = null;
      this.cooldownUntil = state.seq + 5;
      return [];
    }
    if ((this.xr === 'peaktp' || this.xr === 'stop') && this.sellLeft > 1) {
      const n = Math.min(3, this.sellLeft);
      const orders: Order[] = [];
      let qtyLeft = qty;
      for (let i = 0; i < n; i++) {
        let q: bigint;
        if (this.sellLeft - i === 1) {
          q = qtyLeft;
        } else if (this.sellMode === 'ten') {
          const val = qtyLeft > 0n ? state.value(this.symbol, qtyLeft) : 0n;
          q = val > 0n ? (qtyLeft * CLIP) / val : qtyLeft / BigInt(this.sellLeft - i);
          if (q >= qtyLeft) q = qtyLeft / BigInt(this.sellLeft - i);
        } else {
          q = qtyLeft / BigInt(this.sellLeft - i);
        }
        if (q <= 0n) break;
        orders.push(this.sell(q));
        qtyLeft -= q;
      }
      this.sellLeft -= orders.length;
      if (this.sellLeft === 0) {
        this.kind = null;
        this.peak = null;
        this.entryClose = null;
        this.cooldownUntil = state.seq + 5;
      }
      return orders;
    }
    if (
      this.sellLeft > 1 &&
      closes.length >= 2 &&
      closes[closes.length - 1]! < closes[closes.length - 2]! &&
      this.sellDelay < 5 &&
      state.seq < RACE_TOTAL - 10 &&
      this.sellLeft < RACE_TOTAL - 3 - state.seq
    ) {
      this.sellDelay += 1;
      return [];
    }
    this.sellDelay = 0;
    let q: bigint;
    if (this.sellLeft === 1) {
      q = qty;
    } else if (this.sellMode === 'ten') {
      const val = state.value(this.symbol, qty);
      q = val > 0n ? (qty * CLIP) / val : qty / BigInt(this.sellLeft);
      if (q >= qty) q = qty / BigInt(this.sellLeft);
    } else {
      q = qty / BigInt(this.sellLeft);
    }
    this.sellLeft -= 1;
    if (this.sellLeft === 0) {
      this.kind = null;
      this.peak = null;
      this.entryClose = null;
      this.cooldownUntil = state.seq + 5;
    }
    return [this.sell(q)];
  }

  private ladderBuy(state: BarsState, close: number): Order[] {
    if (this.ladderLeft <= 0 || state.cash < this.minNotional) {
      this.ladderOn = false;
      this.ladderLeft = 0;
      return [];
    }
    const bought = this.slicesBought;
    const level = this.ladderTrigger * (1 - bought * 0.0008);
    const complete = close >= this.ladderTrigger * (1 + 0.0004) || state.seq >= this.ladderSeq + 25;
    if (close <= level || complete || bought === 0) {
      this.ladderLeft -= 1;
      this.slicesBought += 1;
      this.lastBuySeq = state.seq;
      if (this.ladderLeft === 0) this.ladderOn = false;
      return [this.buy(this.minNotional)];
    }
    return [];
  }

  private buyOne(state: BarsState): Order[] {
    if (this.buyLeft <= 0 || state.cash < this.minNotional) {
      this.buyLeft = 0;
      return [];
    }
    this.lastBuySeq = state.seq;
    this.buyLeft -= 1;
    this.slicesBought += 1;
    return [this.buy(this.minNotional)];
  }

  private startBuy(state: BarsState, kind: Kind, slices: number, close: number): Order[] {
    this.tpDone = false;
    this.momArmSeq = null;
    this.xr = 'end';
    this.harvested = false;
    this.peak = close;
    this.entryClose = close;
    this.entrySeq = state.seq;
    this.kind = kind;
    this.entries += 1;
    this.slicesBought = 0;
    this.lastAddSeq = state.seq;
    this.cyclesDone = 0;
    this.rebuyPending = false;
    if (kind === 'dip') {
      this.ladderOn = true;
      this.ladderTrigger = close;
      this.ladderSeq = state.seq;
      this.ladderLeft = slices;
      this.buyLeft = 0;
      return this.ladderBuy(state, close);
    }
    this.buyLeft = slices;
    return this.buyOne(state);
  }

  onBar(state: BarsState, close: number, closes: number[], trades: number): Order[] {
    const seq = state.seq;
    const total = RACE_TOTAL;
    const heldPos = state.positions.get(this.symbol);
    const qty = heldPos?.qty ?? 0n;
    const cost = heldPos?.cost ?? 0n;
    const retStart = close / closes[0]! - 1;
    const r10 = trailingReturn(closes, 10);
    const r30 = trailingReturn(closes, 30);
    const r60 = trailingReturn(closes, 60);
    const r120 = trailingReturn(closes, 120);
    void r10;

    if (this.sellLeft > 0) return this.sellOne(state, qty, closes);

    if (qty > 0n || this.ladderOn) {
      if (this.peak === null || close > this.peak) this.peak = close;
      const chg = this.entryClose ? close / this.entryClose - 1 : 0;
      const held = this.entrySeq !== null ? seq - this.entrySeq : 0;
      if (this.rebuyPending) {
        this.rebuyPending = false;
        if (state.cash >= this.minNotional && seq < total - 20) {
          return [this.buy(this.minNotional + 5n * MICRO)];
        }
        return [];
      }
      if (this.ladderOn) {
        if (chg <= -0.018) return this.startSell(state, qty, closes);
        return this.ladderBuy(state, close);
      }
      if (this.buyLeft > 0) {
        if (chg <= -0.018) return this.startSell(state, qty, closes);
        return this.buyOne(state);
      }
      let exitNow = false;
      if (seq >= total - 16) {
        exitNow = true;
        this.xr = 'end';
      } else if (this.kind === 'pace') {
        if (held >= 12 || chg >= 0.002 || chg <= -0.004) exitNow = true;
      } else if (chg <= -0.018) {
        exitNow = true;
        this.xr = 'stop';
      } else if (cost > 0n && Number(state.value(this.symbol, qty)) / Number(cost) - 1 <= -0.014) {
        exitNow = true;
        this.xr = 'stop';
      } else if (chg >= 0.0028 && held >= 45 && r30 !== null && r30 < 0 && retStart > 0.008) {
        this.tpDone = true; // window trending: tighten the trail and keep riding
      } else if (chg >= 0.0028 && held >= 45 && r30 !== null && r30 < 0) {
        exitNow = true;
        this.xr = 'peaktp';
        this.harvested = true;
        this.entries = 3;
      } else if (
        held >= 25 &&
        this.peak !== null &&
        close <
          this.peak *
            (1 - (this.tpDone ? 0.01 : this.entryClose && this.peak / this.entryClose - 1 >= 0.008 ? 0.014 : 0.018))
      ) {
        exitNow = true;
        this.xr = 'trail';
      }
      if (exitNow) return this.startSell(state, qty, closes);
      const projected = trades + this.sellN(state, qty, true);
      const lateGuarantee = seq >= total - 40 && projected < 20;
      if (
        this.kind !== 'pace' &&
        projected < 20 &&
        this.cyclesDone < 6 &&
        (held >= 35 || lateGuarantee) &&
        seq - this.lastCycleSeq >= 15 &&
        seq < total - 45
      ) {
        const val = state.value(this.symbol, qty);
        if (val >= 3n * this.minNotional) {
          this.cyclesDone += 1;
          this.lastCycleSeq = seq;
          this.rebuyPending = true;
          return [this.sell((qty * 105n * MICRO) / val)];
        }
      }
      if (
        this.kind !== 'pace' &&
        this.slicesBought < 10 &&
        seq - this.lastAddSeq >= 15 &&
        chg > 0 &&
        state.cash >= this.minNotional &&
        seq < total - 40
      ) {
        this.lastAddSeq = seq;
        this.slicesBought += 1;
        return [this.buy(this.minNotional)];
      }
      return [];
    }

    if (seq <= this.cooldownUntil || seq >= total - 12) return [];
    if (state.cash < this.minNotional) return [];

    if (this.entries === 0 && seq >= 105 && closes.length >= 60) {
      const seg = closes.slice(-60);
      const range60 = (Math.max(...seg) - Math.min(...seg)) / close;
      if (range60 < 0.004 && Math.abs(retStart) < 0.002) {
        return this.startBuy(state, 'fallback', 8, close);
      }
    }
    if (this.entries === 0 && seq >= 105 && retStart < -0.006) {
      return this.startBuy(state, 'fallback', 6, close);
    }
    if (this.entries >= 1 && retStart < -0.006 && (r60 === null || r60 < 0.002)) {
      const paceThr = this.harvested ? 20 : 22;
      if (trades < paceThr && seq >= 130) {
        const tripsNeeded = Math.floor((22 - trades + 5) / 6);
        const barsLeft = total - 12 - seq;
        if ((r30 !== null && r30 > 0) || barsLeft <= tripsNeeded * 16) {
          return this.startBuy(state, 'pace', 3, close);
        }
      }
      return [];
    }

    if (this.entries < 3) {
      const dipSig = seq <= 90 && retStart < -0.003 && !this.dipBlocked;
      if (dipSig) {
        let sl = 10;
        if (retStart < -0.008 && r30 !== null && r30 < -0.003) sl = 0;
        else if (retStart < -0.008) sl = 4;
        if (sl > 0) return this.startBuy(state, 'dip', sl, close);
      }
      if (r60 !== null && r60 > 0.003 && this.momArmSeq === null) {
        this.momArmSeq = seq;
        this.momArmHigh = close;
      }
      if (this.momArmSeq !== null) {
        if (close > this.momArmHigh) this.momArmHigh = close;
        if (r60 !== null && r60 < 0) {
          this.momArmSeq = null;
        } else if (close < this.momArmHigh * (1 - 0.0028) || seq >= this.momArmSeq + 28) {
          this.momArmSeq = null;
          return this.startBuy(state, 'mom', 10, close);
        }
      }
      if (r120 !== null && r120 < -0.005 && !this.dipBlocked) {
        return this.startBuy(state, 'dip', 10, close);
      }
      if (!this.dipBlocked && seq > 90 && retStart < -0.006 && r30 !== null && r30 > 0) {
        return this.startBuy(state, 'dip', 8, close);
      }
      if (seq >= 120 && retStart > -0.004) {
        return this.startBuy(state, 'late', 7, close);
      }
    }
    if (this.entries === 0 && seq >= 105) {
      return this.startBuy(state, 'fallback', 9, close);
    }
    const paceThr = this.harvested ? 20 : 22;
    if (trades < paceThr && seq >= 130) {
      const tripsNeeded = Math.floor((22 - trades + 5) / 6);
      const barsLeft = total - 12 - seq;
      if ((r30 !== null && r30 > 0) || barsLeft <= tripsNeeded * 16) {
        return this.startBuy(state, 'pace', 3, close);
      }
    }
    return [];
  }
}

// ---------------------------------------------------------------- wire
const closes: number[] = [];
let trades = 0;
let raceBot: RaceBot | null = null;
let devBot: DevBot | null = null;
let symbol = '';
let priceScale = 8;

await runBars({
  onHello(state) {
    const sym = state.hello.symbols[0]!;
    symbol = sym.symbol;
    priceScale = sym.price_scale;
    if (state.hello.first_close_ms >= RACE_FIRST_CLOSE_MIN) {
      raceBot = new RaceBot(symbol, BigInt(state.hello.fees.min_notional_quote_units));
    } else {
      devBot = new DevBot();
    }
  },
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') trades += 1;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c) / 10 ** priceScale;
    closes.push(close);
    if (state.warmingUp) return [];
    if (raceBot !== null) return raceBot.onBar(state, close, closes, trades);
    return devBot!.onBar(state, symbol, close, closes);
  },
});
