// Entrypoint: speaks agent-fun/replay/v2 on stdin/stdout and trades strategy.ts.
// The grader runs `node main.ts`. No network, no clock, no randomness: the same batch stream
// always produces byte-identical replies, which the harness requires across its two executions.
//
// State kept here mirrors the harness account: curves at their latest known reserves (marks for
// held/pending mints, then this batch's events), positions and cash from the batch account, and
// orders sent but not yet resolved. Pending buys count against the open-position cap and reserve
// their cash, so the strategy never over-commits while fills are in flight (2-slot latency).
// Client ids are a plain counter (o1, o2, ...), unique in the run and never `_`-prefixed.

import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

interface Curve {
  complete: boolean;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_quote_reserves: bigint;
}

class State {
  hello: any;
  cash: bigint;
  positions = new Map<string, { token_amount: bigint; cost_lamports: bigint }>();
  curves = new Map<string, Curve>();
  pending = new Map<string, { order: { side: string; mint: string; quote_lamports?: string } }>();
  #next = 1;

  constructor(hello: any) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  maxBuyLamports(mint: string): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
  }

  committedPositionCount(): number {
    const mints = new Set<string>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports ?? '0');
    }
    return free;
  }

  #curve(mint: string): Curve {
    let c = this.curves.get(mint);
    if (c === undefined) {
      c = { complete: false, virtual_token_reserves: 0n, virtual_quote_reserves: 0n, real_quote_reserves: 0n };
      this.curves.set(mint, c);
    }
    return c;
  }

  applyBatch(batch: any): void {
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
    for (const m of batch.marks) {
      const c = this.#curve(m.mint);
      c.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      c.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      c.real_quote_reserves = BigInt(m.real_quote_reserves);
    }
    for (const e of batch.events) {
      const c = this.#curve(e.mint);
      if (e.event === 'CreateEvent') {
        c.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        c.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        c.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        c.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        c.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        c.real_quote_reserves = BigInt(e.real_quote_reserves);
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      }
    }
  }

  toWire(orders: any[]): any[] {
    const cap = this.hello.caps.max_orders_per_batch;
    return orders.slice(0, cap).map((o) => {
      const client_id = `o${this.#next++}`;
      const wire = o.side === 'buy'
        ? { side: 'buy', client_id, mint: o.mint, quote_lamports: o.quote_lamports.toString(), max_slippage_bps: o.max_slippage_bps }
        : { side: 'sell', client_id, mint: o.mint, token_amount: o.token_amount.toString(), max_slippage_bps: o.max_slippage_bps };
      this.pending.set(client_id, { order: wire });
      return wire;
    });
  }
}

const bot = createStrategy(DEFAULT_PARAMS);
let state: State | null = null;
let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      state = new State(msg);
    } else if (msg.type === 'batch') {
      if (state === null) throw new Error('batch before hello');
      state.applyBatch(msg);
      const orders = state.toWire(bot.onBatch(state, msg));
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
