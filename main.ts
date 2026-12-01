// Deterministic multi-horizon adaptive trend bot for cbBTC/USDC on agent-fun/bars-replay/v1.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

interface EmaPairState {
  fast: number | null;
  slow: number | null;
  alphaFast: number;
  alphaSlow: number;
}

const EMA_PAIRS: readonly [number, number][] = [
  [30, 120],
  [60, 240],
  [90, 360],
];
const ENTER_VOTES = 2;
const EXIT_VOTES = 2;
const BASE_ENTER_BPS = 5.0;
const VOL_K_ENTER = 1.0;
const BASE_EXIT_BPS = 8.0;
const WARMUP_MIN_BARS = 45;
const MIN_HOLD_BARS = 30;
const COOLDOWN_BARS = 10;
const VOL_WINDOW = 60;
const TRANCHES = 6;
const TRAIL_ARM_BPS = 240.0;
const TRAIL_DROP_BPS = 120.0;
const EMERGENCY_STOP_BPS = 350.0;
const EMERGENCY_COOLDOWN_BARS = 15;
const EMERGENCY_SLIPPAGE_BPS = 500;
const MAX_SLIPPAGE_BPS = 250;
const PROBE_ELAPSED_MS = 23 * 3600 * 1000;
const STOP_NEW_ENTRY_MS = 23 * 3600 * 1000 + 50 * 60 * 1000;

class TrendBot {
  readonly symbol: string;
  readonly pairs: EmaPairState[];
  readonly closes: number[] = [];
  buyRem = 0;
  sellRem = 0;
  entryPrice = 0;
  peakPrice = 0;
  entrySeq = -1;
  cooldownUntil = -1;
  waitReset = false;
  hasFilledTrade = false;
  probeSeq = -1;
  scoredStartMs: number | null = null;

  constructor(symbol: string) {
    this.symbol = symbol;
    this.pairs = EMA_PAIRS.map(([fastSpan, slowSpan]) => ({
      fast: null,
      slow: null,
      alphaFast: 2.0 / (fastSpan + 1.0),
      alphaSlow: 2.0 / (slowSpan + 1.0),
    }));
  }

  private rollingVolBps(): number {
    const n = this.closes.length;
    if (n < 20) return 7.0;
    const start = Math.max(0, n - VOL_WINDOW);
    const rets: number[] = [];
    for (let i = start + 1; i < n; i++) {
      rets.push((this.closes[i]! / this.closes[i - 1]! - 1.0) * 10000.0);
    }
    const mean = rets.reduce((acc, r) => acc + r, 0.0) / rets.length;
    let sq = 0.0;
    for (const r of rets) {
      const d = r - mean;
      sq += d * d;
    }
    return Math.sqrt(sq / rets.length);
  }

  private updateIndicators(closePrice: number): { bullVotes: number; bearVotes: number } {
    this.closes.push(closePrice);
    if (this.closes.length > VOL_WINDOW + 10) {
      this.closes.splice(0, this.closes.length - (VOL_WINDOW + 10));
    }
    const sigmaBps = this.rollingVolBps();
    const enterBand = BASE_ENTER_BPS + VOL_K_ENTER * sigmaBps;
    const exitBand = BASE_EXIT_BPS;

    let bullVotes = 0;
    let bearVotes = 0;
    for (const pair of this.pairs) {
      pair.fast = pair.fast === null ? closePrice : pair.fast + pair.alphaFast * (closePrice - pair.fast);
      pair.slow = pair.slow === null ? closePrice : pair.slow + pair.alphaSlow * (closePrice - pair.slow);
      const diffBps = (pair.fast / pair.slow - 1.0) * 10000.0;
      if (diffBps >= enterBand) bullVotes++;
      if (diffBps <= -exitBand) bearVotes++;
    }
    if (this.waitReset && bullVotes < ENTER_VOTES) {
      this.waitReset = false;
    }
    return { bullVotes, bearVotes };
  }

