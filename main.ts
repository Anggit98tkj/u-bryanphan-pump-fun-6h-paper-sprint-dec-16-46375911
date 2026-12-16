// Six-hour pump.fun paper sprint bot.
//
// What the dev data taught: bonding curves decay. A coin picked at random,
// or picked because it just pumped, loses money over the next few hundred
// slots once the roughly 1.25% curve fee each way is paid, and pyramiding
// into every entry at full size just buys the top faster. The shape that
// survives is option-like. Enter small, only where a real bid is visible
// early (reserve building fast in the first few hundred slots, several
// distinct buyers, buy volume ahead of sell volume), and let the 1%-of-
// reserve order cap keep the first slice tiny. Most entries die and are
// stopped for a few thousandths of a SOL. Add-on buys happen only after a
// position is already up at least 8%, so size concentrates in the minority
// of coins that keep running, and a trailing stop lets those run instead of
// capping them at a fixed take-profit.
//
// The entry bar needs round trips of at least 0.01 SOL on at least 20
// coins. Tail entries count toward it, and a separate quota mode tops it up
// with minimum-size trades on the oldest, most liquid, flattest curves
// available, where the expected cost is little more than the fees. If the
// bot gets ahead, it protects the lead by shrinking size; if it falls
// behind, it shrinks too, keeping drawdown far from the 50% limit.
//
// Everything is a pure function of the batches received: no clock, no
// randomness, no network, so two executions produce identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export const P = {
  // Early-bid entry: young curve, reserve already building, broad buyers.
  earlyMaxAge: 400,
  earlyMinReal: 1.8,
  earlyMaxReal: 8,
  earlyMinTrades: 12,
  earlyMinBuyers: 8,
  // Burst entry: established curve breaking out on broad buying.
  burstMinReal: 5,
  burstMaxReal: 45,
  burstMom250: 0.8,
  burstMinBuyers: 12,
  flowRatioMin: 2,
  targetSol: 0.55, // full size, reached only by pyramiding a winner
  addEverySlots: 25,
  addMinPnl: 0.12, // never add to a position that is not already working
  stopLoss: -0.07,
  trailArmPnl: 0.18,
  trailFrac: 0.88, // exit 12% below the best price once well in profit
  timeStopSlots: 2500,
  maxHoldSlots: 9000,
  quotaCoins: 24, // round trips to secure (bar is 20, keep a margin)
  quotaBySlot: 35000,
  quotaSizeSol: 0.016,
  buySlippageBps: 150,
  sellSlippageBps: 800,
  entryCooldownSlots: 300, // at most one new tail entry per this many slots
  initialMaxSol: 0.04,
  protectArmPnl: 0.12, // once up this much, do not give it all back
  protectFloorPnl: 0.02,
};

interface TradeRec {
  slot: number;
  sol: number; // signed: positive buy, negative sell
  user: string;
}

interface MintTrack {
  createdSlot: number | null;
  firstSlot: number;
  samples: { slot: number; price: number }[];
  trades: TradeRec[];
  peakPrice: number;
  creator: string | null;
  creatorSold: boolean;
}

interface PositionTrack {
  entrySlot: number;
  peakPrice: number;
  peakPnl: number;
  lastBuySlot: number;
  mode: 'tail' | 'quota';
}

export class Strategy {
  private tracks = new Map<string, MintTrack>();
  private positions = new Map<string, PositionTrack>();
  private spentByMint = new Map<string, number>();
  private roundTripMints = new Set<string>();
  private tradedMints = new Set<string>();
  private firstSlot: number | null = null;
  private peakEquity = 10;
  private lastTailEntrySlot = -1_000_000;

  private track(mint: string, slot: number): MintTrack {
    let t = this.tracks.get(mint);
    if (!t) {
      t = {
        createdSlot: null,
        firstSlot: slot,
        samples: [],
        trades: [],
        peakPrice: 0,
        creator: null,
        creatorSold: false,
      };
      this.tracks.set(mint, t);
    }
    return t;
  }

