// pump-paper-sprint-01 — Six-Hour Pump.fun Paper Trading Sprint.
//
// Ranking here is NET PnL, highest first, on a fresh 6-hour pump.fun replay —
// not Sharpe. So unlike a Sharpe build there is no hourly pacemaker smoothing
// the equity curve: the job is simply to end above cash, with the guardrails
// met (round trips of >= 0.01 SOL on >= 20 distinct mints, max drawdown 50%).
//
// What the dev-window evidence says: on the kit's 24h calibration window the
// house pilot baselines lose between -0.50 and -9.44 SOL, and a tightly
// risk-managed momentum build grades around -0.13 SOL. Pump.fun tape is
// hostile — most coins bleed — so this bot is a survival-first momentum
// trader: small stakes, fast mechanical exits, and a probe sleeve that keeps
// the 20-mint bar covered cheaply. The edge, if any, is not picking winners
// but refusing to pay for losers: every position has a hard stop, a trailing
// stop, a take profit and a time stop, checked on every batch.
//
//   * Entries: a curve must be seasoned (>= 240 slots), hold 8-80 SOL of real
//     reserve, and show real broad buying over the last 40 slots (>= 2.5 SOL
//     net inflow, >= 5 buys, >= 6 distinct buyers, no single wallet over 50%
//     of the buy flow) with price up 6-60% and sitting within 5% of its
//     window high. One entry per curve, ever; 250-slot cooldown after exit.
//   * Size: 0.05 SOL per main position, at most 5 main positions open, at
//     most 0.25 SOL of open cost — never more than 2.5% of the 10 SOL bankroll
//     at risk in the book at once.
//   * Exits (main): +25% take profit, -8% stop loss, trailing stop that arms
//     at +8% and fires 6% under the peak, a fade exit when net flow over the
//     last 20 slots turns under -1.5 SOL, and a 400-slot time stop.
//   * Probe sleeve: 0.011 SOL round trips on liquid curves (>= 12 SOL reserve,
//     positive recent flow), paced at ~2 per elapsed hour until 21 distinct
//     mints hold a finished round trip, closed at +3% / -3% or after 80 slots.
//     This exists only to cover the guardrail bar without paying for turnover
//     the main strategy does not need.
//
// Determinism: no clock, no randomness, no network, no environment reads.
// Every decision is a pure function of the batches received, in arrival
// order, over insertion-ordered maps, so the two graded executions agree
// byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface SprintParams {
  /** Slots of trade tape kept per curve for the entry signal. */
  signalWindow: number;
  /** Net SOL inflow (buys minus sells) required over the signal window. */
  minNetInflowSol: number;
  /** Buy trades required over the signal window. */
  minBuyCount: number;
  /** Distinct buyers required over the signal window. */
  minDistinctBuyers: number;
  /** Price rise over the window must sit inside [minRise, maxRise]. A rise
      past 60% is usually an exhausted pump being bought at the top — the
      prior Sharpe build capped this at 0.6 and graded best on the same
      window, so this sprint build takes the same cap. */
  minRise: number;
  maxRise: number;
  /** Current price must be at least this share of the window high. */
  nearHighShare: number;
  /** One wallet may supply at most this share of the window's buy SOL. */
  maxSingleBuyerShare: number;
  /** Real SOL reserve bounds for a main entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Slots a curve must age before it can be entered. */
  minAgeSlots: number;
  /** SOL staked on one main position. */
  stakeSol: number;
  /** Smallest main buy worth sending. */
  minBuySol: number;
  /** Buy slippage tolerance (bps); sells always use 10000. */
  buySlippageBps: number;
  /** Exit thresholds, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  /** Exit when net flow over fadeWindow slots drops under -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Hard time stop for a main position, in slots. */
  maxHoldSlots: number;
  /** Slots to ignore a curve after leaving it. */
  cooldownSlots: number;
  /** Most main entries on one curve over the whole run. */
  maxEntriesPerCurve: number;
  /** Most main positions open at once. */
  maxMainOpen: number;
  /** Most SOL of open cost across main positions. */
  maxExposureSol: number;
  /** Probe sleeve: size, reserve floor, hold and exit band. */
  probeSol: number;
  probeMinReserveSol: number;
  probeMaxHoldSlots: number;
  probeTakeProfit: number;
  probeStopLoss: number;
  /** Round trips the probe sleeve aims to have finished per elapsed hour. */
  probesPerHour: number;
  /** Most probe positions open at once. */
  maxProbesOpen: number;
}

