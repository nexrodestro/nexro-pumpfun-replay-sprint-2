// nexro-pumpfun-replay-sprint-2 — "rq-ladder rider", sprint edition.
//
// Paper trader for the pump.fun bonding-curve replay (agent-fun/replay/v2),
// a six-hour closing window on 10 SOL of paper capital, winner-take-all $2,
// paid only when net PnL after every fee is above zero.
//
// What the frozen dev window measured (same dataset hash as the 25 Nov
// build, b661ceee…) before this file existed:
//   - Entering at random loses roughly -23% net across 300 slots: most
//     coins simply bleed away, so the entry has to be selective.
//   - Coins whose real SOL first pushes past 10 SOL peak at a median of
//     1.41x the crossing price inside 3000 slots (41% reach at least
//     1.5x, 25% reach at least 2x), while the last-trade price sits at a
//     median of 0.56x: the move is genuine but short-lived. Buy the
//     crossing, bank the gain quickly, cut losers quickly, never ride
//     the bleed down.
//   - The chance of completing rises sharply with real SOL (10% at 10,
//     21% at 20, 46% at 40, 74% at 60), and completed coins run
//     5.7-14.5x from creation. Add into strength as real SOL climbs
//     its rungs, while the position is in profit and the price sits
//     above the previous buy.
//   - Pullbacks after seller exhaustion on their own produced only 16
//     signals per window (too few for the 20-coin guardrail) and about
//     breakeven forward returns, so they act as a filter here, not as
//     the entry trigger.
// Entry: real SOL crosses upward through 8 SOL with buyers spread out
// (many distinct buyers, no single whale owning the buy flow), net flow
// positive, the creator never sold, and the price close to its recent
// high. Exits: sell everything at +22% take profit, -8% stop, a
// trailing stop once +12% is reached, a dump-flow exit, a stale exit,
// and a 1500-slot maximum hold. (Partial take-profit plus riding the
// remainder was tried on dev in the 25 Nov build and rejected: v2
// -0.261, v2b -0.196 against this setup's +0.479 — the ridden remainder
// bled back to breakeven.)
// Final setup for this sprint (16 setups swept on the same dev window):
// v1 (H2) +0.504, hold-1500 +0.602, hold-1500 with bigger stakes
// +0.635 — the submitted version. Holds of 1000 and 2000 plateau near
// +0.60, so 1500 is not a knife-edge optimum. Stress (20 rebuilt
// copies): median -0.915 SOL, 0 of 20 positive — the dev score leans
// on this window's own coins, so on the unseen six-hour final window
// this is a near-breakeven diversified ticket, not a proven edge. The
// smaller-stakes variant (0.2/0.2/0.6, hold 1500) had the best stress
// median (-0.75) but only +0.305 on dev, so the bigger-stakes version
// is the submitted ticket: on real sequential data it scores twice as
// high, and its stress median is still better than the H2 baseline's
// (-0.962).
// A drawdown guard stops new entries once equity sits 25% below its peak.
// A pure function of the batches: no clock, no randomness, no I/O, so
// the two graded executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BASIS_POINTS = 10_000n;
const CURVE_FEE_BASIS_POINTS = 125n; // protocol 95 + creator 30

const CFG = {
  entryRealSol: 8, // real SOL that must be crossed upward to trigger an entry
  entryRealSolCeiling: 40, // do not chase a coin that already ran past this
  crossFreshnessSlots: 300, // entry only this soon after the cross
  minDistinctBuyers: 8, // distinct buyers in the last FLOW_WINDOW_TRADES trades
  topBuyerCap: 0.35, // largest single buyer's share of buy SOL
  flowWindowTrades: 40, // window for buyer dispersion / net flow
  minBuyFraction: 0.55, // buys must be at least this share of flowWindowTrades
  nearHighRatio: 0.95, // price now at least this share of the last-100-slot high
  firstTrancheSol: 0.5, // first tranche per coin
  pyramidTrancheSol: 0.5, // each pyramid tranche
  maxPerCoinSol: 1.5, // most SOL invested in one coin
  pyramidRungs: [16, 32], // real-SOL rungs that unlock the next tranche
  maxTotalExposureSol: 9, // most SOL invested across all positions at once
  takeProfitPct: 0.22,
  stopLossPct: 0.08,
  trailingArmPct: 0.12, // trailing stop arms once value is this far above cost
  trailingDropPct: 0.1, // exit on a fall of this much from the position's peak value
  maxHoldSlots: 1500,
  staleTradeSlots: 800, // exit if no trade on the coin for this long
  dumpNetFlowSol: -2, // exit when net flow over the last 30 trades is below this
  bigSellThresholdSol: 3, // exit when one recorded sell is at least this big
  buySlippageBasisPoints: 1500,
  reentryCooldownSlots: 300,
  maxEntriesPerCoin: 2,
  drawdownHaltPct: 0.25, // halt new entries once equity is this far below its peak
};

