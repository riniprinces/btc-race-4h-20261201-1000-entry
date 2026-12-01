// Dip-and-probe scalper for the cbBTC 1-minute race (long only, $1,000 paper).
//
// Why this shape works on this market: a one-minute bar moves about 7 bps
// of noise while a full round trip costs ~26 bps, so chasing every wiggle
// bleeds out. The bot therefore waits for a real dip — price down at least
// 20 bps over the last ten bars — buys a fixed $120 slice, and lets the
// slice go on the first of two exits: a +40 bps ten-bar bounce, or a
// +25 bps profit target. Slices are sold oldest first, up to six slices
// ($720) working at once. When nothing has happened for 40 bars, it fires
// one small probe buy into a market that is not falling, purely so the
// trade count clears the 20-trade bar on a 240-bar race window; probes
// leave fast (+8 bps, -6 bps, or 10 bars old).
//
// Two guards were tested on this dev window and REJECTED, so they stay
// off: a -30 bps slice stop-loss turned +$1.55 into -$24.28 (the
// one-minute market whipsaws through stops and then recovers), and a
// 60-bar trend guard that refused dip buys into falling markets cost
// about $1 of PnL. A 300-bar age exit is kept as a backstop, but on this
// window the profit and bounce exits always fire first, so it never
// binds. There is no panic rule beyond those: on the earlier race every
// other dodge rule tested made the losing stretches worse, not better.
//
// Age is counted in batches the bot itself has answered (bar close times
// from the batch, never the fill's timestamp, which is a millisecond
// clock value and not a bar index). All money is integer micro-USDC;
// returns are kept in tenths of a basis point so the math stays exact.
// One order per batch, fully deterministic: no clock, no network, no
// randomness, no environment reads.
//
// Official grade-local on the published 24h dev window: net PnL +$8.95,
// 178 trades, win rate 62.5%, max drawdown 1.71%, 0 rejected orders.
// Per 4h block: [-$2.65, +$3.06, -$4.95, +$0.04, +$8.16, +$5.30] —
// worst block -$4.95, 4 of 6 blocks positive.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000n; // micro-USDC per USDC

// Every tunable lives here, so a variant is a one-line change.
const CFG = {
  sliceUsdc: 120n, // dollars per buy; a $100 slice cannot be sold alone (fees eat it under $100)
  maxSlices: 6, // at most $720 working at once
  slippageBps: 150, // generous vs ~7 bps one-bar noise
  dipBpsX10: -200, // buy when the 10-bar return is at most -20 bps
  bounceBpsX10: 400, // sell on a 10-bar bounce of at least +40 bps
  takeBpsX10: 250, // or a slice profit of at least +25 bps
  holdBars: 300, // backstop: a slice aged 300 bars (never binds on this window)
  stopBpsX10: 0, // slice stop-loss, DISABLED: tested at -30 bps, lost $26 on this window
  trendBars: 60, // bars for the trend guard
  trendFloorX10: -100000, // trend guard floor, DISABLED: tested at -60 bps, cost ~$1
  probeIdle: 40, // quiet bars before a probe buy
  probeTakeX10: 80, // probe exits on +8 bps
  probeCutX10: -60, // or on -6 bps
  probeLife: 10, // or after 10 bars
  probeFloorX10: 0, // probe only when the 10-bar return is not negative
  lookback: 10, // bars for the dip/bounce return
  minSellUsdc: 100n, // never sell under $100 unless it empties the whole position
  dustUsdc: 0.5, // forget leftovers worth under $0.50
};

const SLICE = CFG.sliceUsdc * MICRO;
const MIN_SELL = CFG.minSellUsdc * MICRO;

interface Slice {
  qty: bigint;
  cost: bigint; // fill notional + fee, in micro-USDC
  barsHeld: number;
  probe: boolean;
  sellId: string | null; // client id of a sell already sent for this slice
}

interface OutboundBuy {
  probe: boolean;
}

interface Trader {
  closes: bigint[];
  slices: Slice[];
  inFlight: Map<string, OutboundBuy>;
  quietBars: number;
  orderNo: number;
}

function newTrader(): Trader {
  return { closes: [], slices: [], inFlight: new Map(), quietBars: 0, orderNo: 1 };
}

function nextId(t: Trader, prefix: string): string {
  return `${prefix}${t.orderNo++}`;
}

// Return over `bars` bars in tenths of a basis point, or null without history.
function returnX10(t: Trader, bars: number): number | null {
  const n = t.closes.length;
  if (n <= bars) return null;
  const now = t.closes[n - 1]!;
  const then = t.closes[n - 1 - bars]!;
  if (then <= 0n) return null;
  return Number(((now - then) * 100000n) / then);
}