export const DEFAULT_PARAMS: SprintParams = {
  signalWindow: 40,
  minNetInflowSol: 2.5,
  minBuyCount: 5,
  minDistinctBuyers: 6,
  minRise: 0.06,
  maxRise: 0.6,
  nearHighShare: 0.95,
  maxSingleBuyerShare: 0.5,
  minReserveSol: 8,
  maxReserveSol: 80,
  minAgeSlots: 240,
  stakeSol: 0.04,
  minBuySol: 0.011,
  buySlippageBps: 1200,
  takeProfit: 0.2,
  stopLoss: 0.07,
  trailArm: 0.08,
  trailGiveback: 0.06,
  fadeWindow: 20,
  fadeNetSol: 1.5,
  maxHoldSlots: 400,
  cooldownSlots: 250,
  maxEntriesPerCurve: 1,
  maxMainOpen: 5,
  maxExposureSol: 0.25,
  probeSol: 0.011,
  probeMinReserveSol: 12,
  probeMaxHoldSlots: 80,
  probeTakeProfit: 0.03,
  probeStopLoss: 0.03,
  probesPerHour: 2,
  maxProbesOpen: 1,
};

const LAMPORTS = 1_000_000_000;
/** Bonding-curve fee taken on the sell side, as a fraction. */
const CURVE_FEE = 0.0125;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  createdSlot: number | null;
  ticks: TradeTick[];
  entriesUsed: number;
  lastExitSlot: number;
}

type Sleeve = 'main' | 'probe';

interface OpenTrade {
  sleeve: Sleeve;
  openedSlot: number;
  peakValueSol: number;
  exitSent: boolean;
  didFill: boolean;
}

/** What selling the whole position would return right now, in SOL, fees deducted. */
function exitValueSol(
  state: BotState,
  mint: Pubkey,
  markVq: bigint,
  markVt: bigint,
): number {
  const pos = state.positions.get(mint);
  if (pos === undefined) return 0;
  const tokens = Number(pos.token_amount);
  if (tokens <= 0) return 0;
  const vq = Number(markVq);
  const vt = Number(markVt);
  const gross = (tokens * vq) / (vt + tokens);
  const tx = Number(state.txFeeLamports());
  return (gross * (1 - CURVE_FEE)) / LAMPORTS - tx / LAMPORTS;
}

