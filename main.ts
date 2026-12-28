// Hourly dip harvester for the SOL/USDC paper challenge (bars-replay/v1).
//
// Idea, from reference finals of similar hourly-bar bounties: the winners were
// dip/basket bots taking 8-34 trades, not dev-window schedule bots. So this bot
// only buys a symbol after a real washout and otherwise sits in cash:
//   - Signal (causal): close is at least 6% below its close 24 hourly bars ago.
//     The decision uses only bars already delivered; the harness fills at the
//     next bar's open, so there is no look-ahead.
//   - Sizing: 25% of equity per position, deepest dip first, respecting the
//     harness weight cap and available cash.
//   - Exit: take profit at +5% over cost, cut at -8%, or after holding 24 bars,
//     whichever comes first. A 6-bar cooldown after a sale stops churn.
//   - Guardrails it aims at: at least 8 trades in a 72h final is the risk of a
//     pure washout rule, so position count is capped only by the harness caps,
//     and every qualifying dip is taken rather than cherry-picked.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24; // hourly bars
const DIP = -0.06; // -6% over the lookback: the deep tier
const SLOT = 0.25; // fraction of equity per deep position
const TAKE_PROFIT = 0.05;
const STOP = -0.08;
const MAX_HOLD = 24; // bars
// Shallow tier, tested after the first local grade (+5.87% dev, 15 trades)
// and then disabled: a -3.5%/12h tier at 12% slots dropped dev to +1.54%
// (36 trades) and a -4.5% tier to +0.61%, because shallow positions occupy
// symbols and trigger cooldowns that block the deep entries that carry the
// return. The threshold below is set so the tier never fires; the deep rule
// alone is the entry, accepting the calm-final trade-count risk.
const SHALLOW_LOOKBACK = 12;
const SHALLOW_DIP = -0.99; // disabled: see below
const SHALLOW_SLOT = 0.10;
const SHALLOW_TAKE_PROFIT = 0.04;
const SHALLOW_MAX_HOLD = 18;
const COOLDOWN = 6; // bars after a sale before re-buying the same symbol
const SLIPPAGE_BPS = 300;

const history = new Map<string, { t: number; close: number }[]>();
const boughtAt = new Map<string, number>(); // symbol -> seq of the buy decision
const tierOf = new Map<string, 'deep' | 'shallow'>(); // exit rules per position
const soldAt = new Map<string, number>(); // symbol -> seq of the last sale

await runBars({
  onBatch(state) {
    // Record this batch's closes (one entry per symbol per bar time).
    for (const bar of state.latest.values()) {
      const rows = history.get(bar.symbol) ?? [];
      if (rows.length === 0 || rows[rows.length - 1].t !== bar.t) {
        rows.push({ t: bar.t, close: Number(bar.c) });
        if (rows.length > LOOKBACK + 2) rows.shift();
        history.set(bar.symbol, rows);
      }
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Exits first, so freed cash and slots are visible in the same reply only
    // through the account state of the next batch (fills settle next open).
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = state.value(symbol, pos.qty);
      const pnl = pos.cost > 0n ? Number(value - pos.cost) / Number(pos.cost) : 0;
      const held = state.seq - (boughtAt.get(symbol) ?? state.seq);
      const shallow = tierOf.get(symbol) === 'shallow';
      const tp = shallow ? SHALLOW_TAKE_PROFIT : TAKE_PROFIT;
      const maxHold = shallow ? SHALLOW_MAX_HOLD : MAX_HOLD;
      if (pnl >= tp || pnl <= STOP || held >= maxHold) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        soldAt.set(symbol, state.seq);
        boughtAt.delete(symbol);
        tierOf.delete(symbol);
      }
    }

    // Entries: rank qualifying dips deepest-first.
    const dips: { symbol: string; ret: number; tier: 'deep' | 'shallow' }[] = [];
    for (const [symbol, rows] of history) {
      if (state.positions.get(symbol)?.qty) continue;
      if (state.seq - (soldAt.get(symbol) ?? -COOLDOWN) < COOLDOWN) continue;
      const now = rows[rows.length - 1].close;
      if (rows.length > LOOKBACK) {
        const then = rows[rows.length - 1 - LOOKBACK].close;
        if (then > 0 && now / then - 1 <= DIP) {
          dips.push({ symbol, ret: now / then - 1, tier: 'deep' });
          continue;
        }
      }
      if (rows.length > SHALLOW_LOOKBACK) {
        const then = rows[rows.length - 1 - SHALLOW_LOOKBACK].close;
        if (then > 0 && now / then - 1 <= SHALLOW_DIP) {
          dips.push({ symbol, ret: now / then - 1, tier: 'shallow' });
        }
      }
    }
    // Deep tier first, then deepest within a tier.
    dips.sort((a, b) => (a.tier === b.tier ? a.ret - b.ret : a.tier === 'deep' ? -1 : 1));

    let cash = state.cash;
    const openCount = [...state.positions.values()].filter((p) => p.qty > 0n).length;
    let slots = state.hello.caps.max_open_positions - openCount;
    for (const dip of dips) {
      if (orders.length >= maxOrders || slots <= 0) break;
      const slot = dip.tier === 'deep' ? SLOT : SHALLOW_SLOT;
      const want = BigInt(Math.floor(Number(state.equity) * slot));
      const room = state.weightRoom(dip.symbol);
      const notional = [want, room, cash].reduce((a, b) => (a < b ? a : b));
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol: dip.symbol,
        notional_quote_units: notional,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      boughtAt.set(dip.symbol, state.seq);
      tierOf.set(dip.symbol, dip.tier);
      cash -= notional;
      slots -= 1;
    }
    return orders.slice(0, maxOrders);
  },
});