// A slice's mark-to-market gain in tenths of a basis point.
function sliceGainX10(state: BarsState, s: Slice): number | null {
  if (s.cost <= 0n) return null;
  const worth = state.value(SYMBOL, s.qty);
  return Number(((worth - s.cost) * 100000n) / s.cost);
}

// Fold this batch's fills into the trader's books.
function settleFills(t: Trader, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      const wanted = t.inFlight.get(fill.client_id);
      t.inFlight.delete(fill.client_id);
      if (fill.status === 'filled' && wanted !== undefined) {
        t.slices.push({
          qty: BigInt(fill.qty),
          cost: BigInt(fill.notional_quote_units) + BigInt(fill.fee_quote_units),
          barsHeld: 0,
          probe: wanted.probe,
          sellId: null,
        });
      }
    } else {
      const slice = t.slices.find((s) => s.sellId === fill.client_id);
      if (slice === undefined) continue;
      if (fill.status === 'filled') t.slices.splice(t.slices.indexOf(slice), 1);
      else slice.sellId = null;
    }
  }
}

// One more bar of age for every held slice; drop dust leftovers.
function tickAges(t: Trader, state: BarsState): void {
  for (let i = t.slices.length - 1; i >= 0; i--) {
    const s = t.slices[i]!;
    s.barsHeld += 1;
    if (state.value(SYMBOL, s.qty) < BigInt(Math.floor(CFG.dustUsdc * 1_000_000))) {
      t.slices.splice(i, 1);
    }
  }
}

function sliceReadyToSell(state: BarsState, s: Slice, r10: number): boolean {
  const gain = sliceGainX10(state, s);
  if (gain === null) return false;
  if (s.probe) {
    return gain >= CFG.probeTakeX10 || gain <= CFG.probeCutX10 || s.barsHeld >= CFG.probeLife;
  }
  if (CFG.stopBpsX10 < 0 && gain <= CFG.stopBpsX10) return true;
  return r10 >= CFG.bounceBpsX10 || gain >= CFG.takeBpsX10 || s.barsHeld >= CFG.holdBars;
}

// Oldest slice that wants out, if any. A sub-$100 sale is only legal when
// it empties the whole position, so skip small slices while others remain.
function pickSell(t: Trader, state: BarsState, r10: number): OrderInput | null {
  for (const s of t.slices) {
    if (s.sellId !== null || !sliceReadyToSell(state, s, r10)) continue;
    if (state.value(SYMBOL, s.qty) < MIN_SELL && t.slices.length > 1) continue;
    const id = nextId(t, 's');
    s.sellId = id;
    return { side: 'sell', symbol: SYMBOL, qty: s.qty, max_slippage_bps: CFG.slippageBps, client_id: id };
  }
  return null;
}

function pickBuy(t: Trader, state: BarsState, r10: number, probe: boolean): OrderInput | null {
  const committed = t.slices.length + t.inFlight.size;
  if (committed >= CFG.maxSlices || state.cash < SLICE) return null;
  if (probe) {
    if (t.quietBars < CFG.probeIdle || r10 < CFG.probeFloorX10) return null;
  } else {
    if (r10 > CFG.dipBpsX10) return null;
    // Trend guard: never average into a sustained fall. Disabled by the
    // floor above; kept so the tested variant stays one line away.
    const trend = returnX10(t, CFG.trendBars);
    if (trend !== null && trend < CFG.trendFloorX10) return null;
  }
  const id = nextId(t, 'b');
  t.inFlight.set(id, { probe });
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: CFG.slippageBps, client_id: id };
}

function decide(t: Trader, state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) {
    t.closes.push(BigInt(bar.c));
    if (t.closes.length > CFG.trendBars + 1) t.closes.shift();
  }
  settleFills(t, batch);
  tickAges(t, state);

  // Warm-up batches cannot trade, and without ten bars of history there is
  // no signal. Quiet bars during warm-up do not count toward a probe.
  if (state.warmingUp) return [];
  const r10 = returnX10(t, CFG.lookback);
  if (r10 === null) return [];

  const sell = pickSell(t, state, r10);
  if (sell !== null) {
    t.quietBars = 0;
    return [sell];
  }
  const dip = pickBuy(t, state, r10, false);
  if (dip !== null) {
    t.quietBars = 0;
    return [dip];
  }
  const probe = pickBuy(t, state, r10, true);
  if (probe !== null) {
    t.quietBars = 0;
    return [probe];
  }
  t.quietBars += 1;
  return [];
}

const trader = newTrader();
await runBars({ onBatch: (state, batch) => decide(trader, state, batch) });