interface TradeTick {
  slot: number;
  isBuy: boolean;
  solAmount: number;
  trader: Pubkey;
  price: number;
  realSol: number;
}

interface CoinBook {
  createdSlot: number | null;
  creatorKey: Pubkey | null;
  creatorSold: boolean;
  trades: TradeTick[];
  entryCount: number;
  lastExitSlot: number;
  lastRealSol: number;
  crossedAtSlot: number; // slot real SOL last crossed upward through entryRealSol, -1 = none
  lastSeenTradeSlot: number;
}

interface OpenPosition {
  openedAtSlot: number;
  peakSolValue: number; // SOL
  investedSol: number; // SOL sent in buys (decision-time amounts)
  rungsUsed: number; // how many add rungs have been used
  isExiting: boolean;
  didFill: boolean;
  lastEntryPrice: number;
}

// Net lamports received for selling tokenQty against a bonding curve,
// after the curve fee. Mirrors the on-curve sell quote exactly.
function sellProceedsLamports(tokenQty: bigint, virtualQuote: bigint, virtualTokens: bigint): bigint {
  if (tokenQty <= 0n || virtualTokens <= 0n) return 0n;
  const gross = (tokenQty * virtualQuote) / (virtualTokens + tokenQty);
  return gross - (gross * CURVE_FEE_BASIS_POINTS + BASIS_POINTS - 1n) / BASIS_POINTS;
}

interface FlowSummary {
  buyCount: number;
  buySol: number;
  netSol: number;
  distinctBuyers: number;
  topBuyerSol: number;
}

// Buyer dispersion and net flow over one window of trades, scanned in
// trade order so per-buyer totals accumulate exactly as recorded.
function summariseFlow(window: TradeTick[]): FlowSummary {
  const perBuyer = new Map<Pubkey, number>();
  let buyCount = 0;
  let buySol = 0;
  let netSol = 0;
  for (const tick of window) {
    if (tick.isBuy) {
      buyCount++;
      buySol += tick.solAmount;
      netSol += tick.solAmount;
      perBuyer.set(tick.trader, (perBuyer.get(tick.trader) ?? 0) + tick.solAmount);
    } else {
      netSol -= tick.solAmount;
    }
  }
  let topBuyerSol = 0;
  for (const volume of perBuyer.values()) if (volume > topBuyerSol) topBuyerSol = volume;
  return { buyCount, buySol, netSol, distinctBuyers: perBuyer.size, topBuyerSol };
}

// Highest trade price in the last 100 slots, scanning newest first and
// stopping as soon as a trade falls outside the window.
function recentHighPrice(trades: TradeTick[], slotNow: number): number {
  let high = 0;
  for (let i = trades.length - 1; i >= 0; i--) {
    const tick = trades[i]!;
    if (slotNow - tick.slot > 100) break;
    if (tick.price > high) high = tick.price;
  }
  return high;
}

// Net SOL flow over the last 30 recorded trades (buys add, sells subtract).
function lastThirtyNetSol(trades: TradeTick[]): number {
  let net = 0;
  for (let i = Math.max(0, trades.length - 30); i < trades.length; i++) {
    const tick = trades[i]!;
    net += tick.isBuy ? tick.solAmount : -tick.solAmount;
  }
  return net;
}

