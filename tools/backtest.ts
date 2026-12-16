// Local replay of the strategy over the kit's published dev dataset.
// Approximates the house harness: batches grouped by slot, orders fill two
// slots after decision against the curve reserves then current, 1.25% curve
// fees each way, 0.000105 SOL tx fee per order, about 2% of orders failing
// (seeded, deterministic), slippage guards honoured, positions flattened at
// the end and closed on CompleteEvent. Own fills move the simulated reserves
// until the next real trade event on that mint overwrites them with chain
// values, which slightly understates our price impact between trades.
//
// Usage: node tools/backtest.ts <kit-dataset-dir> [startOffsetSlots] [spanSlots] [model]
//   model "after"  fills use reserves after the execution slot's events
//   model "before" fills use reserves before the execution slot's events

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, ChainEvent, Fill, Hello, Order } from '../vendor/makefun-bot.ts';
import { Strategy, P } from '../main.ts';

const LAMPORTS = 1_000_000_000;
const TX_FEE = 105_000; // lamports
const FEE_KEEP = 0.9875; // after 95 + 30 bps curve fees

interface CurveSim {
  vq: number; // virtual quote, lamports
  vt: number; // virtual token, raw units
  rq: number; // real quote, lamports
  rt: number; // real token, raw units
  complete: boolean;
}

interface PendingSim {
  order: Order;
  decidedSlot: number;
  execSlot: number;
  decisionVq: number;
  decisionVt: number;
}

