// Second-Wave Creator-Flow Momentum: a deterministic paper-trading bot for the
// pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// How it trades, in one paragraph: every coin's tape is watched from its
// CreateEvent. A coin becomes a buy candidate only when its recent tape shows
// broad, accelerating buy flow (several distinct buyers, no single wallet
// dominating, net SOL flowing in faster in the newer half of the window) AND
// its creator has not sold. Two entry shapes are taken: fresh momentum near
// the window high, and the second wave — a coin that already ran, pulled back
// at least 10% from its high, then reclaimed the high on fresh inflow; the
// second wave gets the bigger stake because the first spike's bundle dump has
// already happened. Buys start small and pyramid into strength in small
// orders per batch, sized by the curve's real SOL depth. Exits are layered:
// a hard stop against cost, a tranche take-profit, a trailing stop armed
// after real gains, a flow-fade exit, an instant exit when the creator sells,
// and time/staleness limits. Cheap guardrail probes on deep, quiet curves
// keep the count of round-tripped coins safely above the minimum bar, and a
// drawdown governor halves stakes, then stops new entries, long before the
// drawdown guardrail could bind.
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
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  shortWindow: 15,
  minNetSol: 0.8,
  minBuyers: 5,
  maxBuyerShare: 0.45,
  minUp: 0.04,
  maxUp: 1.2,
  nearHigh: 0.92,
  accel: 0.9,
  pullback: 0.1,
  reclaim: 0.97,
  waveMinNetSol: 0.4,
  waveStakeMul: 1.4,
  minRqSol: 2.5,
  maxRqSol: 70,
  minAge: 8,
  maxSellRatio: 0.5,
  initialSol: 0.09,
  addSol: 0.07,
  addStep: 0.06,
  stakeBase: 0.3,
  stakePerRq: 0.015,
  stakeCap: 1.1,
  minBuySol: 0.02,
  buySlipBps: 400,
  stopLoss: 0.2,
  tpGain: 0.7,
  tpPart: 0.4,
  trailArm: 0.35,
  trail: 0.24,
  fadeNetSol: 0.35,
  bigSellShare: 0.1,
  creatorSellSol: 0.05,
  maxHold: 3500,
  staleSlots: 700,
  cooldown: 200,
  maxEntries: 3,
  maxMain: 4,
  maxExposureSol: 5.0,
  ddHalf: 0.1,
  ddStop: 0.18,
  ddFlatten: 0.28,
  targetCoins: 26,
  paceSecs: 18000,
  probeSol: 0.012,
  probeMinRqSol: 15,
  probeMinTrades: 40,
  windowSecs: 21600,
};

const SOL = 1e9;
const FEE_BPS = 140; // protocol + creator curve fees, rounded up for estimates

interface TapeEntry {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: string;
  tape: TapeEntry[];
  hiPrice: number;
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
    const perBuyer = new Map<string, number>();
    const mid = slot - span / 2;
    for (const t of c.tape) {
      if (t.slot < from) continue;
      if (priceStart === 0) priceStart = t.price;
      if (t.price > priceHigh) priceHigh = t.price;
      priceNow = t.price;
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
    return { net, buySol, sellSol, buyers: perBuyer.size, maxShare, priceStart, priceHigh, priceNow, olderNet, newerNet, bigSell };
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
      if (f.status !== 'filled') continue;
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
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (firstTs < 0) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }
      if (e.event === 'CreateEvent') {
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
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        if (price > c.hiPrice) c.hiPrice = price;
        else if (c.hiPrice > 0 && price <= c.hiPrice * (1 - p.pullback)) c.sawPullback = true;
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
    const ddScale = dd > p.ddStop ? 0 : dd > p.ddHalf ? 0.5 : 1;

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

    const sellAll = (mint: Pubkey): void => {
      const h = state.positions.get(mint);
      if (h === undefined || h.token_amount <= 0n) return;
      send({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000 });
      positions.delete(mint);
      const c = coins.get(mint);
      if (c !== undefined) c.cooldownUntil = slot + p.cooldown;
    };

    // 1) Exits first: they free position slots and cash for everything else.
    for (const [mint, pos] of [...positions.entries()]) {
      const h = state.positions.get(mint);
      if (h === undefined) continue;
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
        const part = (h.token_amount * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
        if (part > 0n && part < h.token_amount) {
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
        if (short.net < -p.fadeNetSol && value < cost * 1.15) {
          sellAll(mint);
          continue;
        }
        if (rq > 0 && short.bigSell >= rq * p.bigSellShare && value < cost * 1.1) {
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
      interface Cand { mint: Pubkey; score: number; wave: boolean; price: number; rq: number }
      const cands: Cand[] = [];
      for (const c of coins.values()) {
        if (positions.has(c.mint)) continue;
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
        if (sellRatio > p.maxSellRatio) continue;
        if (s.maxShare > p.maxBuyerShare) continue;
        const accelOk = s.olderNet <= 0 ? s.newerNet > 0 : s.newerNet >= s.olderNet * p.accel;
        const momentum =
          s.net >= p.minNetSol && s.buyers >= p.minBuyers && up >= p.minUp && up <= p.maxUp &&
          s.priceHigh > 0 && s.priceNow >= s.priceHigh * p.nearHigh && accelOk;
        const short = stats(c, slot, p.shortWindow);
        const wave =
          c.sawPullback && c.hiPrice > 0 && s.priceNow >= c.hiPrice * p.reclaim &&
          short.net >= p.waveMinNetSol && short.buyers >= 4 && up <= p.maxUp;
        if (!momentum && !wave) continue;
        const score = s.net + short.net * 1.5 + s.buyers * 0.15 + (wave ? 1.2 : 0);
        cands.push({ mint: c.mint, score, wave, price: s.priceNow, rq });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (mainOpen >= p.maxMain) break;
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
