// CoreAnchor — a BTC scalp bot for the make.fun 4-hour race on 1-minute cbBTC bars.
//
// Idea, from measuring the dev window first: 1-minute signals have no edge after the
// ~6 bps round-trip cost, so fast scalps only bleed. What pays is being long while the
// market drifts up, plus a small sleeve that paces out the 20 trades the race bar
// demands. So this bot holds one big core and one small sleeve:
//   * Core: $850 of CBBTC, bought once, early, when the 15-minute return is not in a
//     cliff (above -50 bps), then held to the end. No stop: stops sold the bottom on
//     both windows I tested and the re-buy came too late.
//   * Sleeve: $100 at a time, one slice. It re-buys at least 6 bars after each sale,
//     and sells when its book reaches the regime target: +20 / -25 bps, or 30 bars,
//     while the 15-minute return is up; +12 / -12 bps, or 12 bars, while it is down.
//     The exits flip fast when the market falls, so the sleeve never rides a drop.
//   * A partial sell worth under $100 at the latest close is rejected by the replay,
//     so a sleeve sale tops itself up with a sliver of the core to reach $100.10.
//     (When the sleeve is the whole position the top-up is not needed: emptying the
//     position skips the minimum.)
// Everything is a pure function of the bars: no clock, no randomness, no environment.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// USDC has 6 decimals; CBBTC is quoted at 5 decimals and counted at 8.
const QUOTE_UNITS_PER_USDC = 1_000_000n;
const CORE_USDC = 850n * QUOTE_UNITS_PER_USDC;
const SLEEVE_USDC = 100n * QUOTE_UNITS_PER_USDC;
const SELL_FLOOR_USDC = 100_100_000n; // $100.10, just above the $100 minimum
const MAX_SLIPPAGE_BPS = 300;
const CORE_GATE_BPS = -50; // do not buy the core into a 15-minute cliff
const SLEEVE_PACE_BARS = 6;
const UP_TAKE_BPS = 20;
const UP_STOP_BPS = -25;
const UP_MAX_BARS = 30;
const DOWN_TAKE_BPS = 12;
const DOWN_STOP_BPS = -12;
const DOWN_MAX_BARS = 12;

// The bot's own books: the harness reports the total position, but the split
// between core and sleeve is mine to keep, from the fills of my own orders.
let closes: bigint[] = [];
let coreQty = 0n;
let sleeveQty = 0n;
let sleeveCost = 0n; // quote units spent on the sleeve slice now held
let sleeveEntryBar = -1;
let lastSleeveSellBar = -1_000_000;
let orderNo = 0;
// Orders sent and not yet reported: client id -> what the fill means for my books.
const pending = new Map<string, { kind: 'core' | 'sleeve' | 'sleeveSell'; topUpQty: bigint }>();

// Log return over n bars, in basis points, from the closes I have seen.
function retBps(n: number): number | null {
  if (closes.length <= n) return null;
  const now = Number(closes[closes.length - 1]);
  const then = Number(closes[closes.length - 1 - n]);
  if (then <= 0) return null;
  return Math.log(now / then) * 10000;
}

// Book of the sleeve slice now held, in basis points against what I paid.
// Exact bigint math: value and cost in quote units, so no float rounding.
function sleeveBookBps(close: bigint): number {
  if (sleeveQty === 0n || sleeveCost === 0n) return 0;
  const value = (sleeveQty * close * 10n ** 6n) / 10n ** 13n;
  const diff = value - sleeveCost;
  return Number((diff * 10000n) / sleeveCost);
}

// How many raw units of the core to add to a sleeve sale so the sale is worth at
// least SELL_FLOOR_USDC at the latest close. Zero when the sleeve alone is enough.
function topUpQty(close: bigint): bigint {
  if (coreQty === 0n) return 0n;
  const sleeveValue = (sleeveQty * close * 10n ** 6n) / 10n ** 13n;
  if (sleeveValue >= SELL_FLOOR_USDC) return 0n;
  const missing = SELL_FLOOR_USDC - sleeveValue;
  // qty = missing quote units * 10^(qty scale + price scale) / (close * 10^quote scale)
  const qty = (missing * 10n ** 13n) / (close * 10n ** 6n) + 1n;
  return qty > coreQty ? coreQty : qty;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Fold in the fills of the orders I sent on the previous bar first, even when
  // this batch carries no fresh bar: a missing minute must not delay my books.
  for (const fill of batch.fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (p.kind === 'core') coreQty += qty;
    else if (p.kind === 'sleeve') {
      sleeveQty += qty;
      sleeveCost += BigInt(fill.notional_quote_units);
      sleeveEntryBar = closes.length;
    } else {
      sleeveQty = 0n;
      sleeveCost = 0n;
      coreQty -= p.topUpQty;
      if (coreQty < 0n) coreQty = 0n;
      lastSleeveSellBar = closes.length;
    }
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  closes.push(close);
  // Warm-up bars build history but never trade: orders on them are rejected.
  if (state.warmingUp) return [];
  const barNo = closes.length;
  const orders: OrderInput[] = [];
  const r15 = retBps(15);

  // Core: one buy, early, unless the last 15 minutes fell off a cliff.
  if (coreQty === 0n && r15 !== null && r15 > CORE_GATE_BPS && state.cash >= CORE_USDC) {
    const id = `core${++orderNo}`;
    pending.set(id, { kind: 'core', topUpQty: 0n });
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    return orders;
  }

  // Sleeve exit: regime by the 15-minute return; up rides further, down flips fast.
  if (sleeveQty > 0n && r15 !== null) {
    const up = r15 >= 0;
    const take = up ? UP_TAKE_BPS : DOWN_TAKE_BPS;
    const stop = up ? UP_STOP_BPS : DOWN_STOP_BPS;
    const maxBars = up ? UP_MAX_BARS : DOWN_MAX_BARS;
    const book = sleeveBookBps(close);
    if (book >= take || book <= stop || barNo - sleeveEntryBar >= maxBars) {
      const topUp = topUpQty(close);
      const id = `x${++orderNo}`;
      pending.set(id, { kind: 'sleeveSell', topUpQty: topUp });
      orders.push({ side: 'sell', symbol: SYMBOL, qty: sleeveQty + topUp, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      return orders;
    }
    return orders;
  }

  // Sleeve entry: paced, one $100 slice at a time.
  if (sleeveQty === 0n && barNo - lastSleeveSellBar >= SLEEVE_PACE_BARS && state.cash >= SLEEVE_USDC) {
    const id = `s${++orderNo}`;
    pending.set(id, { kind: 'sleeve', topUpQty: 0n });
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLEEVE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    return orders;
  }

  return orders;
}

await runBars({ onBatch });