  private priceAgo(t: MintTrack, slot: number): number | null {
    const s = t.samples;
    let lo = 0;
    let hi = s.length - 1;
    let ans: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid].slot <= slot) {
        ans = s[mid].price;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  private momentum(t: MintTrack, slot: number, window: number): number | null {
    const now = t.samples.length > 0 ? t.samples[t.samples.length - 1].price : null;
    const then = this.priceAgo(t, slot - window);
    if (now === null || then === null || then <= 0) return null;
    if (t.samples[0].slot > slot - window * 0.5) return null;
    return now / then - 1;
  }

  private flow(t: MintTrack, slot: number, window: number): { buy: number; sell: number; buyers: number } {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i];
      if (tr.slot < slot - window) break;
      if (tr.sol > 0) {
        buy += tr.sol;
        buyers.add(tr.user);
      } else {
        sell -= tr.sol;
      }
    }
    return { buy, sell, buyers: buyers.size };
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    const orders: OrderInput[] = [];

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        this.spentByMint.set(f.mint, (this.spentByMint.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / LAMPORTS);
        this.tradedMints.add(f.mint);
      } else if (!state.positions.has(f.mint)) {
        if ((this.spentByMint.get(f.mint) ?? 0) >= 0.01) this.roundTripMints.add(f.mint);
        this.positions.delete(f.mint);
      }
    }

    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = this.track(e.mint, slot);
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = this.track(e.mint, slot);
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vq > 0 && vt > 0) {
          const price = vq / vt;
          t.samples.push({ slot, price });
          if (price > t.peakPrice) t.peakPrice = price;
        }
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        t.trades.push({ slot, sol: e.is_buy ? sol : -sol, user: e.user });
        if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
        tradedNow.add(e.mint);
        if (t.samples.length > 8000) t.samples.splice(0, t.samples.length - 5000);
        if (t.trades.length > 8000) t.trades.splice(0, t.trades.length - 5000);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, hold] of state.positions) {
      equity += this.estimateSellSol(state, mint, hold.token_amount);
    }
    if (equity > this.peakEquity) this.peakEquity = equity;
    // Protect a lead, and brake after losses: both shrink new size.
    const sizeScale = equity >= 10.25 ? 0.25 : equity <= 9.5 ? 0.5 : 1;

    // ---- exits and winner-only add-ons ----
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const price = this.curvePrice(state, mint);
      if (price === null) continue;
      let pt = this.positions.get(mint);
      if (!pt) {
        pt = { entrySlot: slot, peakPrice: price, peakPnl: 0, lastBuySlot: slot, mode: 'tail' };
        this.positions.set(mint, pt);
      }
      if (price > pt.peakPrice) pt.peakPrice = price;
      const costSol = Number(hold.cost_lamports) / LAMPORTS;
      const valueSol = this.estimateSellSol(state, mint, hold.token_amount);
      const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
      if (pnl > pt.peakPnl) pt.peakPnl = pnl;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const heldSlots = slot - pt.entrySlot;
      const t = this.tracks.get(mint);

      let exit = false;
      if (pt.mode === 'quota') {
        exit = pnl >= 0.035 || pnl <= -0.035 || heldSlots > 700 || realSol < 2;
      } else {
        if (pnl <= P.stopLoss) exit = true;
        else if (t?.creatorSold && pnl < 0.2) exit = true; // dev heading for the exit
        else if (realSol < 0.8) exit = true;
        else if (pt.peakPnl >= P.trailArmPnl && price <= pt.peakPrice * P.trailFrac) exit = true;
        else if (pt.peakPnl >= P.protectArmPnl && pnl <= P.protectFloorPnl) exit = true;
        else if (heldSlots > P.timeStopSlots && pnl < 0.1) exit = true;
        else if (heldSlots > P.maxHoldSlots) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: pnl < 0 ? 3000 : P.sellSlippageBps });
        continue;
      }

      if (
        pt.mode === 'tail' &&
        !pendingBuy.has(mint) &&
        pnl >= P.addMinPnl &&
        costSol < Math.max(0.1, P.targetSol * sizeScale) &&
        slot - pt.lastBuySlot >= P.addEverySlots &&
        price >= pt.peakPrice * 0.94
      ) {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const want = Math.min(Math.max(0.1, P.targetSol * sizeScale) - costSol, capSol * 0.95);
        if (want >= 0.012 && this.freeSol(state) > want + 0.05) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want * LAMPORTS)), max_slippage_bps: P.buySlippageBps });
          pt.lastBuySlot = slot;
        }
      }
    }

    // ---- new entries ----
    const elapsed = slot - this.firstSlot;
    const quotaSecured = this.roundTripMints.size + this.positions.size >= P.quotaCoins;
    const behindPace = !quotaSecured && this.roundTripMints.size + this.positions.size < (P.quotaCoins * elapsed) / P.quotaBySlot;
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;

    if (committed < maxPositions && orders.length < maxOrders) {
      // Tail candidates first: they carry the upside and count for quota.
      if (slot - this.lastTailEntrySlot >= P.entryCooldownSlots) {
        const candidates: { mint: string; score: number }[] = [];
        for (const mint of tradedNow) {
          if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          if (this.tradedMints.has(mint)) continue; // one shot per coin
          const curve = state.curves.get(mint);
          const t = this.tracks.get(mint);
          if (!curve || !t || curve.complete || t.creatorSold) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const price = this.curvePrice(state, mint);
          if (price === null || t.peakPrice <= 0) continue;
          const age = slot - (t.createdSlot ?? t.firstSlot);
          const fl = this.flow(t, slot, 1000);
          const ratio = fl.buy / Math.max(fl.sell, 0.05);
          const mom100 = this.momentum(t, slot, 100);
          const mom250 = this.momentum(t, slot, 250);

          const early =
            age <= P.earlyMaxAge &&
            realSol >= P.earlyMinReal &&
            realSol <= P.earlyMaxReal &&
            curve.trades >= P.earlyMinTrades &&
            fl.buyers >= P.earlyMinBuyers &&
            ratio >= P.flowRatioMin &&
            price >= t.peakPrice * 0.85 &&
            (mom100 === null || mom100 >= 0);
          const burst =
            realSol >= P.burstMinReal &&
            realSol <= P.burstMaxReal &&
            mom250 !== null &&
            mom250 >= P.burstMom250 &&
            fl.buyers >= P.burstMinBuyers &&
            ratio >= P.flowRatioMin &&
            price >= t.peakPrice * 0.9;
          if (!early && !burst) continue;
          const score =
            (early ? 2 : 0) +
            Math.min(fl.buyers, 40) * 0.05 +
            Math.min(ratio, 5) * 0.2 +
            Math.min(mom250 ?? 0, 1) +
            Math.min(realSol, 20) * 0.02;
          candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score);
        const best = candidates[0];
        if (best) {
          const capSol = Number(state.maxBuyLamports(best.mint)) / LAMPORTS;
          const want = Math.min(capSol * 0.95, Math.max(0.013, P.initialMaxSol * sizeScale));
          if (want >= 0.012 && this.freeSol(state) > want + 0.05) {
            orders.push({ side: 'buy', mint: best.mint, quote_lamports: BigInt(Math.floor(want * LAMPORTS)), max_slippage_bps: P.buySlippageBps });
            this.positions.set(best.mint, {
              entrySlot: slot,
              peakPrice: this.curvePrice(state, best.mint) ?? 0,
              peakPnl: 0,
              lastBuySlot: slot,
              mode: 'tail',
            });
            this.lastTailEntrySlot = slot;
          }
        }
      }

      // Quota top-up: minimum-size trades on old, liquid, flat curves.
      const committedNow = committed + orders.filter((o) => o.side === 'buy').length;
      if (behindPace && committedNow < maxPositions && orders.length < maxOrders) {
        const desperate = elapsed > P.quotaBySlot * 0.5;
        let bestMint: string | null = null;
        let bestScore = -Infinity;
        for (const mint of state.curves.keys()) {
          if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          if (this.tradedMints.has(mint) || this.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          const t = this.tracks.get(mint);
          if (!curve || !t || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const age = slot - (t.createdSlot ?? t.firstSlot);
          const mom250 = this.momentum(t, slot, 250);
          const ok = desperate
            ? realSol >= 3 && curve.trades >= 20
            : age >= 1500 && realSol >= 5 && curve.trades >= 30 && mom250 !== null && Math.abs(mom250) <= 0.08;
          if (!ok) continue;
          const score = realSol + Math.min(age, 20000) * 0.001 - Math.abs(mom250 ?? 0) * 100;
          if (score > bestScore) {
            bestScore = score;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const capSol = Number(state.maxBuyLamports(bestMint)) / LAMPORTS;
          const want = Math.min(P.quotaSizeSol, capSol * 0.95);
          if (want >= 0.012 && this.freeSol(state) > want + 0.05) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(want * LAMPORTS)), max_slippage_bps: P.buySlippageBps });
            this.positions.set(bestMint, {
              entrySlot: slot,
              peakPrice: this.curvePrice(state, bestMint) ?? 0,
              peakPnl: 0,
              lastBuySlot: slot,
              mode: 'quota',
            });
          }
        }
      }
    }

    return orders.slice(0, maxOrders);
  }

  private curvePrice(state: BotState, mint: string): number | null {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  private estimateSellSol(state: BotState, mint: string, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c || tokens <= 0n) return 0;
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    const vt = Number(c.virtual_token_reserves);
    const tk = Number(tokens);
    if (vt <= 0) return 0;
    return ((vq * tk) / (vt + tk)) * 0.9875;
  }

  private freeSol(state: BotState): number {
    return Number(state.freeCashLamports()) / LAMPORTS;
  }
}

const strategy = new Strategy();

// Only speak the wire protocol when run as the entrypoint; importing this
// file (for example from the local backtest) must not start the bot.
const entry = process.argv[1] ?? '';
if (entry.endsWith('main.ts') || entry.endsWith('main.js')) {
  await runBot({ onBatch: (state, batch) => strategy.onBatch(state, batch) });
}
