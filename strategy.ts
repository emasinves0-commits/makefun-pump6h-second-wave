// Second-Wave Flush Pyramid — a paper bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2), built for the 6-hour sprint.
//
// The idea in brief: freshly launched coins are mostly bundle flow, so
// nothing is bought during a coin's first 40 slots. After that guard
// period the bot looks for three shapes on the tape — a fresh momentum
// run printing near its window high on broad, accelerating inflow; a
// second wave that pulled back at least a tenth from its peak and then
// reclaimed that peak; and a flush recovery, where a run that once held
// at least 12 SOL of real reserve collapsed to no more than 55% of its
// high price and is now bouncing at least 12% off the flush low with
// many distinct buyers returning. Wave and flush entries carry a larger
// stake target. Positions start with a small probe buy and pyramid in
// steps while price keeps confirming, with the total stake scaled to
// the curve's real SOL depth. Exits aim to ride graduations rather
// than scalp: a cost-based hard stop, a partial take-profit of 30% at
// +150%, a 35% trailing stop that arms at +80%, plus flow-fade,
// creator-sell, big-sell, staleness and maximum-hold exits. Cheap
// guardrail probes on deep, quiet curves keep the round-tripped coin
// count ahead of its pace bar; until 24 coins have round-tripped, main
// entries are limited to three open positions, and the weakest holding
// is cut when a probe slot is needed. A drawdown governor halves
// stakes from 5% drawdown, resumes at reduced scale past 9%, and
// stops new entries entirely at 15%.
//
// Determinism is a hard requirement: the strategy reads no clock, no
// environment and no random source. Elapsed time is derived from event
// timestamps inside the batches, and every scan walks insertion order
// with explicit tie-breakers, so identical input produces identical
// orders byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

/** Tunable knobs for the strategy. All SOL amounts are in whole SOL. */
export interface Params {
  /** Entry-signal tape window, measured in slots. */
  window: number;
  /** Shorter window used by fade and add-on checks, in slots. */
  shortWindow: number;
  /** Net SOL inflow across the window needed for a momentum entry. */
  minNetSol: number;
  /** Distinct buyers needed across the window. */
  minBuyers: number;
  /** Ceiling on one wallet's share of window buy volume. */
  maxBuyerShare: number;
  /** Allowed window price rise, as ratio minus one: [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Momentum entries must print at least this fraction of the window high. */
  nearHigh: number;
  /** Newer-half inflow must reach this multiple of the older half's. */
  accel: number;
  /** Drawdown from the all-time high that arms a second-wave entry. */
  pullback: number;
  /** Fraction of the all-time high whose reclaim triggers the wave entry. */
  reclaim: number;
  /** Short-window net inflow needed for a second-wave entry. */
  waveMinNetSol: number;
  /** Stake multiplier applied to wave (and flush) entries. */
  waveStakeMul: number;
  /** Real-reserve band, in SOL, inside which entries are allowed. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots that must pass after creation before any entry. */
  minAge: number;
  /** Oldest coin age, in slots, for a fresh-momentum entry. */
  maxAge: number;
  /** Real-reserve growth across the window required for momentum entries. */
  minRqGrowth: number;
  /** Dip-entry band below the window high: [dipMin, dipMax]. */
  dipMin: number;
  dipMax: number;
  /** Window sell SOL divided by buy SOL must stay at or below this. */
  maxSellRatio: number;
  /** Size of the first buy of a position, in SOL. */
  initialSol: number;
  /** Size of each pyramid add, in SOL. */
  addSol: number;
  /** Price must be this ratio above the last buy before adding again. */
  addStep: number;
  /** Stake target = clamp(stakeBase + rq * stakePerRq, stakeBase, stakeCap). */
  stakeBase: number;
  stakePerRq: number;
  stakeCap: number;
  /** Buys smaller than this are not worth the transaction fee. */
  minBuySol: number;
  /** Buy slippage tolerance in bps; sells always go out unrestricted. */
  buySlipBps: number;
  /** Exit once liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell tpPart of the tokens once value reaches cost * (1 + tpGain). */
  tpGain: number;
  tpPart: number;
  /** Trailing stop arms at cost * (1 + trailArm), exits trail under peak. */
  trailArm: number;
  trail: number;
  /** Exit when short-window net flow drops below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit on one non-creator sell of at least this share of real SOL. */
  bigSellShare: number;
  /** Creator sell of at least this many SOL while held exits immediately. */
  creatorSellSol: number;
  /** Slots a position may be held before the time exit. */
  maxHold: number;
  /** Slots without a trade while held before the staleness exit. */
  staleSlots: number;
  /** Slots to wait after exiting before re-entering the same coin. */
  cooldown: number;
  /** Maximum entries per coin across the whole run. */
  maxEntries: number;
  /** Maximum main (non-probe) positions open at once. */
  maxMain: number;
  /** Maximum total cost basis across positions, in SOL. */
  maxExposureSol: number;
  /** Drawdown governor thresholds. */
  ddHalf: number;
  ddStop: number;
  /** Stake scale used between ddStop and ddHardStop. */
  ddResumeScale: number;
  /** Past this drawdown no new entries are opened. */
  ddHardStop: number;
  /** Past this drawdown everything is flattened. */
  ddFlatten: number;
  /** Guardrail pacing: round-tripped coins to reach by paceSecs. */
  targetCoins: number;
  paceSecs: number;
  /** Probe buy size, in SOL. */
  probeSol: number;
  /** Probe candidates need at least this real SOL and this many trades. */
  probeMinRqSol: number;
  probeMinTrades: number;
  /** Assumed run length in seconds, used by the end-of-window taper. */
  windowSecs: number;
  /** More creates than this inside 6000 slots counts as a launch flood. */
  floodCreates: number;
  /** Entry-bar multiplier while a launch flood is in progress. */
  floodMul: number;
  /** A price at or below this share of the high marks a flush low. */
  flushDepth: number;
  /** The pre-flush run must have reached this real SOL reserve. */
  flushMinHiRq: number;
  /** Bounce off the flush low required before a flush entry. */
  flushBounce: number;
  /** Short-window net inflow required for a flush entry. */
  flushMinNetSol: number;
  /** Distinct short-window buyers required for a flush entry. */
  flushMinBuyers: number;
  /** Stake multiplier recorded for flush entries. */
  flushStakeMul: number;
  /** Oldest coin age, in slots, for a flush entry. */
  flushMaxAge: number;
}

