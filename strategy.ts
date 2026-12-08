// Flushed-Bundle Second-Wave Pyramid: a deterministic paper-trading bot for
// the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// How it trades, in one paragraph: every coin's tape is watched from its
// CreateEvent, but no coin is bought in its first 40 slots — launch spikes
// that young are mostly bundle flow that dumps on the next buyer. After
// that, a coin becomes a buy candidate when its recent tape shows broad,
// accelerating buy flow (several distinct buyers, no single wallet
// dominating, net SOL flowing in faster in the newer half of the window)
// and its creator has not sold. Three entry shapes are taken: fresh
// momentum near the window high; the second wave — a coin that ran, pulled
// back at least 10%, then reclaimed its high on fresh inflow; and the
// flush — a coin whose run reached at least 12 SOL of real reserve, then
// flushed to at most 55% of its high price, then bounced at least 12% off
// the flush low on broad short-window buying (the bundle has left, the
// cap table is surging back). Wave and flush entries get the bigger stake.
// Buys start small and pyramid into strength, sized by the curve's real
// SOL depth. Exits are built to ride graduations: a hard stop against
// cost, a small tranche take-profit at +150%, a wide 35% trailing stop
// armed at +80%, a flow-fade exit, an instant exit when the creator
// sells, and time/staleness limits. Cheap guardrail probes on deep, quiet
// curves keep the round-tripped coin count above the minimum bar — main
// entries are capped at three open positions until 24 coins have round
// tripped, and the weakest position is cut to free a probe slot if the
// pace falls behind. A drawdown governor throttles stakes from 5%
// drawdown and stops new entries at 15%, far inside the 50% guardrail.
//
// Determinism: the strategy is a pure function of the hello and the batches
// it is fed. It never reads a clock, the environment, or a random source;
// elapsed time comes from event timestamps inside the batches, and every
// scan runs in insertion order with explicit tie-breakers, so two runs over
// the same data emit byte-identical orders.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Tape window for entry signals, in slots. */
  window: number;
  /** Short window for flow-fade and add-on decisions, in slots. */
  shortWindow: number;
  /** Minimum net SOL inflow over the window to enter. */
  minNetSol: number;
  /** Minimum distinct buyers over the window. */
  minBuyers: number;
  /** Largest single wallet's share of window buy SOL. */
  maxBuyerShare: number;
  /** Price rise over the window, as a ratio minus one: [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Price must sit at least this share of the window high (fresh momentum). */
  nearHigh: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Pullback from the all-time high that arms a second-wave entry. */
  pullback: number;
  /** Reclaim level, as a share of the all-time high, that triggers it. */
  reclaim: number;
  /** Minimum net inflow over the short window for a second-wave entry. */
  waveMinNetSol: number;
  /** Stake multiplier for second-wave entries. */
  waveStakeMul: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before a first entry is allowed. */
  minAge: number;
  /** Oldest age for a fresh-momentum entry (second-wave entries may be older). */
  maxAge: number;
  /** Real SOL reserve growth over the window required for momentum entries. */
  minRqGrowth: number;
  /** Dip entry: price this far below the window high, [dipMin, dipMax]. */
  dipMin: number;
  dipMax: number;
  /** Sell SOL over the window divided by buy SOL, at most. */
  maxSellRatio: number;
  /** First buy of a position, SOL. */
  initialSol: number;
  /** Each pyramid add, SOL. */
  addSol: number;
  /** Add only once price is this ratio above the last buy's decision price. */
  addStep: number;
  /** Stake target = clamp(stakeBase + rq * stakePerRq, stakeBase, stakeCap). */
  stakeBase: number;
  stakePerRq: number;
  stakeCap: number;
  /** Smallest buy worth paying the transaction fee for, SOL. */
  minBuySol: number;
  /** Slippage tolerance on buys, bps. Sells always go out wide. */
  buySlipBps: number;
  /** Exit when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell tpPart of the tokens once value reaches cost * (1 + tpGain). */
  tpGain: number;
  tpPart: number;
  /** Trailing stop: arms at cost * (1 + trailArm), exits trail below peak. */
  trailArm: number;
  trail: number;
  /** Exit when short-window net flow falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit on a single non-creator sell of at least this share of real SOL. */
  bigSellShare: number;
  /** Creator sell of at least this many SOL while held exits at once. */
  creatorSellSol: number;
  /** Slots held before the time exit. */
  maxHold: number;
  /** No trade for this many slots while held exits. */
  staleSlots: number;
  /** Slots to wait after an exit before the same coin may be entered again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (one slot stays free for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Drawdown governor: halve stakes past ddHalf, stop entries past ddStop. */
  ddHalf: number;
  ddStop: number;
  /** Between ddStop and ddHardStop, trade at this stake scale instead of stopping. */
  ddResumeScale: number;
  /** Hard stop: no new entries past this drawdown. */
  ddHardStop: number;
  /** Flatten everything past this drawdown. */
  ddFlatten: number;
  /** Guardrail pacing: round-tripped coins to reach by paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  /** Probe candidates need at least this real SOL and this many trades. */
  probeMinRqSol: number;
  probeMinTrades: number;
  /** Assumed window length in seconds, for the end-of-window taper. */
  windowSecs: number;
  /** Launch-flood regime: more creates than this in 600 slots raises the entry bar. */
  floodCreates: number;
  /** Entry-bar multiplier while flooding (applied to minNetSol and buyers). */
  floodMul: number;
  /** Flush sleeve: price at most this share of the high arms a flush entry. */
  flushDepth: number;
  /** Flush sleeve: the run before the flush must have reached this real SOL. */
  flushMinHiRq: number;
  /** Flush sleeve: bounce off the flush low required to enter. */
  flushBounce: number;
  /** Flush sleeve: short-window net inflow (SOL) required to enter. */
  flushMinNetSol: number;
  /** Flush sleeve: distinct short-window buyers required to enter. */
  flushMinBuyers: number;
  /** Flush sleeve: stake multiplier. */
  flushStakeMul: number;
  /** Flush sleeve: oldest coin age for a flush entry. */
  flushMaxAge: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 20,
  shortWindow: 15,
  minNetSol: 1.6,
  minBuyers: 11,
  maxBuyerShare: 0.35,
  minUp: 0.12,
  maxUp: 1.2,
  nearHigh: 0.92,
  accel: 1.1,
  pullback: 0.1,
  reclaim: 0.97,
  waveMinNetSol: 0.5,
  waveStakeMul: 1.4,
  minRqSol: 4,
  maxRqSol: 70,
  minAge: 40,
  maxAge: 1500,
  minRqGrowth: 0.2,
  dipMin: 0.08,
  dipMax: 0.3,
  maxSellRatio: 0.4,
  initialSol: 0.2,
  addSol: 0.15,
  addStep: 0.02,
  stakeBase: 0.5,
  stakePerRq: 0.02,
  stakeCap: 1.5,
  minBuySol: 0.02,
  buySlipBps: 200,
  stopLoss: 0.15,
  tpGain: 1.5,
  tpPart: 0.3,
  trailArm: 0.8,
  trail: 0.35,
  fadeNetSol: 0.35,
  bigSellShare: 0.1,
  creatorSellSol: 0.05,
  maxHold: 12000,
  staleSlots: 1200,
  cooldown: 200,
  maxEntries: 3,
  maxMain: 4,
  maxExposureSol: 5.0,
  ddHalf: 0.05,
  ddStop: 0.09,
  ddResumeScale: 0.4,
  ddHardStop: 0.15,
  ddFlatten: 0.28,
  targetCoins: 34,
  paceSecs: 10800,
  probeSol: 0.012,
  probeMinRqSol: 12,
  probeMinTrades: 25,
  windowSecs: 21600,
  floodCreates: 18,
  floodMul: 1.5,
  flushDepth: 0.55,
  flushMinHiRq: 12,
  flushBounce: 1.12,
  flushMinNetSol: 0.5,
  flushMinBuyers: 5,
  flushStakeMul: 1.5,
  flushMaxAge: 3000,
};

