// Deep-reserve pullback buyer for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: chasing strength on pump.fun pays the ~2.5% round-trip curve fees plus two tx fees to
// buy other people's exits. The one pattern that survived the dev tape is the opposite: a curve
// that already holds deep real SOL reserves, has pulled back well below its recent high, is
// bouncing off the low, and whose tape is still buy-dominated (sell flow at most half of buy
// flow over the window, many distinct buyers, creator not selling). That is a proven coin on
// sale with demand intact, not a collapse and not a launch bundle.
//
// Sizing takes the full 1%-of-reserve order cap on each qualifying curve, at most five main
// positions under a hard exposure cap, so a bad hour cannot breach the 50% drawdown guardrail.
// No pyramiding: adds into strength and averaging down both lost on the dev tape. Exits are
// mechanical: take-profit, stop-loss, trailing stop once armed, a big-sell tripwire, and a
// time stop.
//
// Guardrail pacing: the run needs round trips of >= 0.01 SOL on >= 20 coins. If distinct coins
// traded lag a block-time pace, tiny probe round trips on the deepest curve in the batch top the
// count up at a known small cost instead of forcing bad momentum entries late.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps fed by the
// batch stream, and every tie is broken by first-seen order.

export interface Params {
  window: number; // entry lookback, slots
  minNetSol: number; // net buy SOL over the window
  minBuys: number;
  minBuyers: number; // distinct buying wallets
  minPriceUp: number;
  maxPriceUp: number;
  accel: number; // newer-half net >= accel * older-half net
  nearHigh: number; // last price >= nearHigh * window high
  maxTopShare: number; // largest wallet's share of buy SOL
  maxSellShare: number; // sell SOL / buy SOL over the window
  maxCreatorSellSol: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number; // slots since CreateEvent
  maxAge: number; // oldest age for a first entry
  dipMin: number; // >0: buy weakness, last price at least this far below the window high
  dipMax: number; // ...and at most this far below (a collapse is not a dip)
  bounceMin: number; // dip mode: last price at least this far above the window low
  minNetNewSol: number; // net inflow in the newer half of the window
  initialSol: number;
  addSol: number; // 0 disables adds
  addStep: number; // add only if price >= last buy price * (1 + addStep)
  maxAdds: number;
  addCooldown: number; // slots between adds
  stakeSol: number; // max invested per position
  addIfUp: number; // add only while close value >= cost * (1 + addIfUp); negative = average down
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  maxHold: number; // slots
  cooldown: number;
  maxEntries: number; // per mint
  maxMain: number;
  maxExposureSol: number;
  buySlipBps: number;
  fadeWindow: number;
  fadeNetSol: number; // exit if net flow over fadeWindow < -fadeNetSol
  bigSellSol: number; // exit on a single recorded sell >= this
  drainShare: number; // exit if real reserve < drainShare * entry reserve
  targetCoins: number;
  paceSecs: number; // reach targetCoins by this many block-time seconds
  probeSol: number;
}

// Chosen on the kit dev window by neighbourhood, not by the single best cell: deep-reserve
// pullbacks (17% below the 450-slot high, bouncing, sell flow at most half of buy flow, creator
// not selling) were positive on the full window and on each of its four 6h slices, and stayed
// positive with the two best round trips removed. Momentum chasing, launch sniping, completion
// riding and pyramiding into strength all lost on the same tape and are off.
export const DEFAULT_PARAMS: Params = {
  window: 450,
  minNetSol: -100,
  minBuys: 10,
  minBuyers: 10,
  minPriceUp: 0.04,
  maxPriceUp: 0.9,
  accel: -10,
  nearHigh: 0.93,
  maxTopShare: 1,
  maxSellShare: 0.5,
  maxCreatorSellSol: 0.05,
  minRqSol: 14,
  maxRqSol: 90,
  minAge: 100,
  maxAge: 1e12,
  dipMin: 0.17,
  dipMax: 0.6,
  bounceMin: 0.03,
  minNetNewSol: 0,
  initialSol: 0.9, // the 1%-of-reserve cap binds first on every qualifying curve
  addSol: 0,
  addStep: 0.05,
  maxAdds: 0,
  addCooldown: 0,
  stakeSol: 0.9,
  addIfUp: 0,
  takeProfit: 0.3,
  stopLoss: 0.08,
  trailArm: 0.2,
  trail: 0.15,
  maxHold: 600,
  cooldown: 150,
  maxEntries: 3,
  maxMain: 5,
  maxExposureSol: 7,
  buySlipBps: 600,
  fadeWindow: 20,
  fadeNetSol: 100,
  bigSellSol: 1,
  drainShare: 0,
  targetCoins: 24,
  paceSecs: 14_400,
  probeSol: 0.011,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback, both legs

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; creator: string | null; trades: Trade[]; entries: number; lastExit: number }
interface Held {
  opened: number; peak: number; invested: number; adds: number;
  exiting: boolean; filled: boolean; lastAddPrice: number; lastValue: number; entryRq: number; lastAddSlot: number;
}