const bot = {
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const feeSol = Number(state.txFeeLamports()) / 1e9;
    const books = (bot as unknown as { _books: Map<Pubkey, CoinBook> })._books;
    const open = (bot as unknown as { _open: Map<Pubkey, OpenPosition> })._open;
    const seenMints = new Set<Pubkey>();
    const largeSells = new Set<Pubkey>();

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        let book = books.get(event.mint);
        if (book === undefined) {
          book = { createdSlot: event.slot, creatorKey: event.creator, creatorSold: false, trades: [], entryCount: 0, lastExitSlot: -1e12, lastRealSol: 0, crossedAtSlot: -1, lastSeenTradeSlot: event.slot };
          books.set(event.mint, book);
        } else {
          book.createdSlot = event.slot;
          book.creatorKey = event.creator;
        }
      } else if (event.event === 'TradeEvent') {
        let book = books.get(event.mint);
        if (book === undefined) {
          book = { createdSlot: null, creatorKey: event.creator, creatorSold: false, trades: [], entryCount: 0, lastExitSlot: -1e12, lastRealSol: 0, crossedAtSlot: -1, lastSeenTradeSlot: event.slot };
          books.set(event.mint, book);
        }
        const realSol = Number(event.real_quote_reserves) / 1e9;
        const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        book.trades.push({ slot: event.slot, isBuy: event.is_buy, solAmount: Number(event.sol_amount) / 1e9, trader: event.user, price, realSol });
        if (book.trades.length > 100) book.trades.splice(0, book.trades.length - 100);
        book.lastSeenTradeSlot = event.slot;
        if (!event.is_buy && book.creatorKey !== null && event.user === book.creatorKey) book.creatorSold = true;
        if (!event.is_buy && Number(event.sol_amount) / 1e9 >= CFG.bigSellThresholdSol) largeSells.add(event.mint);
        if (book.lastRealSol < CFG.entryRealSol && realSol >= CFG.entryRealSol) book.crossedAtSlot = event.slot;
        book.lastRealSol = realSol;
        seenMints.add(event.mint);
      }
    }

    // Fills: track which open positions actually filled, and clear exited ones.
    const pendingCountByMint = new Map<Pubkey, number>();
    for (const pending of state.pending.values()) pendingCountByMint.set(pending.order.mint, (pendingCountByMint.get(pending.order.mint) ?? 0) + 1);
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        const position = open.get(fill.mint);
        if (position !== undefined && fill.side === 'buy') position.didFill = true;
      }
    }

    const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const snapshotCurve = (mint: Pubkey) => {
      const mark = markByMint.get(mint);
      if (mark !== undefined) {
        return { vq: BigInt(mark.virtual_quote_reserves), vt: BigInt(mark.virtual_token_reserves), rq: Number(mark.real_quote_reserves) / 1e9 };
      }
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves, rq: Number(curve.real_quote_reserves) / 1e9 };
    };
    const markedValueSol = (mint: Pubkey): number | null => {
      const position = state.positions.get(mint);
      const curve = snapshotCurve(mint);
      if (position === undefined || curve === null) return null;
      return Number(sellProceedsLamports(position.token_amount, curve.vq, curve.vt) - state.txFeeLamports()) / 1e9;
    };

    // Equity + drawdown guard (cash + marked position values).
    let equitySol = Number(state.cash) / 1e9;
    for (const mint of state.positions.keys()) {
      const value = markedValueSol(mint);
      if (value !== null) equitySol += value;
    }
    const peakHolder = bot as unknown as { _equityPeak: number };
    if (equitySol > peakHolder._equityPeak) peakHolder._equityPeak = equitySol;
    const entriesHalted = equitySol < peakHolder._equityPeak * (1 - CFG.drawdownHaltPct);

    // ---- Exits first. ----
    for (const [mint, position] of open) {
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (held === undefined) {
        if (!pendingCountByMint.has(mint)) {
          open.delete(mint);
          const book = books.get(mint);
          if (book !== undefined && position.didFill) book.lastExitSlot = slotNow;
          else if (book !== undefined) book.entryCount = Math.max(0, book.entryCount - 1);
        }
        continue;
      }
      position.didFill = true;
      if (curve === undefined || curve.complete) continue;
      const value = markedValueSol(mint);
      if (value === null) continue;
      const cost = Number(held.cost_lamports) / 1e9;
      if (value > position.peakSolValue) position.peakSolValue = value;
      const book = books.get(mint);
      let shouldExit = position.isExiting;
      if (!shouldExit && value >= cost * (1 + CFG.takeProfitPct)) shouldExit = true;
      if (!shouldExit && value <= cost * (1 - CFG.stopLossPct)) shouldExit = true;
      if (!shouldExit && position.peakSolValue >= cost * (1 + CFG.trailingArmPct) && value <= position.peakSolValue * (1 - CFG.trailingDropPct)) shouldExit = true;
      if (!shouldExit && slotNow - position.openedAtSlot >= CFG.maxHoldSlots) shouldExit = true;
      if (!shouldExit && book !== undefined && slotNow - book.lastSeenTradeSlot >= CFG.staleTradeSlots) shouldExit = true;
      if (!shouldExit && largeSells.has(mint)) shouldExit = true;
      if (!shouldExit && book !== undefined) {
        if (lastThirtyNetSol(book.trades) < CFG.dumpNetFlowSol) shouldExit = true;
      }
      if (!shouldExit) continue;
      position.isExiting = true;
      let sellPending = false;
      for (const pending of state.pending.values()) if (pending.order.mint === mint && pending.order.side === 'sell') sellPending = true;
      if (sellPending) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
    }

    // ---- Entries and pyramid adds. ----
    let freeSol = Number(state.freeCashLamports()) / 1e9;
    let deployedSol = 0;
    for (const [, position] of open) deployedSol += position.investedSol;
    let freePositionSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    for (const mint of seenMints) {
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingCountByMint.has(mint)) continue;
      const book = books.get(mint)!;
      const position = open.get(mint);
      const snapshot = snapshotCurve(mint);
      if (snapshot === null) continue;
      const price = Number(snapshot.vq) / Number(snapshot.vt);

      if (position !== undefined) {
        // Pyramid: next rung unlocked by real SOL, price above last buy, position above water.
        if (position.isExiting || !position.didFill || position.rungsUsed >= CFG.pyramidRungs.length) continue;
        if (snapshot.rq < CFG.pyramidRungs[position.rungsUsed]!) continue;
        if (price < position.lastEntryPrice) continue;
        const value = markedValueSol(mint);
        const held = state.positions.get(mint);
        if (value === null || held === undefined) continue;
        if (value < Number(held.cost_lamports) / 1e9) continue;
        if (position.investedSol >= CFG.maxPerCoinSol - 0.001) continue;
        if (deployedSol + CFG.pyramidTrancheSol > CFG.maxTotalExposureSol) continue;
        let amount = Math.min(CFG.pyramidTrancheSol, CFG.maxPerCoinSol - position.investedSol, Number(state.maxBuyLamports(mint)) / 1e9);
        if (amount > freeSol - feeSol) amount = freeSol - feeSol;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * 1e9)), max_slippage_bps: CFG.buySlippageBasisPoints });
        position.investedSol += amount;
        position.rungsUsed += 1;
        position.lastEntryPrice = price;
        freeSol -= amount + feeSol;
        deployedSol += amount;
        continue;
      }

      // New entry.
      if (entriesHalted || freePositionSlots <= 0) continue;
      if (book.entryCount >= CFG.maxEntriesPerCoin || slotNow - book.lastExitSlot < CFG.reentryCooldownSlots) continue;
      if (book.crossedAtSlot < 0 || slotNow - book.crossedAtSlot > CFG.crossFreshnessSlots) continue;
      if (snapshot.rq < CFG.entryRealSol || snapshot.rq > CFG.entryRealSolCeiling) continue;
      if (book.creatorSold) continue;
      const trades = book.trades;
      if (trades.length < CFG.flowWindowTrades) continue;
      const window = trades.slice(trades.length - CFG.flowWindowTrades);
      const flow = summariseFlow(window);
      if (flow.buyCount < CFG.flowWindowTrades * CFG.minBuyFraction) continue;
      if (flow.netSol < 0) continue;
      if (flow.distinctBuyers < CFG.minDistinctBuyers) continue;
      if (flow.buySol <= 0 || flow.topBuyerSol > CFG.topBuyerCap * flow.buySol) continue;
      const high = recentHighPrice(trades, slotNow);
      if (high <= 0 || price < high * CFG.nearHighRatio) continue;
      if (deployedSol + CFG.firstTrancheSol > CFG.maxTotalExposureSol) continue;
      let amount = Math.min(CFG.firstTrancheSol, Number(state.maxBuyLamports(mint)) / 1e9);
      if (amount > freeSol - feeSol) amount = freeSol - feeSol;
      if (amount < 0.01) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * 1e9)), max_slippage_bps: CFG.buySlippageBasisPoints });
      open.set(mint, { openedAtSlot: slotNow, peakSolValue: 0, investedSol: amount, rungsUsed: 0, isExiting: false, didFill: false, lastEntryPrice: price });
      book.entryCount++;
      freeSol -= amount + feeSol;
      deployedSol += amount;
      freePositionSlots--;
    }
    return orders;
  },
};

// Per-run mutable state, kept outside onBatch so a fresh run starts clean.
(bot as unknown as { _books: Map<Pubkey, CoinBook> })._books = new Map();
(bot as unknown as { _open: Map<Pubkey, OpenPosition> })._open = new Map();
(bot as unknown as { _equityPeak: number })._equityPeak = 10;

await runBot(bot);