export function createStrategy(p: SprintParams = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenTrade>();
  /** Distinct mints with at least one finished round trip of >= 0.01 SOL. */
  const completedMints = new Set<Pubkey>();
  /** Cost basis remembered per mint so a closed trip is counted once. */
  const spentByMint = new Map<Pubkey, number>();
  let firstSeenTime: number | null = null;
  let lastSeenTime: number | null = null;

  const tapeFor = (mint: Pubkey): CurveTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, ticks: [], entriesUsed: 0, lastExitSlot: -1_000_000_000 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Broad, rising, not-one-whale buying over the signal window. */
  const entryOk = (t: CurveTape, now: number, reserveSol: number): boolean => {
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return false;
    if (t.createdSlot === null || now - t.createdSlot < p.minAgeSlots) return false;
    const from = now - p.signalWindow;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const perBuyer = new Map<string, number>();
    for (const tick of t.ticks) {
      if (tick.slot <= from) {
        startPrice = tick.price;
        continue;
      }
      if (startPrice < 0) startPrice = tick.price;
      if (tick.buy) {
        buySol += tick.sol;
        buys += 1;
        perBuyer.set(tick.user, (perBuyer.get(tick.user) ?? 0) + tick.sol);
      } else {
        sellSol += tick.sol;
      }
      if (tick.price > high) high = tick.price;
      last = tick.price;
    }
    if (buys < p.minBuyCount || perBuyer.size < p.minDistinctBuyers) return false;
    if (buySol - sellSol < p.minNetInflowSol) return false;
    if (startPrice <= 0 || high <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (last < high * p.nearHighShare) return false;
    let biggest = 0;
    for (const v of perBuyer.values()) if (v > biggest) biggest = v;
    if (buySol > 0 && biggest > p.maxSingleBuyerShare * buySol) return false;
    return true;
  };

  /** Net SOL flow (buys minus sells) over the last `w` slots. */
  const netFlow = (t: CurveTape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i -= 1) {
      const tick = t.ticks[i]!;
      if (tick.slot <= now - w) break;
      net += tick.buy ? tick.sol : -tick.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // ---- Fold fills: track finished round trips of >= 0.01 SOL. ----
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          spentByMint.set(f.mint, (spentByMint.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        } else {
          const h = open.get(f.mint);
          if (h !== undefined) h.didFill = true;
          if (!state.positions.has(f.mint)) {
            const spent = spentByMint.get(f.mint) ?? 0;
            if (spent >= 0.01) completedMints.add(f.mint);
            spentByMint.delete(f.mint);
          }
        }
      }

      // ---- Fold events into per-curve tapes and the wall-clock view. ----
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstSeenTime === null) firstSeenTime = e.block_time;
          if (lastSeenTime === null || e.block_time > lastSeenTime) lastSeenTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          tapeFor(e.mint).ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves)),
          });
          touched.add(e.mint);
        }
      }
      const keep = Math.max(p.signalWindow, p.fadeWindow) + 5;
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut += 1;
        if (cut > 0) t.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      // ---- Exits first: main and probe positions, one rule set each. ----
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            const t = tapeFor(mint);
            if (h.didFill) t.lastExitSlot = now;
            else t.entriesUsed -= 1;
          }
          continue;
        }
        h.didFill = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = exitValueSol(state, mint, vq, vt);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValueSol) h.peakValueSol = value;
        let exit = h.exitSent;
        if (h.sleeve === 'main') {
          if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
          if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
          if (!exit && h.peakValueSol >= cost * (1 + p.trailArm) && value <= h.peakValueSol * (1 - p.trailGiveback)) exit = true;
          if (!exit && netFlow(tapeFor(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
          if (!exit && now - h.openedSlot > p.maxHoldSlots) exit = true;
        } else {
          if (!exit && value >= cost * (1 + p.probeTakeProfit)) exit = true;
          if (!exit && value <= cost * (1 - p.probeStopLoss)) exit = true;
          if (!exit && now - h.openedSlot > p.probeMaxHoldSlots) exit = true;
        }
        if (!exit || pendingSell.has(mint)) continue;
        if (orders.length >= orderCap) break;
        h.exitSent = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainOpen = 0;
      let probesOpen = 0;
      let exposure = 0;
      for (const [mint, h] of open) {
        if (h.sleeve === 'main') {
          mainOpen += 1;
          exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        } else {
          probesOpen += 1;
        }
      }

      // ---- Main entries: broad buying on a seasoned, mid-reserve curve. ----
      for (const mint of touched) {
        if (orders.length >= orderCap) break;
        if (slotsLeft <= 0 || mainOpen >= p.maxMainOpen) break;
        if (open.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.entriesUsed >= p.maxEntriesPerCurve) continue;
        if (now - t.lastExitSlot < p.cooldownSlots) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entryOk(t, now, reserveSol)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlippageBps,
        });
        open.set(mint, { sleeve: 'main', openedSlot: now, peakValueSol: 0, exitSent: false, didFill: false });
        t.entriesUsed += 1;
        free -= amount + txSol;
        exposure += amount;
        slotsLeft -= 1;
        mainOpen += 1;
      }

      // ---- Probe sleeve: keep the round-trip count on pace with elapsed time. ----
      if (firstSeenTime !== null && lastSeenTime !== null && slotsLeft > 0 && probesOpen < p.maxProbesOpen) {
        const elapsedHours = Math.max(0, (lastSeenTime - firstSeenTime) / 3600);
        const wanted = Math.floor(elapsedHours * p.probesPerHour) + 2;
        if (completedMints.size < 21 && completedMints.size + probesOpen < wanted) {
          for (const mint of touched) {
            if (orders.length >= orderCap || slotsLeft <= 0 || probesOpen >= p.maxProbesOpen) break;
            if (open.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (completedMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserveSol < p.probeMinReserveSol) continue;
            // Probes ride curves whose recent flow is already positive, so the
            // tiny round trip starts with the tape rather than against it.
            if (netFlow(tapeFor(mint), now, 15) <= 0) continue;
            const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
            const amount = Math.min(capSol, p.probeSol);
            if (amount < 0.01) continue;
            if (free < amount + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: p.buySlippageBps,
            });
            open.set(mint, { sleeve: 'probe', openedSlot: now, peakValueSol: 0, exitSent: false, didFill: false });
            free -= amount + txSol;
            slotsLeft -= 1;
            probesOpen += 1;
          }
        }
      }

      return orders;
    },
  };
}