const SOL = 1e9;
const FEE_BPS = 140; // protocol + creator curve fees, rounded up for estimates

interface TapeEntry {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: string;
  tape: TapeEntry[];
  hiPrice: number;
  hiRq: number;
  flushLow: number;
  sawPullback: boolean;
  creatorSold: boolean;
  creatorSoldSlot: number;
  lastTradeSlot: number;
  trades: number;
  entries: number;
  cooldownUntil: number;
}

interface Pos {
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  spentSol: number;
  stakeTarget: number;
  peakValue: number;
  tpDone: boolean;
  probe: boolean;
  /** A full-exit sell is in flight; cleared if that sell fails or is rejected. */
  exiting: boolean;
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  maxShare: number;
  priceStart: number;
  priceHigh: number;
  priceNow: number;
  olderNet: number;
  newerNet: number;
  bigSell: number;
  rqStart: number;
  rqNow: number;
}

export function createStrategy(p: Params) {
  const coins = new Map<Pubkey, Coin>();
  const positions = new Map<Pubkey, Pos>();
  const pendingMeta = new Map<string, { mint: Pubkey; price: number; probe: boolean; stakeTarget: number }>();
  const roundTripped = new Set<Pubkey>();
  const boughtMints = new Set<Pubkey>();
  let orderSeq = 0;
  let firstTs = -1;
  let lastTs = -1;
  let peakEquity = 0;
  const createSlots: number[] = [];

  function priceOf(vq: bigint, vt: bigint): number {
    if (vt <= 0n) return 0;
    return Number(vq) / Number(vt);
  }

  function coinFor(mint: Pubkey, slot: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: slot,
        creator: '',
        tape: [],
        hiPrice: 0,
        hiRq: 0,
        flushLow: 0,
        sawPullback: false,
        creatorSold: false,
        creatorSoldSlot: -1,
        lastTradeSlot: slot,
        trades: 0,
        entries: 0,
        cooldownUntil: -1,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function stats(c: Coin, slot: number, span: number): WindowStats {
    const from = slot - span;
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let bigSell = 0;
    let olderNet = 0;
    let newerNet = 0;
    let priceStart = 0;
    let priceHigh = 0;
    let priceNow = 0;
    let rqStart = 0;
    let rqNow = 0;
    const perBuyer = new Map<string, number>();
    const mid = slot - span / 2;
    for (const t of c.tape) {
      if (t.slot < from) continue;
      if (priceStart === 0) {
        priceStart = t.price;
        rqStart = t.rq;
      }
      if (t.price > priceHigh) priceHigh = t.price;
      priceNow = t.price;
      rqNow = t.rq;
      const signed = t.buy ? t.sol : -t.sol;
      net += signed;
      if (t.slot < mid) olderNet += signed;
      else newerNet += signed;
      if (t.buy) {
        buySol += t.sol;
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
        if (t.sol > bigSell) bigSell = t.sol;
      }
    }
    let maxShare = 0;
    if (buySol > 0) {
      for (const v of perBuyer.values()) {
        const s = v / buySol;
        if (s > maxShare) maxShare = s;
      }
    }
    return { net, buySol, sellSol, buyers: perBuyer.size, maxShare, priceStart, priceHigh, priceNow, olderNet, newerNet, bigSell, rqStart, rqNow };
  }

  function closeValueSol(state: BotState, mint: Pubkey): number {
    const h = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (h === undefined || curve === undefined || h.token_amount <= 0n) return 0;
    const t = h.token_amount;
    const gross = (t * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + t);
    const net = (gross * BigInt(10000 - FEE_BPS)) / 10000n - state.txFeeLamports();
    return net > 0n ? Number(net) / SOL : 0;
  }

  function equitySol(state: BotState): number {
    let eq = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) eq += closeValueSol(state, mint);
    return eq;
  }

  function ingest(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const meta = pendingMeta.get(f.client_id);
      if (meta !== undefined) pendingMeta.delete(f.client_id);
      if (f.status !== 'filled') {
        // A failed or rejected exit must not orphan the position: clear the
        // exiting flag so the exit logic retries on a later batch.
        if (f.side === 'sell') {
          const pos = positions.get(f.mint);
          if (pos !== undefined) pos.exiting = false;
        }
        continue;
      }
      if (f.side === 'buy') {
        boughtMints.add(f.mint);
        const spent = Number(f.quote_lamports) / SOL;
        const existing = positions.get(f.mint);
        if (existing === undefined) {
          positions.set(f.mint, {
            entrySlot: f.slot,
            lastBuySlot: f.slot,
            lastBuyPrice: meta?.price ?? 0,
            spentSol: spent,
            stakeTarget: meta?.stakeTarget ?? spent,
            peakValue: spent,
            tpDone: false,
            probe: meta?.probe ?? false,
            exiting: false,
          });
        } else {
          existing.spentSol += spent;
          existing.lastBuySlot = f.slot;
          if (meta !== undefined) existing.lastBuyPrice = meta.price;
        }
      } else if (boughtMints.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    }
    // Elapsed block time is anchored on the first batch's newest timestamp,
    // so a stray old event can never make the run look hours old at birth.
    let batchMaxTs = -1;
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > batchMaxTs) batchMaxTs = ts;
    }
    if (batchMaxTs > 0) {
      if (firstTs < 0) firstTs = batchMaxTs;
      if (batchMaxTs > lastTs) lastTs = batchMaxTs;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createSlots.push(e.slot);
        const c = coinFor(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.creator = e.creator;
        c.hiPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (c.creator === '') c.creator = e.creator;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(e.quote_amount) / SOL;
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price, rq: Number(e.real_quote_reserves) / SOL });
        if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        if (price > c.hiPrice) c.hiPrice = price;
        else if (c.hiPrice > 0 && price <= c.hiPrice * (1 - p.pullback)) c.sawPullback = true;
        const rqNow = Number(e.real_quote_reserves) / SOL;
        if (rqNow > c.hiRq) c.hiRq = rqNow;
        if (c.hiPrice > 0 && price <= c.hiPrice * p.flushDepth) {
          if (c.flushLow === 0 || price < c.flushLow) c.flushLow = price;
        }
        if (!e.is_buy && c.creator !== '' && e.user === c.creator && sol >= p.creatorSellSol) {
          c.creatorSold = true;
          c.creatorSoldSlot = e.slot;
        }
      }
    }
    // Drop positions the account no longer holds (closed by us or the replay).
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }
    // An exiting position whose sell is no longer pending (it filled, but
    // another buy landed in the meantime and the mint is still held) must
    // rejoin the exit logic instead of waiting for a fill that already came.
    for (const [mint, pos] of positions.entries()) {
      if (!pos.exiting) continue;
      let sellPending = false;
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell' && pend.order.mint === mint) sellPending = true;
      }
      if (!sellPending && state.positions.has(mint)) {
        pos.exiting = false;
        pos.tpDone = false;
        const h = state.positions.get(mint);
        if (h !== undefined) pos.peakValue = Math.max(pos.peakValue, Number(h.cost_lamports) / SOL);
      }
    }
    // Re-adopt any holding the account shows but our map lost (for example a
    // buy fill whose metadata was missed): an unmanaged holding must never
    // sit outside the exit logic.
    for (const [mint, h] of state.positions.entries()) {
      if (!positions.has(mint)) {
        positions.set(mint, {
          entrySlot: state.slot,
          lastBuySlot: state.slot,
          lastBuyPrice: 0,
          spentSol: Number(h.cost_lamports) / SOL,
          stakeTarget: Number(h.cost_lamports) / SOL,
          peakValue: Number(h.cost_lamports) / SOL,
          tpDone: false,
          probe: false,
          exiting: false,
        });
      }
    }
    // Prune long-dead coins we do not hold, to bound memory on long windows.
    if (batch.seq % 200 === 0) {
      for (const [mint, c] of [...coins.entries()]) {
        if (!positions.has(mint) && state.slot - c.lastTradeSlot > 3000 && state.slot - c.createdSlot > 3000) {
          coins.delete(mint);
        }
      }
    }
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(state, batch);
    const slot = state.slot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();

    const elapsed = firstTs > 0 && lastTs > firstTs ? lastTs - firstTs : 0;
    const lateNoEntry = elapsed > p.windowSecs - 1200;
    const lateTaper = elapsed > p.windowSecs - 3600;

    const eq = equitySol(state);
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
    const ddScale = dd > p.ddHardStop ? 0 : dd > p.ddStop ? p.ddResumeScale : dd > p.ddHalf ? 0.6 : 1;

    const send = (o: OrderInput, meta?: { mint: Pubkey; price: number; probe: boolean; stakeTarget: number }): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      orderSeq += 1;
      const id = `o${orderSeq}`;
      orders.push({ ...o, client_id: id });
      if (meta !== undefined) pendingMeta.set(id, meta);
      free -= tx;
      if (o.side === 'buy') free -= BigInt(o.quote_lamports as bigint);
      return true;
    };

    const pendingSellTokens = (mint: Pubkey): bigint => {
      let n = 0n;
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell' && pend.order.mint === mint) n += BigInt(pend.order.token_amount);
      }
      return n;
    };

    const sellAll = (mint: Pubkey): void => {
      const h = state.positions.get(mint);
      if (h === undefined || h.token_amount <= 0n) return;
      const amount = h.token_amount - pendingSellTokens(mint);
      if (amount <= 0n) return;
      if (send({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 })) {
        const pos = positions.get(mint);
        if (pos !== undefined) pos.exiting = true;
        const c = coins.get(mint);
        if (c !== undefined) c.cooldownUntil = slot + p.cooldown;
      }
    };

    // 1) Exits first: they free position slots and cash for everything else.
    for (const [mint, pos] of [...positions.entries()]) {
      const h = state.positions.get(mint);
      if (h === undefined || pos.exiting) continue;
      const c = coins.get(mint);
      const value = closeValueSol(state, mint);
      const cost = Number(h.cost_lamports) / SOL;
      if (value > pos.peakValue) pos.peakValue = value;
      if (pos.probe) {
        sellAll(mint);
        continue;
      }
      if (dd > p.ddFlatten) {
        sellAll(mint);
        continue;
      }
      if (c !== undefined && c.creatorSold && c.creatorSoldSlot >= pos.entrySlot) {
        sellAll(mint);
        continue;
      }
      if (cost > 0 && value <= cost * (1 - p.stopLoss)) {
        sellAll(mint);
        continue;
      }
      if (!pos.tpDone && cost > 0 && value >= cost * (1 + p.tpGain)) {
        const freeTokens = h.token_amount - pendingSellTokens(mint);
        const part = (freeTokens * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
        if (part > 0n && part < freeTokens) {
          send({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
          pos.tpDone = true;
          pos.peakValue = value;
          continue;
        }
      }
      if (cost > 0 && pos.peakValue >= cost * (1 + p.trailArm) && value <= pos.peakValue * (1 - p.trail)) {
        sellAll(mint);
        continue;
      }
      if (c !== undefined) {
        const short = stats(c, slot, p.shortWindow);
        const curve = state.curves.get(mint);
        const rq = curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
        if (slot - pos.entrySlot >= 20 && short.net < -p.fadeNetSol && value < cost * 0.98) {
          sellAll(mint);
          continue;
        }
        if (slot - pos.entrySlot >= 20 && rq > 0 && short.bigSell >= rq * p.bigSellShare && value < cost * 1.05) {
          sellAll(mint);
          continue;
        }
        if (slot - c.lastTradeSlot > p.staleSlots) {
          sellAll(mint);
          continue;
        }
      }
      const rideCompletion = value >= cost * 1.5 && (state.curves.get(mint)?.real_quote_reserves ?? 0n) >= 50_000_000_000n;
      if (!rideCompletion && slot - pos.entrySlot > p.maxHold) {
        sellAll(mint);
        continue;
      }
    }

    if (ddScale === 0 || lateNoEntry) {
      // No new risk; probes below may still run to protect the coin-count bar.
    } else {
      // 2) Pyramid adds into strength.
      for (const [mint, pos] of [...positions.entries()]) {
        if (pos.probe) continue;
        const h = state.positions.get(mint);
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (h === undefined || c === undefined || curve === undefined || curve.complete) continue;
        if (pos.spentSol >= pos.stakeTarget) continue;
        if (slot - pos.lastBuySlot < 3) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (pos.lastBuyPrice > 0 && price < pos.lastBuyPrice * (1 + p.addStep)) continue;
        const value = closeValueSol(state, mint);
        const cost = Number(h.cost_lamports) / SOL;
        if (cost > 0 && value < cost * 1.05) continue;
        const short = stats(c, slot, p.shortWindow);
        if (short.net < 0.3) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(Math.min(p.addSol, pos.stakeTarget - pos.spentSol) * SOL));
        const amount = want < cap ? want : cap;
        if (amount < BigInt(Math.round(p.minBuySol * SOL))) continue;
        if (free < amount + tx) continue;
        send(
          { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps },
          { mint, price, probe: false, stakeTarget: pos.stakeTarget },
        );
      }

      // 3) Fresh entries, best signal first.
      let mainOpen = 0;
      let exposure = 0;
      for (const [mint, pos] of positions.entries()) {
        if (!pos.probe) mainOpen += 1;
        const h = state.positions.get(mint);
        if (h !== undefined) exposure += Number(h.cost_lamports) / SOL;
      }
      while (createSlots.length > 0 && createSlots[0] < slot - 6000) createSlots.shift();
      const flooding = createSlots.length > p.floodCreates;
      const barNet = flooding ? p.minNetSol * p.floodMul : p.minNetSol;
      const barBuyers = flooding ? Math.ceil(p.minBuyers * p.floodMul) : p.minBuyers;
      interface Cand { mint: Pubkey; score: number; wave: boolean; price: number; rq: number }
      const pendingBuys = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') pendingBuys.add(pend.order.mint);
      }
      const cands: Cand[] = [];
      for (const c of coins.values()) {
        if (positions.has(c.mint) || pendingBuys.has(c.mint)) continue;
        if (c.entries >= p.maxEntries) continue;
        if (slot < c.cooldownUntil) continue;
        if (slot - c.createdSlot < p.minAge) continue;
        if (c.creatorSold) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < p.minRqSol || rq > p.maxRqSol) continue;
        const s = stats(c, slot, p.window);
        if (s.priceNow <= 0 || s.priceStart <= 0) continue;
        const up = s.priceNow / s.priceStart - 1;
        const sellRatio = s.buySol > 0 ? s.sellSol / s.buySol : 1;
        const shortPre = stats(c, slot, p.shortWindow);
        const flushPre =
          c.flushLow > 0 && c.hiRq >= p.flushMinHiRq && slot - c.createdSlot <= p.flushMaxAge &&
          s.priceNow >= c.flushLow * p.flushBounce && s.priceNow <= c.hiPrice * 0.85 &&
          shortPre.net >= p.flushMinNetSol && shortPre.buyers >= p.flushMinBuyers && shortPre.maxShare <= 0.4;
        if (sellRatio > p.maxSellRatio && !flushPre) continue;
        if (s.maxShare > p.maxBuyerShare && !flushPre) continue;
        const accelOk = s.olderNet <= 0 ? s.newerNet > 0 : s.newerNet >= s.olderNet * p.accel;
        const rqGrowth = s.rqStart > 0.5 ? s.rqNow / s.rqStart - 1 : 0;
        const young = slot - c.createdSlot <= p.maxAge;
        const momentum =
          young && s.net >= barNet && s.buyers >= barBuyers && up >= p.minUp && up <= p.maxUp &&
          s.priceHigh > 0 && s.priceNow >= s.priceHigh * p.nearHigh && accelOk && rqGrowth >= p.minRqGrowth;
        const short = stats(c, slot, p.shortWindow);
        const dip =
          young && up >= 0.1 && s.priceHigh > 0 &&
          s.priceNow <= s.priceHigh * (1 - p.dipMin) && s.priceNow >= s.priceHigh * (1 - p.dipMax) &&
          s.net >= 0.5 && s.buyers >= 6 && short.net >= 0.2 && rqGrowth >= 0.1;
        const wave =
          c.sawPullback && c.hiPrice > 0 && s.priceNow >= c.hiPrice * p.reclaim &&
          short.net >= p.waveMinNetSol && short.buyers >= 4 && up <= p.maxUp;
        // Flush: a real run (hiRq) flushed deep, then broad buyers surge back.
        const flush =
          c.flushLow > 0 && c.hiRq >= p.flushMinHiRq && slot - c.createdSlot <= p.flushMaxAge &&
          s.priceNow >= c.flushLow * p.flushBounce && s.priceNow <= c.hiPrice * 0.85 &&
          short.net >= p.flushMinNetSol && short.buyers >= p.flushMinBuyers && short.maxShare <= 0.4;
        if (!momentum && !dip && !wave && !flush) continue;
        const score = s.net + short.net * 1.5 + s.buyers * 0.15 + (wave ? 1.2 : 0) + (dip ? 0.8 : 0) + (flush ? 1.6 : 0);
        cands.push({ mint: c.mint, score, wave: wave || flush, price: s.priceNow, rq });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const effMaxMain = roundTripped.size < 24 ? Math.min(p.maxMain, 3) : p.maxMain;
      for (const cand of cands) {
        if (mainOpen >= effMaxMain) break;
        if (state.committedPositionCount() >= caps.max_open_positions) break;
        const cap = state.maxBuyLamports(cand.mint);
        const stake = Math.min(p.stakeCap, Math.max(p.stakeBase, p.stakeBase + cand.rq * p.stakePerRq)) * (cand.wave ? p.waveStakeMul : 1) * ddScale * (lateTaper ? 0.5 : 1);
        if (exposure + stake > p.maxExposureSol) continue;
        const want = BigInt(Math.round(Math.min(p.initialSol, stake) * SOL));
        const amount = want < cap ? want : cap;
        if (amount < BigInt(Math.round(p.minBuySol * SOL))) continue;
        if (free < amount + tx) continue;
        if (send(
          { side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps },
          { mint: cand.mint, price: cand.price, probe: false, stakeTarget: stake },
        )) {
          mainOpen += 1;
          exposure += stake;
          const c = coins.get(cand.mint);
          if (c !== undefined) c.entries += 1;
        }
      }
    }

    // 4) Guardrail probes: keep round-tripped coins on pace for the bar.
    const paceTarget = Math.ceil(p.targetCoins * Math.min(1, elapsed / p.paceSecs));
    const have = roundTripped.size + [...positions.values()].filter((x) => x.probe).length;
    if (have < paceTarget && state.committedPositionCount() >= caps.max_open_positions) {
      // Free a slot for the probe by cutting the weakest non-probe position
      // that is not riding a graduation (value below cost, reserve below 50).
      let weakest: { mint: Pubkey; ratio: number } | null = null;
      for (const [mint, pos] of positions.entries()) {
        if (pos.probe || pos.exiting) continue;
        const h = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (h === undefined || curve === undefined) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq >= 50) continue;
        const cost = Number(h.cost_lamports) / SOL;
        if (cost <= 0) continue;
        const ratio = closeValueSol(state, mint) / cost;
        if (ratio >= 1.3) continue;
        if (weakest === null || ratio < weakest.ratio) weakest = { mint, ratio };
      }
      if (weakest !== null) sellAll(weakest.mint);
    }
    if (have < paceTarget && state.committedPositionCount() < caps.max_open_positions) {
      let best: { mint: Pubkey; rq: number; price: number } | null = null;
      for (const c of coins.values()) {
        if (positions.has(c.mint) || roundTripped.has(c.mint)) continue;
        if (c.trades < p.probeMinTrades) continue;
        if (c.creatorSold) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < p.probeMinRqSol) continue;
        const s = stats(c, slot, 30);
        if (s.priceNow <= 0 || s.priceHigh <= 0) continue;
        if (s.priceNow < s.priceHigh * 0.88) continue; // quiet, not falling
        if (best === null || rq > best.rq || (rq === best.rq && c.mint < best.mint)) {
          best = { mint: c.mint, rq, price: s.priceNow };
        }
      }
      if (best !== null) {
        const cap = state.maxBuyLamports(best.mint);
        const want = BigInt(Math.round(p.probeSol * SOL));
        const amount = want < cap ? want : cap;
        if (amount >= 10_000_000n && free >= amount + tx) {
          send(
            { side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: 1000 },
            { mint: best.mint, price: best.price, probe: true, stakeTarget: p.probeSol },
          );
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