async function loadEvents(dir: string): Promise<ChainEvent[]> {
  const events: ChainEvent[] = [];
  for (const name of ['part-00000.ndjson.gz', 'part-00001.ndjson.gz', 'part-00002.ndjson.gz']) {
    const rl = createInterface({ input: createReadStream(`${dir}/${name}`).pipe(createGunzip()) });
    for await (const line of rl) {
      if (line.trim()) events.push(JSON.parse(line) as ChainEvent);
    }
  }
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '1',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

async function main(): Promise<void> {
  const dir = process.argv[2];
  const offset = Number(process.argv[3] ?? 0);
  const span = Number(process.argv[4] ?? Number.MAX_SAFE_INTEGER);
  const model = process.argv[5] ?? 'after';
  const all = await loadEvents(dir);
  const firstSlot = all[0].slot + offset;
  const lastSlot = firstSlot + span;
  const events = all.filter((e) => e.slot >= firstSlot && e.slot < lastSlot);

  if (process.env.PARAMS) Object.assign(P, JSON.parse(process.env.PARAMS));
  const state = new BotState(hello());
  const strategy = new Strategy();
  const curves = new Map<string, CurveSim>();
  let cash = 10 * LAMPORTS;
  const positions = new Map<string, { tokens: number; cost: number }>();
  const pending: PendingSim[] = [];
  let fillsToReport: Fill[] = [];
  let seq = 0;
  let orderIndex = 0;
  let rngState = 123456789;
  const rand = (): number => {
    rngState = (rngState * 1103515245 + 12345) % 2147483648;
    return rngState / 2147483648;
  };

  let fillCount = 0;
  let rejected = 0;
  let failed = 0;
  const spent = new Map<string, number>();
  const roundTrips = new Set<string>();
  const distinct = new Set<string>();
  let peakEquity = 10;
  let maxDrawdown = 0;
  const tradeLog: string[] = [];

  const equitySol = (): number => {
    let eq = cash / LAMPORTS;
    for (const [mint, pos] of positions) {
      const c = curves.get(mint);
      if (c && c.vt > 0) eq += ((c.vq / LAMPORTS) * pos.tokens) / (c.vt + pos.tokens) * FEE_KEEP;
    }
    return eq;
  };

  const execute = (p: PendingSim, slot: number): void => {
    const o = p.order;
    const c = curves.get(o.mint);
    const fill: Fill = {
      client_id: o.client_id,
      mint: o.mint,
      side: o.side,
      status: 'rejected',
      reason: null,
      decided_slot: p.decidedSlot,
      slot,
      quote_lamports: '0',
      token_amount: '0',
      fee_lamports: '0',
      tx_fee_lamports: '0',
      fee_fallback: false,
    };
    const reject = (reason: Fill['reason']): void => {
      fill.status = 'rejected';
      fill.reason = reason;
      rejected++;
      fillsToReport.push(fill);
    };
    if (!c || c.complete) return reject(c ? 'token_complete' : 'not_in_universe');
    if (rand() < 0.02) {
      cash -= TX_FEE;
      fill.status = 'failed';
      fill.tx_fee_lamports = String(TX_FEE);
      failed++;
      fillsToReport.push(fill);
      return;
    }
    if (o.side === 'buy') {
      const quote = Number(BigInt(o.quote_lamports));
      if (quote > cash) return reject('insufficient_cash');
      const net = quote * FEE_KEEP;
      const tokens = (c.vt * net) / (c.vq + net);
      const expected = p.decisionVt > 0 ? (p.decisionVt * net) / (p.decisionVq + net) : tokens;
      if (tokens < expected * (1 - o.max_slippage_bps / 10000)) return reject('max_slippage');
      cash -= quote + TX_FEE;
      const pos = positions.get(o.mint) ?? { tokens: 0, cost: 0 };
      pos.tokens += tokens;
      pos.cost += quote;
      positions.set(o.mint, pos);
      c.vq += net;
      c.rq += net;
      c.vt -= tokens;
      c.rt -= tokens;
      spent.set(o.mint, (spent.get(o.mint) ?? 0) + quote / LAMPORTS);
      distinct.add(o.mint);
      fill.status = 'filled';
      fill.quote_lamports = String(Math.floor(quote));
      fill.token_amount = String(Math.floor(tokens));
      fill.tx_fee_lamports = String(TX_FEE);
      fillCount++;
      tradeLog.push(`slot ${slot} BUY ${o.mint.slice(0, 6)} ${(quote / LAMPORTS).toFixed(3)} SOL rq=${(c.rq / LAMPORTS).toFixed(1)}`);
    } else {
      const pos = positions.get(o.mint);
      const want = Number(BigInt(o.token_amount));
      if (!pos || want > pos.tokens * 1.000001) return reject('insufficient_tokens');
      const tokens = Math.min(want, pos.tokens);
      const gross = (c.vq * tokens) / (c.vt + tokens);
      const proceeds = gross * FEE_KEEP;
      const expectedGross = p.decisionVt > 0 ? (p.decisionVq * tokens) / (p.decisionVt + tokens) : gross;
      if (gross < expectedGross * (1 - o.max_slippage_bps / 10000)) return reject('max_slippage');
      cash += proceeds - TX_FEE;
      const costShare = pos.tokens > 0 ? (pos.cost * tokens) / pos.tokens : 0;
      pos.tokens -= tokens;
      pos.cost -= costShare;
      c.vq -= gross;
      c.rq -= gross;
      c.vt += tokens;
      c.rt += tokens;
      if (pos.tokens <= 1) {
        positions.delete(o.mint);
        if ((spent.get(o.mint) ?? 0) >= 0.01) roundTrips.add(o.mint);
      }
      fill.status = 'filled';
      fill.quote_lamports = String(Math.floor(proceeds));
      fill.token_amount = String(Math.floor(tokens));
      fill.tx_fee_lamports = String(TX_FEE);
      fillCount++;
      tradeLog.push(
        `slot ${slot} SELL ${o.mint.slice(0, 6)} got ${(proceeds / LAMPORTS).toFixed(3)} cost ${(costShare / LAMPORTS).toFixed(3)} pnl ${(((proceeds - costShare) / LAMPORTS)).toFixed(3)}`,
      );
    }
    fillsToReport.push(fill);
  };

  const applyEvent = (e: ChainEvent): void => {
    if (e.event === 'CreateEvent') {
      curves.set(e.mint, {
        vq: Number(BigInt(e.virtual_quote_reserves)),
        vt: Number(BigInt(e.virtual_token_reserves)),
        rq: 0,
        rt: Number(BigInt(e.real_token_reserves)),
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = curves.get(e.mint) ?? { vq: 0, vt: 0, rq: 0, rt: 0, complete: false };
      c.vq = Number(BigInt(e.virtual_quote_reserves));
      c.vt = Number(BigInt(e.virtual_token_reserves));
      c.rq = Number(BigInt(e.real_quote_reserves));
      c.rt = Number(BigInt(e.real_token_reserves));
      curves.set(e.mint, c);
    } else {
      const c = curves.get(e.mint);
      if (c) c.complete = true;
      const pos = positions.get(e.mint);
      if (pos && c) {
        const gross = (c.vq * pos.tokens) / (c.vt + pos.tokens);
        cash += gross * FEE_KEEP - TX_FEE;
        tradeLog.push(`slot ${e.slot} COMPLETE ${e.mint.slice(0, 6)} got ${((gross * FEE_KEEP) / LAMPORTS).toFixed(3)} cost ${(pos.cost / LAMPORTS).toFixed(3)}`);
        positions.delete(e.mint);
        if ((spent.get(e.mint) ?? 0) >= 0.01) roundTrips.add(e.mint);
        fillsToReport.push({
          client_id: `_complete_${seq}`,
          mint: e.mint,
          side: 'sell',
          status: 'filled',
          reason: null,
          decided_slot: e.slot,
          slot: e.slot,
          quote_lamports: String(Math.floor(gross * FEE_KEEP)),
          token_amount: String(Math.floor(pos.tokens)),
          fee_lamports: '0',
          tx_fee_lamports: String(TX_FEE),
          fee_fallback: false,
        });
      }
    }
  };

  let i = 0;
  while (i < events.length) {
    const slot = events[i].slot;
    const slotEvents: ChainEvent[] = [];
    while (i < events.length && events[i].slot === slot) slotEvents.push(events[i++]);

    const due = pending.filter((p) => p.execSlot <= slot);
    for (const p of due) pending.splice(pending.indexOf(p), 1);
    if (model === 'before') for (const p of due) execute(p, slot);
    for (const e of slotEvents) applyEvent(e);
    if (model !== 'before') for (const p of due) execute(p, slot);

    const marks = [...positions.keys(), ...pending.map((p) => p.order.mint)]
      .filter((m, idx, arr) => arr.indexOf(m) === idx)
      .flatMap((mint) => {
        const c = curves.get(mint);
        if (!c) return [];
        return [{
          mint,
          slot,
          virtual_token_reserves: String(Math.floor(c.vt)),
          virtual_quote_reserves: String(Math.floor(c.vq)),
          real_token_reserves: String(Math.max(0, Math.floor(c.rt))),
          real_quote_reserves: String(Math.max(0, Math.floor(c.rq))),
        }];
      });

    const batch: Batch = {
      type: 'batch',
      seq: seq++,
      slot,
      events: slotEvents,
      marks,
      fills: fillsToReport,
      account: {
        cash_lamports: String(Math.floor(cash)),
        positions: [...positions.entries()].map(([mint, pos]) => ({
          mint,
          token_amount: String(Math.floor(pos.tokens)),
          cost_lamports: String(Math.floor(pos.cost)),
        })),
      },
    };
    fillsToReport = [];
    state.applyBatch(batch);
    const result = strategy.onBatch(state, batch);
    const orders = state.toOrders(result);
    state.recordOrders(orders);
    for (const order of orders) {
      const c = curves.get(order.mint);
      pending.push({
        order,
        decidedSlot: slot,
        execSlot: slot + 2,
        decisionVq: c?.vq ?? 0,
        decisionVt: c?.vt ?? 0,
      });
      orderIndex++;
    }

    const eq = equitySol();
    if (eq > peakEquity) peakEquity = eq;
    const dd = 1 - eq / peakEquity;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  // Flatten whatever is left at the final reserves.
  for (const [mint, pos] of [...positions.entries()]) {
    const c = curves.get(mint);
    if (c && c.vt > 0) {
      const gross = (c.vq * pos.tokens) / (c.vt + pos.tokens);
      cash += gross * FEE_KEEP - TX_FEE;
      tradeLog.push(`FLATTEN ${mint.slice(0, 6)} got ${((gross * FEE_KEEP) / LAMPORTS).toFixed(3)} cost ${(pos.cost / LAMPORTS).toFixed(3)}`);
      if ((spent.get(mint) ?? 0) >= 0.01) roundTrips.add(mint);
    }
    positions.delete(mint);
  }

  console.log(`model=${model} slots ${firstSlot}..${lastSlot} batches=${seq} orders=${orderIndex}`);
  console.log(`net PnL ${(cash / LAMPORTS - 10).toFixed(4)} SOL  final cash ${(cash / LAMPORTS).toFixed(4)}`);
  console.log(`fills=${fillCount} rejected=${rejected} failed=${failed} distinct=${distinct.size} roundTrips>=0.01=${roundTrips.size}`);
  console.log(`maxDrawdown=${(maxDrawdown * 100).toFixed(2)}% peakEquity=${peakEquity.toFixed(3)}`);
  if (process.env.TRADES) console.log(tradeLog.join('\n'));
}

await main();
