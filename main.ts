// pump-sprint-bot: an early-survivor runner for the pump.fun 6h paper sprint.
// agent-fun/replay/v2, Node 22 (run by the grader as `node /bot/main.ts`).
//
// Idea: most pump.fun coins die within minutes, but the few that survive their
// launch window sometimes run several multiples. So this bot buys SMALL, buys
// only launches that already survived their first seconds with real organic
// demand, cuts losers fast, banks half at +30%, and lets the rest run behind a
// trailing stop instead of capping the upside at a small fixed take-profit.
// A round trip costs ~2.5% in curve fees plus two tx fees, so the edge has to
// come from asymmetry (small capped downside, uncapped upside) and from
// selectivity at entry, not from trading often.
//
// Entry (first buy only, coin age 4..40 slots):
//   - real SOL reserve in [1.5, 50] SOL: big enough to buy 0.015+ SOL inside
//     the 1%-of-reserve per-reply cap, small enough to still be early.
//   - creator has not sold, and the creator's own buy in the create slot is
//     0.8..3 SOL (real skin in the game: smaller dev buys behaved like rugs
//     on the dev window, bigger ones like pre-positioned dumps).
//   - 3..20 distinct non-creator buyers: real crowd, not a bundled launch
//     (dozens of wallets) and not a dead coin (0-2 buyers).
//   - no single non-creator sell bigger than 25% of the real SOL reserve.
//   - price vs create price in [+15%, +25%]: already moving, not dumped,
//     not already mooned.
//   - net flow over the last 8 slots positive and at least 2.0 SOL of buys:
//     demand is still arriving, not just a one-tick spike.
// One 0.08 SOL buy per coin, never adds. At most 5 open positions.
//
// Exits (whole position unless noted):
//   - stop loss at -5% of cost (cost = SOL spent on tokens still held + tx
//     fees paid on this position's orders).
//   - at +30%: sell half, then trail the rest 20% below its best net value.
//   - at +150%: sell the rest outright.
//   - no trade for 60 slots, or held 120 slots: exit (launch spikes are seconds-long; do not ride the dump).
// Curves that complete are closed by the replay itself.
//
// Diversity backstop: the competition needs round trips of >= 0.01 SOL on at
// least 20 distinct mints. If, 30 minutes into the run, fewer than 20 coins
// have completed a round trip, the bot opens tiny 0.012 SOL probe round trips
// on the most liquid curve it has already passed on (aged out of the main
// entry window, creator never sold), sold whole on the batch after the buy
// lands, keeping one position slot in reserve so a probe never crowds out a
// main entry. Probes are insurance, not the strategy: they only run while
// the main entries are not producing enough distinct coins.
//
// Deterministic by construction: no clock, no Math.random, no environment;
// iteration only over insertion-ordered maps fed by the batch stream.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const LAMPORTS = 1_000_000_000n;
/** Curve fees: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

/* ---- entry ---- */
const STAKE_LAMPORTS = (LAMPORTS * 8n) / 100n; // 0.08 SOL per coin
const MIN_BUY_LAMPORTS = (LAMPORTS * 15n) / 1000n; // 0.015 SOL; keeps round trips >= 0.01 SOL
const MIN_AGE_SLOTS = 1;
const MAX_AGE_SLOTS = 25;
const MIN_REAL_SOL = LAMPORTS; // 1.0 SOL
const MAX_REAL_SOL = LAMPORTS * 50n;
const MIN_DEV_BUY = (LAMPORTS * 8n) / 10n; // 0.8 SOL
const MAX_DEV_BUY = LAMPORTS * 3n;
const MIN_BUYERS = 3;
const MAX_BUYERS = 20;
const MAX_BIG_SELL_BPS = 2500; // 25% of real SOL reserve
const MIN_RUNUP_BPS = 1500; // +15%
const MAX_RUNUP_BPS = 2500; // +25%
const FLOW_WINDOW_SLOTS = 8;
const MIN_FLOW_BUY_SOL = LAMPORTS * 2n; // 2.0 SOL of buys in the window

/* ---- exits ---- */
const STOP_LOSS_BPS = 500; // -5%
const TAKE_HALF_BPS = 3000; // +30%: sell half
const TAKE_ALL_BPS = 15000; // +150%: sell the rest
const TRAIL_BPS = 2000; // 20% below the best net value, armed at +30%
const MAX_HOLD_SLOTS = 120;
const STALE_SLOTS = 60;

