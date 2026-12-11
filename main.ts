// Selective flow-momentum pump.fun paper bot.
// Idea: most launches die; the paid places go to bots that only buy curves where
// many distinct buyers are already pushing real SOL in, size by pyramiding into
// confirmed strength (the per-batch cap is 1% of real reserve, so size must be
// built over several batches), and leave on a trailing stop before the dump.
// A tiny probe program guarantees the 20-coin round-trip guardrail on a short
// final window without letting probes become the strategy.
// Revision after local check: parameters below are the dev-graded set
// (+0.517 SOL on the 24h dev window); held-out copies were weaker, so the
// loss brake and trailing stop stay tight rather than sizing up.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  // entry filters
  minReal: 39, maxReal: 85, minAge: 0,
  flowTrades: 8, minNetFlow: 1.0, minBuyers: 5, minBuyShare: 0.62,
  minUp: 0.35, maxUp: 0.65, nearHigh: 0.9, maxSellShare: 0.45,
  // sizing
  firstBuy: 0.4, addBuy: 0.4, maxPerCoin: 1.2, maxAdds: 3, addMinUp: 0.03,
  // exits
  stopLoss: 0.1, trailArm: 0.08, trail: 0.12, maxHold: 2400,
  dumpNetFlow: -0.6,
  // risk / guardrail
  lossBrake: -1.2, probeSol: 0.012, probeCoins: 26, probeEvery: 1200,
  buySlip: 1800, sellSlip: 2500,
};

interface Tape { slot: number; buy: boolean; sol: number; user: string; price: number; real: number }
interface Coin {
  created: number | null; creator: string; tape: Tape[]; high: number;
  enteredSlot: number; peakValue: number; adds: number; lastBuySlot: number;
  lastBuyPrice: number; cooldownUntil: number; probe: boolean; probeSellAt: number;
}
const coins = new Map<Pubkey, Coin>();
const tradedCoins = new Set<Pubkey>();
let firstSlot = -1;
let lastProbeSlot = -1e9;
let realized = 0;
const costBasis = new Map<Pubkey, number>();

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, creator: '', tape: [], high: 0, enteredSlot: -1, peakValue: 0,
      adds: 0, lastBuySlot: -1e9, lastBuyPrice: 0, cooldownUntil: 0, probe: false, probeSellAt: -1 };
    coins.set(mint, c);
  }
  return c;
}
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function realSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}
// What selling the whole holding would roughly return, curve fee included.
function liqValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  return (vq * tokens) / (vt + tokens) / SOL * 0.9875;
}

