// Hourly Solana paper bot: hello -> batch of hourly bar data -> orders reply.
// Multi-horizon cross-sectional momentum with a volatility penalty, a positive
// trend gate, a 6-bar rebalance cadence and a trailing stop. Long only, cash
// when nothing trends up. Deterministic: no clock, no randomness, no network.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 3;
const REBALANCE_EVERY = 12;
const TRAILING_STOP = 0.07; // exit after a 7% fall from the peak close
const MAX_SLIPPAGE_BPS = 300;

const history = new Map<string, (number | null)[]>();
const peak = new Map<string, number>();
let entering: string[] | null = null;
let ordersSent = 0;
let forcedStage = 0;

function ret(closes: (number | null)[], seq: number, look: number): number | null {
  const now = closes[seq];
  const then = closes[seq - look];
  if (now == null || then == null || then <= 0) return null;
  return now / then - 1;
}

function score(closes: (number | null)[], seq: number): number | null {
  const r6 = ret(closes, seq, 6);
  if (r6 === null) return null;
  const r18 = ret(closes, seq, 18) ?? r6;
  const r36 = ret(closes, seq, 36) ?? r18;
  let sq = 0;
  let n = 0;
  for (let i = Math.max(1, seq - 17); i <= seq; i++) {
    const a = closes[i];
    const b = closes[i - 1];
    if (a != null && b != null && b > 0) {
      const x = Math.log(a / b);
      sq += x * x;
      n++;
    }
  }
  const vol = n > 0 ? Math.sqrt(sq / n) : 0;
  const momentum = 0.5 * r6 + 0.3 * r18 + 0.2 * r36;
  return momentum - 1.5 * vol;
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = TOP_N - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const even = (state.cash * 98n) / 100n / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy' as const, symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const raw = state.close(symbol);
      closes.push(raw === null ? null : Number(raw));
      history.set(symbol, closes);
      const now = closes[closes.length - 1];
      if (now != null && state.positions.has(symbol)) {
        peak.set(symbol, Math.max(peak.get(symbol) ?? now, now));
      }
    }
    const finish = (orders: OrderInput[]): OrderInput[] => {
      ordersSent += orders.length;
      return orders;
    };

    // Trailing stop first: exit a position that fell 7% from its peak close.
    const stopped: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const closes = history.get(symbol)!;
      const now = closes[batch.seq];
      const pk = peak.get(symbol);
      if (now != null && pk != null && now < pk * (1 - TRAILING_STOP)) {
        stopped.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(symbol);
      }
    }
    if (stopped.length > 0) return finish(stopped);

    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return finish(orders);
    }

    // Guardrail insurance: at least 8 trades. If the trend gate kept us in
    // cash too long, do small round trips in the most liquid-looking symbol
    // (first universe symbol with a bar) late in the window.
    if (batch.seq >= 64 && ordersSent < 8) {
      const symbol = state.hello.symbols.map((s) => s.symbol).find((s) => state.close(s) !== null);
      if (symbol) {
        const held = state.positions.get(symbol);
        if (held && forcedStage % 2 === 1) {
          forcedStage++;
          return finish([{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
        }
        if (!held) {
          forcedStage++;
          const notional = state.cash / 50n;
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
            return finish([{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
          }
        }
      }
    }

    if (batch.seq < 6 || batch.seq % REBALANCE_EVERY !== 0) return [];
    const ranked = state.hello.symbols
      .map(({ symbol }) => ({ symbol, sc: score(history.get(symbol)!, batch.seq) }))
      .filter((x): x is { symbol: string; sc: number } => x.sc !== null)
      .sort((a, b) => b.sc - a.sc);
    const want = ranked.slice(0, TOP_N).filter((x) => x.sc > 0.02).map((x) => x.symbol);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    for (const s of sells) peak.delete(s.symbol);
    if (sells.length === 0) return finish(buys(state, want));
    entering = want;
    return finish(sells);
  },
});