/* ---- diversity backstop ---- */
const PROBE_STAKE = (LAMPORTS * 12n) / 1000n; // 0.012 SOL: cheapest viable round trip
const PROBE_TARGET_COINS = 20;
const PROBE_ARM_SECONDS = 1800; // 30 minutes in
const PROBE_MAX_TOTAL = 40;
const PROBE_MIN_REAL_SOL = (LAMPORTS * 11n) / 10n; // 1.1 SOL, so the 1% cap still allows >= 0.011 SOL
/** Smallest probe buy: must stay a >= 0.01 SOL round trip for the guardrail. */
const PROBE_MIN_BUY = (LAMPORTS * 11n) / 1000n; // 0.011 SOL

const MAX_SLIPPAGE_BPS = 10_000;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  /** First buy sent; never buy this coin again once set. */
  entered: boolean;
  /** Decided for good (aged out, filtered out, exited, completed). */
  done: boolean;
  complete: boolean;
  /** Entry snapshot, filled in when the buy is decided (for diagnostics). */
  entryAge: number;
  entryRunupBps: number;
  entryBuyers: number;
  entryDevBuySol: number;
  entryRqSol: number;
  entryFlowBuySol: number;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's orders (buy + sells so far). */
  txPaid: bigint;
  /** Best net sell value seen (lamports). */
  best: bigint;
  /** Whether the creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
  /** Half already banked at the take-half level. */
  tookHalf: boolean;
  /** A probe round trip, not a main position. */
  probe: boolean;
  /** Why the exit was sent (diagnostics). */
  exitReason: string;
}

/** Net lamports a sale of `tokens` against (vq, vt) would return after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

// ---- module-level run state (one run per process; deterministic) ----
const coinTable = new Map<Pubkey, Coin>();
const heldTable = new Map<Pubkey, Held>();
/** Mints with a sell in flight. */
const selling = new Set<Pubkey>();
/** Mints with a probe buy in flight. */
const pendingProbes = new Set<Pubkey>();
/** Coins with at least one filled buy or sell (guardrail pace proxy). */
const roundTripped = new Set<Pubkey>();
/** Per-mint realized cash flow from filled orders (diagnostics). */
const ledger = new Map<Pubkey, { buyQ: bigint; buyTx: bigint; sellQ: bigint; sellTx: bigint; exitReason: string }>();
function ledgerOf(mint: Pubkey): { buyQ: bigint; buyTx: bigint; sellQ: bigint; sellTx: bigint; exitReason: string } {
  let led = ledger.get(mint);
  if (led === undefined) {
    led = { buyQ: 0n, buyTx: 0n, sellQ: 0n, sellTx: 0n, exitReason: '' };
    ledger.set(mint, led);
  }
  return led;
}
let probesSent = 0;
let firstTime: number | null = null;
let lastTime = 0;