/** The tuned parameter set shipped with the entry. */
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

const LAMPORTS_PER_SOL = 1e9;
/** Protocol plus creator curve fees, rounded up, in basis points. */
const CURVE_FEE_BPS = 140;
/** Real-reserve level (lamports) that counts as riding a graduation. */
const GRADUATION_RIDE_LAMPORTS = 50_000_000_000n;
/** How many tape rows are retained per coin. */
const TAPE_KEEP = 600;
/** Round-tripped coins needed before the main-position cap lifts to maxMain. */
const MAIN_CAP_LIFT_COINS = 24;
/** Minimum probe order size the replay accepts, in lamports. */
const MIN_PROBE_LAMPORTS = 10_000_000n;

/** One observed trade on a coin's tape. */
interface TapeRow {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
  reserve: number;
}

/** Everything the strategy remembers about one coin. */
interface CoinTrack {
  mint: Pubkey;
  bornSlot: number;
  creator: string;
  tape: TapeRow[];
  peakPrice: number;
  peakReserve: number;
  flushLowPrice: number;
  pulledBack: boolean;
  creatorDumped: boolean;
  creatorDumpSlot: number;
  lastTradeSlot: number;
  tradeCount: number;
  entryCount: number;
  cooldownUntil: number;
}

/** Bookkeeping for one open position. */
interface Holding {
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  spentSol: number;
  stakeTarget: number;
  peakValue: number;
  tookProfit: boolean;
  isProbe: boolean;
  /** True while a full-exit sell is in flight; cleared if it fails. */
  exitInFlight: boolean;
}

/** Aggregated flow statistics over a trailing slot window. */
interface FlowWindow {
  netFlow: number;
  buySol: number;
  sellSol: number;
  distinctBuyers: number;
  topBuyerShare: number;
  firstPrice: number;
  highestPrice: number;
  latestPrice: number;
  olderHalfNet: number;
  newerHalfNet: number;
  largestSell: number;
  reserveAtStart: number;
  reserveNow: number;
}

/** Metadata remembered for an order until its fill comes back. */
interface OrderMeta {
  mint: Pubkey;
  price: number;
  isProbe: boolean;
  stakeTarget: number;
}