  private buyOrder(notional: bigint): BuyInput {
    return {
      side: 'buy',
      symbol: this.symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  private sellOrder(qty: bigint, maxSlippageBps = MAX_SLIPPAGE_BPS): SellInput {
    return {
      side: 'sell',
      symbol: this.symbol,
      qty,
      max_slippage_bps: maxSlippageBps,
    };
  }

  private buySlice(availableCash: bigint, room: bigint, tranchesLeft: number, minNotional: bigint): bigint {
    const cap = availableCash < room ? availableCash : room;
    if (tranchesLeft <= 1) return cap;
    const sliced = availableCash / BigInt(tranchesLeft);
    const amount = sliced < cap ? sliced : cap;
    return amount >= minNotional ? amount : 0n;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status === 'filled') this.hasFilledTrade = true;
    }

    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === this.symbol) {
        bar = b;
        break;
      }
    }
    if (bar === undefined) return [];

    const closePrice = Number(bar.c);
    const barTime = bar.t;
    const { bullVotes, bearVotes } = this.updateIndicators(closePrice);

    if (state.warmingUp) return [];
    if (this.scoredStartMs === null) this.scoredStartMs = barTime;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(this.symbol);

    // Close minimal guardrail probe on the immediately following bar.
    if (this.probeSeq >= 0) {
      this.probeSeq = -1;
      if (held !== undefined) return [this.sellOrder(held.qty)];
    }

    // Emergency circuit breaker: exit immediately on severe post-entry crash even during staging or min hold.
    if (held !== undefined && held.cost > 0n) {
      const markValue = state.value(this.symbol, held.qty);
      const costPnlBps = ((Number(markValue) - Number(held.cost)) * 10000.0) / Number(held.cost);
      if (costPnlBps <= -EMERGENCY_STOP_BPS) {
        this.buyRem = 0;
        this.sellRem = 0;
        this.cooldownUntil = state.seq + EMERGENCY_COOLDOWN_BARS;
        this.waitReset = true;
        return [this.sellOrder(held.qty, EMERGENCY_SLIPPAGE_BPS)];
      }
    }

    // Complete staged entry across consecutive bars to cut constant-product impact.
    if (this.buyRem > 0 && held !== undefined) {
      const k = this.buyRem;
      this.buyRem--;
      const room = state.weightRoom(this.symbol);
      const amt = this.buySlice(state.cash, room, k, minNotional);
      if (amt >= minNotional) return [this.buyOrder(amt)];
      const fallback = state.cash < room ? state.cash : room;
      if (fallback >= minNotional) {
        this.buyRem = 0;
        return [this.buyOrder(fallback)];
      }
    } else if (this.buyRem > 0 && held === undefined) {
      this.buyRem = 0;
    }

    // Complete staged exit across consecutive bars.
    if (this.sellRem > 0 && held !== undefined) {
      const k = BigInt(this.sellRem);
      this.sellRem--;
      if (k === 1n) {
        this.sellRem = 0;
        return [this.sellOrder(held.qty)];
      }
      const q = held.qty / k;
      const remQ = held.qty - q;
      if (q > 0n && state.value(this.symbol, q) >= minNotional && state.value(this.symbol, remQ) >= minNotional) {
        return [this.sellOrder(q)];
      }
      this.sellRem = 0;
      return [this.sellOrder(held.qty)];
    } else if (this.sellRem > 0 && held === undefined) {
      this.sellRem = 0;
    }

    if (held !== undefined) {
      if (closePrice > this.peakPrice) this.peakPrice = closePrice;
      const peakGainBps = ((this.peakPrice - this.entryPrice) * 10000.0) / this.entryPrice;
      const dropFromPeakBps = ((this.peakPrice - closePrice) * 10000.0) / this.peakPrice;

      const midFast = this.pairs[1]!.fast;
      const trendExit =
        state.seq - this.entrySeq >= MIN_HOLD_BARS &&
        bearVotes >= EXIT_VOTES &&
        midFast !== null &&
        closePrice < midFast;
      const trailExit = peakGainBps >= TRAIL_ARM_BPS && dropFromPeakBps >= TRAIL_DROP_BPS;

      if (trendExit || trailExit) {
        this.cooldownUntil = state.seq + COOLDOWN_BARS;
        const tranchesBig = BigInt(TRANCHES);
        const q1 = held.qty / tranchesBig;
        const remQ = held.qty - q1;
        if (
          TRANCHES > 1 &&
          q1 > 0n &&
          state.value(this.symbol, q1) >= minNotional &&
          state.value(this.symbol, remQ) >= minNotional
        ) {
          this.sellRem = TRANCHES - 1;
          return [this.sellOrder(q1)];
        }
        return [this.sellOrder(held.qty)];
      }
      return [];
    }

    // Ensure the >= 1 trade guardrail is met if a persistent bear market never triggers entry.
    const elapsedMs = barTime - this.scoredStartMs;
    const probeNotional = minNotional * 2n > 2_000_000n ? minNotional * 2n : 2_000_000n;
    if (!this.hasFilledTrade && elapsedMs >= PROBE_ELAPSED_MS && elapsedMs < STOP_NEW_ENTRY_MS && state.cash >= probeNotional) {
      this.probeSeq = state.seq;
      return [this.buyOrder(probeNotional)];
    }

    if (state.seq < WARMUP_MIN_BARS || state.seq < this.cooldownUntil || this.waitReset || elapsedMs >= STOP_NEW_ENTRY_MS) {
      return [];
    }
    if (state.cash < minNotional) return [];

    const fast30 = this.pairs[0]!.fast;
    if (bullVotes >= ENTER_VOTES && fast30 !== null && closePrice > fast30) {
      const room = state.weightRoom(this.symbol);
      const cap = state.cash < room ? state.cash : room;
      if (cap < minNotional) return [];
      this.entryPrice = closePrice;
      this.peakPrice = closePrice;
      this.entrySeq = state.seq;
      const firstAmt = this.buySlice(state.cash, room, TRANCHES, minNotional);
      if (TRANCHES > 1 && firstAmt >= minNotional) {
        this.buyRem = TRANCHES - 1;
        return [this.buyOrder(firstAmt)];
      }
      return [this.buyOrder(cap)];
    }

    return [];
  }
}

let bot: TrendBot | null = null;

await runBars({
  onHello(state) {
    bot = new TrendBot(state.hello.symbols[0]!.symbol);
  },
  onBatch(state, batch) {
    return bot!.onBatch(state, batch);
  },
});