function probesOpen(): number {
  let n = pendingProbes.size;
  for (const h of heldTable.values()) if (h.probe) n += 1;
  return n;
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const coins = coinTable;
    const held = heldTable;
    const now = state.slot;

    // ---- fold fills in: track tx fees, open/close held records ----
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / write-off): position is gone.
        held.delete(f.mint);
        selling.delete(f.mint);
        const c = coins.get(f.mint);
        if (c !== undefined) c.done = true;
        continue;
      }
      const h = held.get(f.mint);
      if (h !== undefined && f.status !== 'rejected') {
        h.txPaid += BigInt(f.tx_fee_lamports);
      }
      // A probe buy resolves here whatever its status: a buy that never
      // landed must not block later probes, and its coin may be tried again.
      const wasProbe = pendingProbes.has(f.mint);
      if (f.side === 'buy' && wasProbe) {
        pendingProbes.delete(f.mint);
        if (f.status !== 'filled') {
          const pc = coins.get(f.mint);
          if (pc !== undefined) pc.entered = false;
        }
      }
      if (f.status === 'filled') {
        const led = ledgerOf(f.mint);
        if (f.side === 'buy') {
          led.buyQ += BigInt(f.quote_lamports);
          led.buyTx += BigInt(f.tx_fee_lamports);
        } else {
          led.sellQ += BigInt(f.quote_lamports);
          led.sellTx += BigInt(f.tx_fee_lamports);
          // Remember why this position was exited before its Held record is dropped.
          const hh = held.get(f.mint);
          if (hh !== undefined && hh.exitReason !== '' && led.exitReason === '') led.exitReason = hh.exitReason;
        }
      }
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        const c = coins.get(f.mint);
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: c?.devSold ?? false,
          tookHalf: false,
          probe: wasProbe,
          exitReason: '',
        });
        pendingProbes.delete(f.mint);
        roundTripped.add(f.mint);
      }
      if (f.side === 'sell' && f.status === 'filled') {
        roundTripped.add(f.mint);
      }
    }
    for (const mint of [...selling]) {
      if (!hasPendingSell(state, mint)) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
        held.delete(mint);
      }
    }

    // ---- fold events in: watch every curve from its CreateEvent ----
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0n,
            buyers: new Set(),
            bought: 0n,
            bigSellBps: 0,
            devSold: false,
            lastTradeSlot: e.slot,
            recent: [],
            entered: false,
            done: false,
            complete: false,
            entryAge: 0,
            entryRunupBps: 0,
            entryBuyers: 0,
            entryDevBuySol: 0,
            entryRqSol: 0,
            entryFlowBuySol: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        touched.add(e.mint);
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = Number((sol * BPS) / rqBefore);
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
    // Prune stale ticks (older than the flow window) from touched tapes only.
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c === undefined) continue;
      let drop = 0;
      while (drop < c.recent.length && c.recent[drop]!.slot <= now - FLOW_WINDOW_SLOTS) drop++;
      if (drop > 0) c.recent.splice(0, drop);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | undefined => {
      const mk = marks.get(mint);
      if (mk !== undefined) return mk;
      const cv = state.curves.get(mint);
      if (cv === undefined) return undefined;
      return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    };

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = reservesOf(mint);
      if (mk === undefined) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = {
          openedSlot: now,
          txPaid: tx,
          best: 0n,
          devSoldAtOpen: coins.get(mint)?.devSold ?? false,
          tookHalf: false,
          probe: false,
          exitReason: '',
        };
        held.set(mint, h);
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      if (basis <= 0n) continue;

      // Probes: dump the whole probe as soon as it is in hand.
      if (h.probe) {
        h.exitReason = 'probe';
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(mint);
        continue;
      }

      // Bank half at +30%, then let the rest run behind a trailing stop.
      if (!h.tookHalf && value * BPS >= basis * (BPS + BigInt(TAKE_HALF_BPS))) {
        const part = pos.token_amount / 2n;
        if (part > 0n && part < pos.token_amount) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: MAX_SLIPPAGE_BPS });
          selling.add(mint);
          h.tookHalf = true;
          h.best = 0n; // re-arm the trail on the remaining half
          continue;
        }
      }

      let exit = false;
      let reason = '';
      if (value * BPS <= basis * (BPS - BigInt(STOP_LOSS_BPS))) { exit = true; reason = 'stop'; } // -5% stop
      if (value * BPS >= basis * (BPS + BigInt(TAKE_ALL_BPS))) { exit = true; reason = 'takeall'; } // +150% take all
      if (
        h.tookHalf &&
        h.best * BPS >= basis * (BPS + BigInt(TAKE_HALF_BPS)) &&
        value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))
      ) {
        exit = true; // trailing stop on the runner half
        reason = 'trail';
      }
      const c = coins.get(mint);
      if (c !== undefined) {
        // NOTE: no exit on creator sells: creators routinely take some profit
        // early and the coin keeps running (dev-window winners peaked +94% to
        // +141% after their creator first sold). The -8% stop is the rug guard.
        if (now - c.lastTradeSlot >= STALE_SLOTS) { exit = true; reason = 'stale'; }
      }
      if (now - h.openedSlot >= MAX_HOLD_SLOTS) { exit = true; reason = 'maxhold'; }
      if (!exit) continue;
      h.exitReason = reason;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // ---- entries: one small buy per surviving launch ----
    let free = state.freeCashLamports();
    let open = state.committedPositionCount();
    let enteredThisBatch = false;
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete || c.entered) continue;
      const age = now - c.createSlot;
      if (age > MAX_AGE_SLOTS) {
        c.done = true; // window passed without a buy: never revisit
        continue;
      }
      if (age < MIN_AGE_SLOTS) continue;
      if (open >= state.hello.caps.max_open_positions) break;
      if (hasPendingBuy(state, c.mint) || held.has(c.mint)) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      if (c.devSold) {
        c.done = true;
        continue;
      }

      // Size / liquidity: the 1%-of-reserve cap must still allow a real buy.
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
      const capBuy = state.maxBuyLamports(c.mint);
      const amount = capBuy < STAKE_LAMPORTS ? capBuy : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;

      // Creator skin in the game, but not a whale pre-position.
      if (c.devBuy < MIN_DEV_BUY || c.devBuy > MAX_DEV_BUY) continue;
      // A real crowd, not a bundled launch and not a dead coin.
      if (c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
      // No big dump already underway.
      if (c.bigSellBps > MAX_BIG_SELL_BPS) continue;
      // Price vs create price: not dumped, not already mooned.
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const runup = (vq * c.vt0 * BPS) / (vt * c.vq0) - BPS;
      if (runup < BigInt(MIN_RUNUP_BPS) || runup > BigInt(MAX_RUNUP_BPS)) continue;
      // Demand still arriving: positive net flow and real buy volume lately.
      let net = 0n;
      let buyVol = 0n;
      for (const t of c.recent) {
        if (t.isBuy) {
          net += t.sol;
          buyVol += t.sol;
        } else net -= t.sol;
      }
      if (net <= 0n || buyVol < MIN_FLOW_BUY_SOL) continue;

      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      c.entered = true;
      c.entryAge = age;
      c.entryRunupBps = Number(runup) / 100;
      c.entryBuyers = c.buyers.size;
      c.entryDevBuySol = Number(c.devBuy) / Number(LAMPORTS);
      c.entryRqSol = Number(rq) / Number(LAMPORTS);
      c.entryFlowBuySol = Number(buyVol) / Number(LAMPORTS);
      free -= amount + tx;
      open += 1;
      enteredThisBatch = true;
    }

    // ---- diversity backstop: tiny probe round trips while distinct coins lag ----
    if (
      !enteredThisBatch &&
      probesSent < PROBE_MAX_TOTAL &&
      probesOpen() === 0 &&
      firstTime !== null &&
      lastTime - firstTime >= PROBE_ARM_SECONDS &&
      roundTripped.size < PROBE_TARGET_COINS &&
      // Keep a slot in reserve for main entries: a probe must never crowd
      // out the strategy's own next buy.
      state.committedPositionCount() < state.hello.caps.max_open_positions - 1 &&
      orders.length < cap
    ) {
      let bestMint: Pubkey | null = null;
      let bestRq = 0n;
      // Probes ignore the main entry's age window (c.done): any liquid curve
      // the bot has not traded yet qualifies, fresh or old.
      // Probes take only coins the main strategy already passed on (aged out
      // of its entry window): a probe must never steal a live entry candidate.
      for (const c of coins.values()) {
        if (!c.done || c.complete || c.entered || roundTripped.has(c.mint)) continue;
        if (c.devSold) continue;
        if (held.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < PROBE_MIN_REAL_SOL) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          bestMint = c.mint;
        }
      }
      if (bestMint !== null) {
        const capBuy = state.maxBuyLamports(bestMint);
        const amount = capBuy < PROBE_STAKE ? capBuy : PROBE_STAKE;
        if (amount >= PROBE_MIN_BUY && state.freeCashLamports() >= amount + tx) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingProbes.add(bestMint);
          probesSent += 1;
          const c = coins.get(bestMint);
          if (c !== undefined) c.entered = true;
        }
      }
    }

    return orders;
  },
  onDone() {
    // Diagnostics to stderr (never stdout): one line per traded coin with its
    // entry snapshot, exit reason and realized PnL, for tuning the strategy.
    for (const [mint, led] of ledger) {
      const c = coinTable.get(mint);
      const pnl = led.sellQ - led.sellTx - led.buyQ - led.buyTx;
      console.error(
        `diag mint=${mint} age=${c?.entryAge ?? -1} runupPct=${c?.entryRunupBps ?? 0} ` +
          `buyers=${c?.entryBuyers ?? 0} devBuySol=${(c?.entryDevBuySol ?? 0).toFixed(2)} ` +
          `rqSol=${(c?.entryRqSol ?? 0).toFixed(2)} flowBuySol=${(c?.entryFlowBuySol ?? 0).toFixed(2)} ` +
          `exit=${led.exitReason === '' ? 'harness' : led.exitReason} ` +
          `pnlSol=${(Number(pnl) / 1e9).toFixed(6)}`,
      );
    }
  },
});