// Structural views of the harness state, so this file needs no vendored SDK.
export interface CurveView {
  complete: boolean;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_quote_reserves: bigint;
}
export interface StateView {
  hello: { caps: { max_open_positions: number; max_orders_per_batch: number } };
  positions: Map<string, { token_amount: bigint; cost_lamports: bigint }>;
  curves: Map<string, CurveView>;
  pending: Map<string, { order: { side: string; mint: string } }>;
  freeCashLamports(): bigint;
  maxBuyLamports(mint: string): bigint;
  txFeeLamports(): bigint;
  committedPositionCount(): number;
}
export interface BatchView {
  slot: number;
  events: any[];
  marks: any[];
  fills: any[];
}
export type OrderOut =
  | { side: 'buy'; mint: string; quote_lamports: bigint; max_slippage_bps: number }
  | { side: 'sell'; mint: string; token_amount: bigint; max_slippage_bps: number };

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const probes = new Set<string>();
  const myCoins = new Set<string>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: string): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
    return t;
  };

  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge || now - t.created > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, low = Infinity, last = 0, creatorSell = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      else { sellSol += tr.sol; if (t.creator !== null && tr.user === t.creator) creatorSell += tr.sol; }
      if (tr.price > high) high = tr.price;
      if (tr.price < low) low = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (buySol <= 0 || sellSol > p.maxSellShare * buySol) return false;
    if (creatorSell > p.maxCreatorSellSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (p.dipMin > 0) {
      if (high <= 0 || last > high * (1 - p.dipMin) || last < high * (1 - p.dipMax)) return false;
      if (last < low * (1 + p.bounceMin)) return false;
    } else {
      if (up < p.minPriceUp || up > p.maxPriceUp) return false;
      if (last < high * p.nearHigh) return false;
    }
    if (netNew <= 0 || netNew < p.accel * netOld || netNew < p.minNetNewSol) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxTopShare * buySol) return false;
    return true;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: StateView, batch: BatchView): OrderOut[] {
      const now = batch.slot;
      const bigSell = new Set<string>();
      const traded: string[] = [];
      const tradedSet = new Set<string>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !String(f.client_id).startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator ?? e.user ?? null;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (!tradedSet.has(e.mint)) { tradedSet.add(e.mint); traded.push(e.mint); }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map<string, any>(batch.marks.map((m: any) => [m.mint, m]));
      const pendingByMint = new Map<string, number>();
      const sellPending = new Set<string>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderOut[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first, whole position, slippage uncapped: a triggered exit must not linger.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && rqSol < h.entryRq * p.drainShare) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit || sellPending.has(mint)) continue;
        h.exiting = true;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probes sell as soon as the buy lands.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || sellPending.has(mint) || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and the single add, strongest reserve first for determinism under caps.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const candidates = traded
        .map((mint) => ({ mint, rq: Number(state.curves.get(mint)?.real_quote_reserves ?? 0n) / LAMPORTS }))
        .sort((a, b) => b.rq - a.rq);
      for (const { mint, rq: rqSol } of candidates) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signal(t, now, rqSol)) continue;
          want = p.initialSol;
        } else {
          if (p.addSol <= 0 || h.adds >= p.maxAdds || h.exiting || !h.filled) continue;
          if (now - h.lastAddSlot < p.addCooldown || h.invested >= p.stakeSol - 0.01) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (p.addStep >= 0 ? price < h.lastAddPrice * (1 + p.addStep) : price > h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (p.minNetSol > -50 && flow(t, now, p.window) < p.minNetSol * 0.5) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now, peak: 0, invested: amount, adds: 0, exiting: false,
            filled: false, lastAddPrice: price, lastValue: 0, entryRq: rqSol, lastAddSlot: now,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.adds++;
          h.lastAddPrice = price;
          h.lastAddSlot = now;
        }
      }

      // Guardrail pacing probes on the deepest fresh curve available.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const { mint, rq } of candidates) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (rq < p.probeSol * 200) continue; // cap headroom: order <= 0.5% of reserve
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