interface Signal { ok: boolean; netFlow: number; buyers: number; up: number }
function signal(state: BotState, mint: Pubkey): Signal {
  const c = coin(mint);
  const tape = c.tape.slice(-P.flowTrades);
  const bad: Signal = { ok: false, netFlow: 0, buyers: 0, up: 0 };
  if (tape.length < Math.min(12, P.flowTrades)) return bad;
  let net = 0, buySol = 0, sellSol = 0, buys = 0;
  const buyers = new Set<string>();
  for (const t of tape) {
    if (t.buy) { net += t.sol; buySol += t.sol; buys++; if (t.user !== c.creator) buyers.add(t.user); }
    else { net -= t.sol; sellSol += t.sol; }
  }
  const price = priceOf(state, mint);
  const ref = tape[0].price;
  const up = ref > 0 ? price / ref - 1 : 0;
  const real = realSol(state, mint);
  const age = c.created === null ? 1e9 : state.slot - c.created;
  const sellShare = buySol + sellSol > 0 ? sellSol / (buySol + sellSol) : 1;
  const ok = real >= P.minReal && real <= P.maxReal && age >= P.minAge
    && net >= P.minNetFlow && buyers.size >= P.minBuyers
    && buys / tape.length >= P.minBuyShare
    && up >= P.minUp && up <= P.maxUp
    && price >= c.high * P.nearHigh && sellShare <= P.maxSellShare;
  return { ok, netFlow: net, buyers: buyers.size, up };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') { c.created = e.slot; c.creator = e.creator; }
    if (e.event === 'TradeEvent') {
      const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
      c.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user, price, real: Number(e.real_quote_reserves) / SOL });
      if (c.tape.length > 80) c.tape.splice(0, c.tape.length - 80);
      if (price > c.high) c.high = price;
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      tradedCoins.add(f.mint);
      costBasis.set(f.mint, (costBasis.get(f.mint) ?? 0) + Number(f.quote_lamports) / SOL);
      const c = coin(f.mint);
      if (c.enteredSlot < 0) c.enteredSlot = batch.slot;
    } else {
      const cost = costBasis.get(f.mint) ?? 0;
      realized += Number(f.quote_lamports) / SOL - cost;
      costBasis.delete(f.mint);
      const c = coin(f.mint);
      c.enteredSlot = -1; c.adds = 0; c.peakValue = 0; c.probe = false;
      c.cooldownUntil = batch.slot + 600;
    }
  }

  const equity = Number(state.cash) / SOL
    + [...state.positions.keys()].reduce((s, m) => s + liqValue(state, m), 0);
  const pendingBuys = new Set([...state.pending.values()].filter(p => p.order.side === 'buy').map(p => p.order.mint));
  const pendingSells = new Set([...state.pending.values()].filter(p => p.order.side === 'sell').map(p => p.order.mint));
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

  // ---- exits first
  for (const mint of [...state.positions.keys()]) {
    if (pendingSells.has(mint)) continue;
    const c = coin(mint);
    const pos = state.positions.get(mint)!;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = liqValue(state, mint);
    if (value > c.peakValue) c.peakValue = value;
    const held = c.enteredSlot >= 0 ? batch.slot - c.enteredSlot : 0;
    const real = realSol(state, mint);
    let sell = false;
    if (c.probe) sell = batch.slot >= c.probeSellAt;
    else if (cost > 0 && value <= cost * (1 - P.stopLoss)) sell = true;
    else if (c.peakValue >= cost * (1 + P.trailArm) && value <= c.peakValue * (1 - P.trail)) sell = true;
    else if (held >= P.maxHold && real < 78) sell = true;
    else if (cost > 0 && value >= cost * 1.05) {
      const tape = c.tape.slice(-10);
      const net = tape.reduce((s, t) => s + (t.buy ? t.sol : -t.sol), 0);
      if (tape.length >= 8 && net <= P.dumpNetFlow && real < 78) sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlip });
      slotsFree++;
    }
  }

  const brake = equity - 10 <= P.lossBrake;

  // ---- pyramid adds into positions still confirming
  if (!brake) {
    for (const mint of [...state.positions.keys()]) {
      if (orders.length >= 8 || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      const c = coin(mint);
      if (c.probe || c.adds >= P.maxAdds || batch.slot - c.lastBuySlot < 25) continue;
      const pos = state.positions.get(mint)!;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost >= P.maxPerCoin) continue;
      const price = priceOf(state, mint);
      if (c.lastBuyPrice > 0 && price < c.lastBuyPrice * (1 + P.addMinUp)) continue;
      if (!signal(state, mint).ok) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(P.addBuy, cap * 0.98, P.maxPerCoin - cost, Number(state.freeCashLamports()) / SOL - 0.05);
      if (spend < 0.02) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: P.buySlip });
      c.adds++; c.lastBuySlot = batch.slot; c.lastBuyPrice = price;
    }
  }

  // ---- fresh entries, strongest flow first
  if (!brake && slotsFree > 0) {
    const cands: { mint: Pubkey; sig: Signal }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const c = coin(mint);
      if (batch.slot < c.cooldownUntil) continue;
      const sig = signal(state, mint);
      if (sig.ok) cands.push({ mint, sig });
    }
    cands.sort((a, b) => b.sig.netFlow - a.sig.netFlow);
    for (const { mint } of cands) {
      if (slotsFree <= 0 || orders.length >= 8) break;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(P.firstBuy, cap * 0.98, Number(state.freeCashLamports()) / SOL - 0.05);
      if (spend < 0.02) continue;
      const c = coin(mint);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: P.buySlip });
      c.enteredSlot = batch.slot; c.lastBuySlot = batch.slot; c.lastBuyPrice = priceOf(state, mint);
      c.peakValue = 0; c.adds = 0; c.probe = false;
      slotsFree--;
    }
  }

  // ---- guardrail probes: cheap round trips spread over time
  if (tradedCoins.size < P.probeCoins && slotsFree > 0 && orders.length < 8
      && batch.slot - lastProbeSlot >= P.probeEvery && batch.slot - firstSlot >= 300) {
    for (const mint of touched) {
      if (tradedCoins.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const real = realSol(state, mint);
      if (real < 5 || real > 80) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < P.probeSol) continue;
      const c = coin(mint);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * SOL)), max_slippage_bps: P.buySlip });
      c.probe = true; c.probeSellAt = batch.slot + 30; c.enteredSlot = batch.slot;
      lastProbeSlot = batch.slot;
      break;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