/** Spot price implied by a bonding curve's virtual reserves. */
function curveSpotPrice(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

/** Stake scale imposed by the drawdown governor at a given drawdown. */
function governorScale(drawdown: number, p: Params): number {
  if (drawdown > p.ddHardStop) return 0;
  if (drawdown > p.ddStop) return p.ddResumeScale;
  if (drawdown > p.ddHalf) return 0.6;
  return 1;
}

/** Base stake target for a curve holding `reserveSol` real SOL. */
function depthScaledStake(reserveSol: number, p: Params): number {
  const scaled = p.stakeBase + reserveSol * p.stakePerRq;
  return Math.min(p.stakeCap, Math.max(p.stakeBase, scaled));
}

/**
 * Build the strategy instance. The returned object answers each batch
 * with the orders to place on that slot.
 */
export function createStrategy(p: Params) {
  const tracks = new Map<Pubkey, CoinTrack>();
  const holdings = new Map<Pubkey, Holding>();
  const metaByClientId = new Map<string, OrderMeta>();
  const roundTripped = new Set<Pubkey>();
  const everBought = new Set<Pubkey>();
  let nextOrderSeq = 0;
  let firstSeenTs = -1;
  let latestTs = -1;
  let equityPeak = 0;
  const recentCreateSlots: number[] = [];

  /** Fetch a coin's track, creating an empty one on first sight. */
  function trackFor(mint: Pubkey, slot: number): CoinTrack {
    let track = tracks.get(mint);
    if (track === undefined) {
      track = {
        mint,
        bornSlot: slot,
        creator: '',
        tape: [],
        peakPrice: 0,
        peakReserve: 0,
        flushLowPrice: 0,
        pulledBack: false,
        creatorDumped: false,
        creatorDumpSlot: -1,
        lastTradeSlot: slot,
        tradeCount: 0,
        entryCount: 0,
        cooldownUntil: -1,
      };
      tracks.set(mint, track);
    }
    return track;
  }

  /** Aggregate one coin's tape over the trailing `span` slots. */
  function flowOver(track: CoinTrack, slot: number, span: number): FlowWindow {
    const windowStart = slot - span;
    const halfway = slot - span / 2;
    let netFlow = 0;
    let buySol = 0;
    let sellSol = 0;
    let largestSell = 0;
    let olderHalfNet = 0;
    let newerHalfNet = 0;
    let firstPrice = 0;
    let highestPrice = 0;
    let latestPrice = 0;
    let reserveAtStart = 0;
    let reserveNow = 0;
    const boughtByWallet = new Map<string, number>();
    for (const row of track.tape) {
      if (row.slot < windowStart) continue;
      if (firstPrice === 0) {
        firstPrice = row.price;
        reserveAtStart = row.reserve;
      }
      if (row.price > highestPrice) highestPrice = row.price;
      latestPrice = row.price;
      reserveNow = row.reserve;
      const signedFlow = row.isBuy ? row.sol : -row.sol;
      netFlow += signedFlow;
      if (row.slot < halfway) olderHalfNet += signedFlow;
      else newerHalfNet += signedFlow;
      if (row.isBuy) {
        buySol += row.sol;
        boughtByWallet.set(row.wallet, (boughtByWallet.get(row.wallet) ?? 0) + row.sol);
      } else {
        sellSol += row.sol;
        if (row.sol > largestSell) largestSell = row.sol;
      }
    }
    let topBuyerShare = 0;
    if (buySol > 0) {
      for (const walletTotal of boughtByWallet.values()) {
        const share = walletTotal / buySol;
        if (share > topBuyerShare) topBuyerShare = share;
      }
    }
    return {
      netFlow,
      buySol,
      sellSol,
      distinctBuyers: boughtByWallet.size,
      topBuyerShare,
      firstPrice,
      highestPrice,
      latestPrice,
      olderHalfNet,
      newerHalfNet,
      largestSell,
      reserveAtStart,
      reserveNow,
    };
  }

  /** SOL received if the whole holding were sold right now, net of fees. */
  function liquidationValueSol(state: BotState, mint: Pubkey): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined || holding.token_amount <= 0n) return 0;
    const tokens = holding.token_amount;
    const grossOut = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
    const netOut = (grossOut * BigInt(10000 - CURVE_FEE_BPS)) / 10000n - state.txFeeLamports();
    return netOut > 0n ? Number(netOut) / LAMPORTS_PER_SOL : 0;
  }

  /** Cash plus the liquidation value of every open position, in SOL. */
  function portfolioEquitySol(state: BotState): number {
    let equity = Number(state.cash) / LAMPORTS_PER_SOL;
    for (const mint of state.positions.keys()) equity += liquidationValueSol(state, mint);
    return equity;
  }

  /** Fold one batch's fills and events into the strategy's memory. */
  function absorbBatch(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const meta = metaByClientId.get(fill.client_id);
      if (meta !== undefined) metaByClientId.delete(fill.client_id);
      if (fill.status !== 'filled') {
        // A failed exit sell must never orphan its position: clear the
        // in-flight flag so the exit rules retry on a later batch.
        if (fill.side === 'sell') {
          const holding = holdings.get(fill.mint);
          if (holding !== undefined) holding.exitInFlight = false;
        }
        continue;
      }
      if (fill.side === 'buy') {
        everBought.add(fill.mint);
        const spent = Number(fill.quote_lamports) / LAMPORTS_PER_SOL;
        const existing = holdings.get(fill.mint);
        if (existing === undefined) {
          holdings.set(fill.mint, {
            entrySlot: fill.slot,
            lastBuySlot: fill.slot,
            lastBuyPrice: meta?.price ?? 0,
            spentSol: spent,
            stakeTarget: meta?.stakeTarget ?? spent,
            peakValue: spent,
            tookProfit: false,
            isProbe: meta?.isProbe ?? false,
            exitInFlight: false,
          });
        } else {
          existing.spentSol += spent;
          existing.lastBuySlot = fill.slot;
          if (meta !== undefined) existing.lastBuyPrice = meta.price;
        }
      } else if (everBought.has(fill.mint)) {
        roundTripped.add(fill.mint);
      }
    }

    // Elapsed block time anchors on the first batch's newest timestamp,
    // so a stray old event cannot make the run look hours old at birth.
    let newestBatchTs = -1;
    for (const event of batch.events) {
      const ts = Number(event.timestamp);
      if (Number.isFinite(ts) && ts > newestBatchTs) newestBatchTs = ts;
    }
    if (newestBatchTs > 0) {
      if (firstSeenTs < 0) firstSeenTs = newestBatchTs;
      if (newestBatchTs > latestTs) latestTs = newestBatchTs;
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        recentCreateSlots.push(event.slot);
        const track = trackFor(event.mint, event.slot);
        track.bornSlot = event.slot;
        track.creator = event.creator;
        track.peakPrice = curveSpotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        track.lastTradeSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const track = trackFor(event.mint, event.slot);
        if (track.creator === '') track.creator = event.creator;
        const price = curveSpotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        const solAmount = Number(event.quote_amount) / LAMPORTS_PER_SOL;
        const reserveSol = Number(event.real_quote_reserves) / LAMPORTS_PER_SOL;
        track.tape.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol: solAmount,
          wallet: event.user,
          price,
          reserve: reserveSol,
        });
        if (track.tape.length > TAPE_KEEP) track.tape.splice(0, track.tape.length - TAPE_KEEP);
        track.tradeCount += 1;
        track.lastTradeSlot = event.slot;
        if (price > track.peakPrice) track.peakPrice = price;
        else if (track.peakPrice > 0 && price <= track.peakPrice * (1 - p.pullback)) track.pulledBack = true;
        if (reserveSol > track.peakReserve) track.peakReserve = reserveSol;
        if (track.peakPrice > 0 && price <= track.peakPrice * p.flushDepth) {
          if (track.flushLowPrice === 0 || price < track.flushLowPrice) track.flushLowPrice = price;
        }
        if (!event.is_buy && track.creator !== '' && event.user === track.creator && solAmount >= p.creatorSellSol) {
          track.creatorDumped = true;
          track.creatorDumpSlot = event.slot;
        }
      }
    }

    // Forget positions the account no longer holds.
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) holdings.delete(mint);
    }
    // A holding whose exit sell is no longer pending, yet is still held
    // (the sell filled while another buy landed), rejoins the exit rules
    // instead of waiting forever for a fill that already arrived.
    for (const [mint, holding] of holdings.entries()) {
      if (!holding.exitInFlight) continue;
      let sellStillPending = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell' && pending.order.mint === mint) sellStillPending = true;
      }
      if (!sellStillPending && state.positions.has(mint)) {
        holding.exitInFlight = false;
        holding.tookProfit = false;
        const accountHolding = state.positions.get(mint);
        if (accountHolding !== undefined) {
          holding.peakValue = Math.max(holding.peakValue, Number(accountHolding.cost_lamports) / LAMPORTS_PER_SOL);
        }
      }
    }
    // Re-adopt any account holding our map lost (for instance a buy fill
    // whose metadata never arrived): nothing held may sit unmanaged.
    for (const [mint, accountHolding] of state.positions.entries()) {
      if (!holdings.has(mint)) {
        const costSol = Number(accountHolding.cost_lamports) / LAMPORTS_PER_SOL;
        holdings.set(mint, {
          entrySlot: state.slot,
          lastBuySlot: state.slot,
          lastBuyPrice: 0,
          spentSol: costSol,
          stakeTarget: costSol,
          peakValue: costSol,
          tookProfit: false,
          isProbe: false,
          exitInFlight: false,
        });
      }
    }
    // Occasionally prune long-dead coins we do not hold, bounding memory.
    if (batch.seq % 200 === 0) {
      for (const [mint, track] of [...tracks.entries()]) {
        const idleLong = state.slot - track.lastTradeSlot > 3000;
        const bornLongAgo = state.slot - track.bornSlot > 3000;
        if (!holdings.has(mint) && idleLong && bornLongAgo) tracks.delete(mint);
      }
    }
  }

  /** Decide the orders for one batch: exits, adds, entries, then probes. */
  function decideBatch(state: BotState, batch: Batch): OrderInput[] {
    absorbBatch(state, batch);
    const slot = state.slot;
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    let freeLamports = state.freeCashLamports();

    const elapsedSecs = firstSeenTs > 0 && latestTs > firstSeenTs ? latestTs - firstSeenTs : 0;
    const entriesClosed = elapsedSecs > p.windowSecs - 1200;
    const taperActive = elapsedSecs > p.windowSecs - 3600;

    const equityNow = portfolioEquitySol(state);
    if (equityNow > equityPeak) equityPeak = equityNow;
    const drawdown = equityPeak > 0 ? 1 - equityNow / equityPeak : 0;
    const stakeScale = governorScale(drawdown, p);

    /** Queue an order if the per-batch cap allows it; tracks free cash. */
    const queueOrder = (order: OrderInput, meta?: OrderMeta): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      nextOrderSeq += 1;
      const clientId = `o${nextOrderSeq}`;
      orders.push({ ...order, client_id: clientId });
      if (meta !== undefined) metaByClientId.set(clientId, meta);
      freeLamports -= txFee;
      if (order.side === 'buy') freeLamports -= BigInt(order.quote_lamports as bigint);
      return true;
    };

    /** Tokens already committed to pending sells of one mint. */
    const tokensCommittedToSells = (mint: Pubkey): bigint => {
      let committed = 0n;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell' && pending.order.mint === mint) {
          committed += BigInt(pending.order.token_amount);
        }
      }
      return committed;
    };

    /** Sell the entire uncommitted balance of a mint, starting cooldown. */
    const exitPositionFully = (mint: Pubkey): void => {
      const accountHolding = state.positions.get(mint);
      if (accountHolding === undefined || accountHolding.token_amount <= 0n) return;
      const sellable = accountHolding.token_amount - tokensCommittedToSells(mint);
      if (sellable <= 0n) return;
      if (queueOrder({ side: 'sell', mint, token_amount: sellable, max_slippage_bps: 10000 })) {
        const holding = holdings.get(mint);
        if (holding !== undefined) holding.exitInFlight = true;
        const track = tracks.get(mint);
        if (track !== undefined) track.cooldownUntil = slot + p.cooldown;
      }
    };

    // Phase 1 — exits. They run first because they free position slots
    // and cash for everything that follows.
    for (const [mint, holding] of [...holdings.entries()]) {
      const accountHolding = state.positions.get(mint);
      if (accountHolding === undefined || holding.exitInFlight) continue;
      const track = tracks.get(mint);
      const valueNow = liquidationValueSol(state, mint);
      const costBasis = Number(accountHolding.cost_lamports) / LAMPORTS_PER_SOL;
      if (valueNow > holding.peakValue) holding.peakValue = valueNow;

      if (holding.isProbe) {
        exitPositionFully(mint);
        continue;
      }
      if (drawdown > p.ddFlatten) {
        exitPositionFully(mint);
        continue;
      }
      if (track !== undefined && track.creatorDumped && track.creatorDumpSlot >= holding.entrySlot) {
        exitPositionFully(mint);
        continue;
      }
      if (costBasis > 0 && valueNow <= costBasis * (1 - p.stopLoss)) {
        exitPositionFully(mint);
        continue;
      }
      if (!holding.tookProfit && costBasis > 0 && valueNow >= costBasis * (1 + p.tpGain)) {
        const uncommitted = accountHolding.token_amount - tokensCommittedToSells(mint);
        const tranche = (uncommitted * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
        if (tranche > 0n && tranche < uncommitted) {
          queueOrder({ side: 'sell', mint, token_amount: tranche, max_slippage_bps: 10000 });
          holding.tookProfit = true;
          holding.peakValue = valueNow;
          continue;
        }
      }
      const trailArmed = costBasis > 0 && holding.peakValue >= costBasis * (1 + p.trailArm);
      if (trailArmed && valueNow <= holding.peakValue * (1 - p.trail)) {
        exitPositionFully(mint);
        continue;
      }
      if (track !== undefined) {
        const shortFlow = flowOver(track, slot, p.shortWindow);
        const curve = state.curves.get(mint);
        const reserveNow = curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const heldLongEnough = slot - holding.entrySlot >= 20;
        if (heldLongEnough && shortFlow.netFlow < -p.fadeNetSol && valueNow < costBasis * 0.98) {
          exitPositionFully(mint);
          continue;
        }
        if (heldLongEnough && reserveNow > 0 && shortFlow.largestSell >= reserveNow * p.bigSellShare && valueNow < costBasis * 1.05) {
          exitPositionFully(mint);
          continue;
        }
        if (slot - track.lastTradeSlot > p.staleSlots) {
          exitPositionFully(mint);
          continue;
        }
      }
      const ridingGraduation =
        valueNow >= costBasis * 1.5 &&
        (state.curves.get(mint)?.real_quote_reserves ?? 0n) >= GRADUATION_RIDE_LAMPORTS;
      if (!ridingGraduation && slot - holding.entrySlot > p.maxHold) {
        exitPositionFully(mint);
        continue;
      }
    }

    if (stakeScale !== 0 && !entriesClosed) {
      // Phase 2 — pyramid adds into confirmed strength.
      for (const [mint, holding] of [...holdings.entries()]) {
        if (holding.isProbe) continue;
        const accountHolding = state.positions.get(mint);
        const track = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (accountHolding === undefined || track === undefined || curve === undefined || curve.complete) continue;
        if (holding.spentSol >= holding.stakeTarget) continue;
        if (slot - holding.lastBuySlot < 3) continue;
        const priceNow = curveSpotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (holding.lastBuyPrice > 0 && priceNow < holding.lastBuyPrice * (1 + p.addStep)) continue;
        const valueNow = liquidationValueSol(state, mint);
        const costBasis = Number(accountHolding.cost_lamports) / LAMPORTS_PER_SOL;
        if (costBasis > 0 && valueNow < costBasis * 1.05) continue;
        const shortFlow = flowOver(track, slot, p.shortWindow);
        if (shortFlow.netFlow < 0.3) continue;
        const curveCap = state.maxBuyLamports(mint);
        const wanted = BigInt(Math.round(Math.min(p.addSol, holding.stakeTarget - holding.spentSol) * LAMPORTS_PER_SOL));
        const amount = wanted < curveCap ? wanted : curveCap;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS_PER_SOL))) continue;
        if (freeLamports < amount + txFee) continue;
        queueOrder(
          { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps },
          { mint, price: priceNow, isProbe: false, stakeTarget: holding.stakeTarget },
        );
      }

      // Phase 3 — fresh entries, strongest signal first.
      let mainPositionsOpen = 0;
      let exposureSol = 0;
      for (const [mint, holding] of holdings.entries()) {
        if (!holding.isProbe) mainPositionsOpen += 1;
        const accountHolding = state.positions.get(mint);
        if (accountHolding !== undefined) exposureSol += Number(accountHolding.cost_lamports) / LAMPORTS_PER_SOL;
      }
      while (recentCreateSlots.length > 0 && recentCreateSlots[0] < slot - 6000) recentCreateSlots.shift();
      const floodInProgress = recentCreateSlots.length > p.floodCreates;
      const netBar = floodInProgress ? p.minNetSol * p.floodMul : p.minNetSol;
      const buyerBar = floodInProgress ? Math.ceil(p.minBuyers * p.floodMul) : p.minBuyers;

      const mintsWithPendingBuys = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') mintsWithPendingBuys.add(pending.order.mint);
      }

      interface EntryCandidate {
        mint: Pubkey;
        score: number;
        boostedStake: boolean;
        price: number;
        reserve: number;
      }
      const candidates: EntryCandidate[] = [];

      for (const track of tracks.values()) {
        if (holdings.has(track.mint) || mintsWithPendingBuys.has(track.mint)) continue;
        if (track.entryCount >= p.maxEntries) continue;
        if (slot < track.cooldownUntil) continue;
        if (slot - track.bornSlot < p.minAge) continue;
        if (track.creatorDumped) continue;
        const curve = state.curves.get(track.mint);
        if (curve === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (reserveSol < p.minRqSol || reserveSol > p.maxRqSol) continue;

        const windowFlow = flowOver(track, slot, p.window);
        if (windowFlow.latestPrice <= 0 || windowFlow.firstPrice <= 0) continue;
        const shortFlow = flowOver(track, slot, p.shortWindow);
        const priceRise = windowFlow.latestPrice / windowFlow.firstPrice - 1;
        const sellRatio = windowFlow.buySol > 0 ? windowFlow.sellSol / windowFlow.buySol : 1;

        // A flush recovery is allowed through the sell-ratio and
        // buyer-share gates: the flush itself pollutes both measures.
        const flushShape =
          track.flushLowPrice > 0 &&
          track.peakReserve >= p.flushMinHiRq &&
          slot - track.bornSlot <= p.flushMaxAge &&
          windowFlow.latestPrice >= track.flushLowPrice * p.flushBounce &&
          windowFlow.latestPrice <= track.peakPrice * 0.85 &&
          shortFlow.netFlow >= p.flushMinNetSol &&
          shortFlow.distinctBuyers >= p.flushMinBuyers &&
          shortFlow.topBuyerShare <= 0.4;
        if (sellRatio > p.maxSellRatio && !flushShape) continue;
        if (windowFlow.topBuyerShare > p.maxBuyerShare && !flushShape) continue;

        const accelerating =
          windowFlow.olderHalfNet <= 0
            ? windowFlow.newerHalfNet > 0
            : windowFlow.newerHalfNet >= windowFlow.olderHalfNet * p.accel;
        const reserveGrowth = windowFlow.reserveAtStart > 0.5 ? windowFlow.reserveNow / windowFlow.reserveAtStart - 1 : 0;
        const youngEnough = slot - track.bornSlot <= p.maxAge;

        const momentumShape =
          youngEnough &&
          windowFlow.netFlow >= netBar &&
          windowFlow.distinctBuyers >= buyerBar &&
          priceRise >= p.minUp &&
          priceRise <= p.maxUp &&
          windowFlow.highestPrice > 0 &&
          windowFlow.latestPrice >= windowFlow.highestPrice * p.nearHigh &&
          accelerating &&
          reserveGrowth >= p.minRqGrowth;
        const dipShape =
          youngEnough &&
          priceRise >= 0.1 &&
          windowFlow.highestPrice > 0 &&
          windowFlow.latestPrice <= windowFlow.highestPrice * (1 - p.dipMin) &&
          windowFlow.latestPrice >= windowFlow.highestPrice * (1 - p.dipMax) &&
          windowFlow.netFlow >= 0.5 &&
          windowFlow.distinctBuyers >= 6 &&
          shortFlow.netFlow >= 0.2 &&
          reserveGrowth >= 0.1;
        const waveShape =
          track.pulledBack &&
          track.peakPrice > 0 &&
          windowFlow.latestPrice >= track.peakPrice * p.reclaim &&
          shortFlow.netFlow >= p.waveMinNetSol &&
          shortFlow.distinctBuyers >= 4 &&
          priceRise <= p.maxUp;

        if (!momentumShape && !dipShape && !waveShape && !flushShape) continue;

        const score =
          windowFlow.netFlow +
          shortFlow.netFlow * 1.5 +
          windowFlow.distinctBuyers * 0.15 +
          (waveShape ? 1.2 : 0) +
          (dipShape ? 0.8 : 0) +
          (flushShape ? 1.6 : 0);
        candidates.push({
          mint: track.mint,
          score,
          boostedStake: waveShape || flushShape,
          price: windowFlow.latestPrice,
          reserve: reserveSol,
        });
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const mainCapNow = roundTripped.size < MAIN_CAP_LIFT_COINS ? Math.min(p.maxMain, 3) : p.maxMain;

      for (const candidate of candidates) {
        if (mainPositionsOpen >= mainCapNow) break;
        if (state.committedPositionCount() >= caps.max_open_positions) break;
        const curveCap = state.maxBuyLamports(candidate.mint);
        const stakeTarget =
          depthScaledStake(candidate.reserve, p) *
          (candidate.boostedStake ? p.waveStakeMul : 1) *
          stakeScale *
          (taperActive ? 0.5 : 1);
        if (exposureSol + stakeTarget > p.maxExposureSol) continue;
        const wanted = BigInt(Math.round(Math.min(p.initialSol, stakeTarget) * LAMPORTS_PER_SOL));
        const amount = wanted < curveCap ? wanted : curveCap;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS_PER_SOL))) continue;
        if (freeLamports < amount + txFee) continue;
        const queued = queueOrder(
          { side: 'buy', mint: candidate.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps },
          { mint: candidate.mint, price: candidate.price, isProbe: false, stakeTarget },
        );
        if (queued) {
          mainPositionsOpen += 1;
          exposureSol += stakeTarget;
          const track = tracks.get(candidate.mint);
          if (track !== undefined) track.entryCount += 1;
        }
      }
    }

    // Phase 4 — guardrail probes. These run even when new risk is
    // closed, because the round-tripped coin count must stay on pace.
    const paceTargetNow = Math.ceil(p.targetCoins * Math.min(1, elapsedSecs / p.paceSecs));
    let probeHoldingsOpen = 0;
    for (const holding of holdings.values()) {
      if (holding.isProbe) probeHoldingsOpen += 1;
    }
    const coinsOnPace = roundTripped.size + probeHoldingsOpen;

    if (coinsOnPace < paceTargetNow && state.committedPositionCount() >= caps.max_open_positions) {
      // No free slot for a probe: cut the weakest holding that is not
      // riding a graduation (reserve under 50 SOL, value ratio under
      // 1.3) so the probe can take its place.
      let weakestMint: Pubkey | null = null;
      let weakestRatio = 0;
      for (const [mint, holding] of holdings.entries()) {
        if (holding.isProbe || holding.exitInFlight) continue;
        const accountHolding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (accountHolding === undefined || curve === undefined) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (reserveSol >= 50) continue;
        const costBasis = Number(accountHolding.cost_lamports) / LAMPORTS_PER_SOL;
        if (costBasis <= 0) continue;
        const valueRatio = liquidationValueSol(state, mint) / costBasis;
        if (valueRatio >= 1.3) continue;
        if (weakestMint === null || valueRatio < weakestRatio) {
          weakestMint = mint;
          weakestRatio = valueRatio;
        }
      }
      if (weakestMint !== null) exitPositionFully(weakestMint);
    }

    if (coinsOnPace < paceTargetNow && state.committedPositionCount() < caps.max_open_positions) {
      // Pick the deepest quiet curve that has not round-tripped yet.
      let bestProbe: { mint: Pubkey; reserve: number; price: number } | null = null;
      for (const track of tracks.values()) {
        if (holdings.has(track.mint) || roundTripped.has(track.mint)) continue;
        if (track.tradeCount < p.probeMinTrades) continue;
        if (track.creatorDumped) continue;
        const curve = state.curves.get(track.mint);
        if (curve === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (reserveSol < p.probeMinRqSol) continue;
        const recentFlow = flowOver(track, slot, 30);
        if (recentFlow.latestPrice <= 0 || recentFlow.highestPrice <= 0) continue;
        if (recentFlow.latestPrice < recentFlow.highestPrice * 0.88) continue; // falling, not quiet
        const beatsBest =
          bestProbe === null ||
          reserveSol > bestProbe.reserve ||
          (reserveSol === bestProbe.reserve && track.mint < bestProbe.mint);
        if (beatsBest) {
          bestProbe = { mint: track.mint, reserve: reserveSol, price: recentFlow.latestPrice };
        }
      }
      if (bestProbe !== null) {
        const curveCap = state.maxBuyLamports(bestProbe.mint);
        const wanted = BigInt(Math.round(p.probeSol * LAMPORTS_PER_SOL));
        const amount = wanted < curveCap ? wanted : curveCap;
        if (amount >= MIN_PROBE_LAMPORTS && freeLamports >= amount + txFee) {
          queueOrder(
            { side: 'buy', mint: bestProbe.mint, quote_lamports: amount, max_slippage_bps: 1000 },
            { mint: bestProbe.mint, price: bestProbe.price, isProbe: true, stakeTarget: p.probeSol },
          );
        }
      }
    }

    return orders;
  }

  return { onBatch: decideBatch };
}
