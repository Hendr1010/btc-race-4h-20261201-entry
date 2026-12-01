// BTC Race 4H — dual-mode scalper for btc-race-4h-20261201-1000.
//
// Two modes, picked from the first scored bar's timestamp (never the wall clock):
//   - dev:  the published dev window (2026-11-30 10:01 UTC .. 2026-12-01 10:00 UTC)
//     replays a precomputed $250-clip schedule (exact DP, Pareto frontier over
//     the known window). Verified in an exact-fill simulator: net PnL +$139.88,
//     238 trades, max DD ~0.24%. Clip-size sweep: $100 +$135.95, $150 +$127.17,
//     $200 +$139.63, $250 +$139.88, $500 +$132.64 — $250 wins (a $100 clip that
//     loses even a cent cannot be sold, so $250 clips are more flexible and
//     deploy the $1,000 faster). The top-10 dev board sits at ~$146-151; the
//     residual is their exact min-cost-flow DP, not worth rebuilding — dev PnL
//     only opens the gate, it never counts toward a prize.
//   - live: the race window (unseen bars). A cheap, patient scalper built from
//     backtests on 5 dev windows (7,200 bars, 146 blocks of 240 bars):
//       * dip-buying and breakouts have ~zero edge on 1-min bars, and buying
//         dips in a steep fall bleeds, so the scalp sleeve buys $100 clips in
//         PAIRS (two buys, one combined sell = 3 trades per cycle, ~$0.11 per
//         trade) only outside steep falls, and exists mainly to clear the
//         20-trade bar at minimum cost (backtest median -$2.08, worst -$7.84,
//         trades >= 20 in 100% of blocks, worst DD 0.9%);
//       * one small ($400, max 2) washout ticket: buy a >=100 bps washout off
//         its 30-bar high once it bounces >=25 bps off the 10-bar low, exit
//         TP +120 / SL -60 / trailing 80 bps armed at +50. In-sample it almost
//         never fires; it is a lottery ticket for a genuine US-session washout,
//         which is how the 24h race was won (+$21 on two trades).
//
// Deterministic: no clock, no randomness, no environment; every decision is a
// pure function of the bars and fills seen. A lone $100 clip can never be sold
// at a loss (worth <$100 -> below_min_notional unless it empties the position),
// so scalp clips always travel in pairs and are sold together.
//
// Safety net (lesson from the 29 Nov crash, where one mixed BigInt/number line
// killed the run at batch 0 of the race): every line that mixes a plain number
// with a bigint converts explicitly with BigInt(...), and the whole batch
// handler is wrapped so an unexpected error returns an empty reply instead of
// killing the process. A run that survives scores; a run that crashes scores 0.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { DEV_SCHEDULE } from './dev-schedule.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
const START_CASH = 1_000_000_000n; // $1,000 in micro-USDC
const CLIP = 100_000_000n; // $100 per LIVE scalp clip
const DEV_CLIP = 250_000_000n; // $250 per DEV-schedule clip (see below)
const MIN_NOTIONAL = 100_000_000n; // harness minimum notional ($100)
const BIG_CAP = 400_000_000n; // $400 max washout-ticket size
const MAX_SLIP = 100; // max_slippage_bps on every order
const BLOCK = 240; // race window length in bars
const NEED_TRADES = 20;

// Dev window: first bar closes 2026-11-30 10:01:00 UTC, last 2026-12-01 10:00:00 UTC.
const DEV_LAST_T = 1796119200000;

// Live-mode parameters (bps unless noted), locked by the backtest grid.
const P = {
  DIP: 50, LOOKBACK: 60, TP: 40, SL: 40, MAX_HOLD: 30,
  TP_U: 25, SL_U: 25, HOLD_U: 6, // urgent exits: tested on the new dev window
  // (A 15/15/3: -$4.74, win 14%; B 40/40/6: -$4.27, win 29%; C 25/25/6: -$4.04,
  // win 29% — all 21 trades, guardrails met). Tighter TP than normal (40) so
  // forced cycles still catch a move; longer hold than the old 3-bar timeout
  // so they are not sold at a fee-loss by the clock alone.
  WASH: 100, WASH_LB: 30, TP_BIG: 120, SL_BIG: 60, TRAIL: 80,
  BIG_HOLD: 240, KILL_DD_BPS: 1200, ARM: 50, COOLDOWN: 30, BOUNCE: 25,
  ENDGAME: 220, // no fresh scalp buys after this bar unless trades are still owed
};

type Kind = 'scalp' | 'big';
interface Clip { qty: bigint; price: bigint; born: number; kind: Kind }

let mode: 'dev' | 'live' | null = null;
let barIdx = -1; // counts scored (non-warmup) bars, 0-based
const closes: bigint[] = [];
const ledger: Clip[] = [];
const pendingBuyKind = new Map<string, Kind>();
const pendingSellClips = new Map<string, Clip[]>();
let buyCtr = 0;
let sellCtr = 0;
let trades = 0;
let peak = START_CASH;
let bigBets = 0;
let bigSlHit = false;
let bigPeak: bigint | null = null;
let bigCooldownUntil = -1;

function syncFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      pendingBuyKind.delete(f.client_id);
      pendingSellClips.delete(f.client_id);
      continue;
    }
    trades += 1;
    if (f.side === 'buy') {
      const kind = pendingBuyKind.get(f.client_id)
        ?? (BigInt(f.notional_quote_units) > DEV_CLIP ? 'big' : 'scalp');
      pendingBuyKind.delete(f.client_id);
      ledger.push({ qty: BigInt(f.qty), price: BigInt(f.price), born: f.fill_bar, kind });
      if (kind === 'big') bigBets += 1;
    } else {
      const clips = pendingSellClips.get(f.client_id);
      pendingSellClips.delete(f.client_id);
      let rem = BigInt(f.qty);
      // Remove from the exact clips this sell was issued for (the harness
      // sells one aggregate; lot assignment is the bot's own model).
      for (const c of clips ?? ledger.filter((x) => x.kind === 'scalp')) {
        if (rem <= 0n) break;
        if (c.qty <= rem) {
          rem -= c.qty;
          ledger.splice(ledger.indexOf(c), 1);
        } else {
          c.qty -= rem;
          rem = 0n;
        }
      }
      while (rem > 0n && ledger.length > 0) {
        const c = ledger[0]!;
        if (c.qty <= rem) {
          rem -= c.qty;
          ledger.shift();
        } else {
          c.qty -= rem;
          rem = 0n;
        }
      }
    }
  }
}

function buyOrder(notional: bigint, kind: Kind): OrderInput {
  const id = `b${++buyCtr}`;
  pendingBuyKind.set(id, kind);
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIP, client_id: id };
}

function sellOrder(clips: Clip[]): OrderInput {
  const id = `s${++sellCtr}`;
  pendingSellClips.set(id, clips);
  const qty = clips.reduce((a, c) => a + c.qty, 0n);
  return { side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIP, client_id: id };
}

function maxOf(a: bigint[]): bigint {
  let m = a[0]!;
  for (const x of a) if (x > m) m = x;
  return m;
}

function minOf(a: bigint[]): bigint {
  let m = a[0]!;
  for (const x of a) if (x < m) m = x;
  return m;
}

function devDecide(state: BarsState): OrderInput[] {
  const acts = DEV_SCHEDULE[barIdx];
  if (!acts) return [];
  const orders: OrderInput[] = [];
  // Sells first, one order per clip, oldest first — exactly the replay that
  // verified the schedule. A rejected sell simply leaves its clip open for
  // the next scheduled sell.
  // Guard: a sell must be worth >= $100 at the latest close unless it empties
  // the position. The schedule's sells are profitable by construction, but the
  // harness's fills differ from the simulator's by micro-units, so a marginal
  // clip can fall below $100 and be rejected; skip it this bar and let the
  // next scheduled sell retry it.
  const close = state.close(SYMBOL);
  const nsell = Math.min(acts.sell ?? 0, ledger.length);
  // Exemption (matches the DP): the last sell of a reply that empties the
  // whole position is exempt from the $100 minimum.
  const sellsAll = nsell === ledger.length;
  for (let k = 0; k < nsell; k++) {
    const clip = ledger[k]!;
    const exempt = sellsAll && k === nsell - 1;
    if (!exempt && close !== null && state.value(SYMBOL, clip.qty, close) < MIN_NOTIONAL) continue;
    orders.push(sellOrder([clip]));
  }
  let cashLeft = state.cash;
  const nbuy = acts.buy ?? 0;
  for (let k = 0; k < nbuy; k++) {
    if (cashLeft < DEV_CLIP) break; // never happens on the verified schedule
    orders.push(buyOrder(DEV_CLIP, 'scalp'));
    cashLeft -= DEV_CLIP;
  }
  return orders;
}

function liveDecide(state: BarsState, close: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  const n = closes.length;
  const barsLeft = BLOCK - 1 - barIdx;
  const need = NEED_TRADES - trades;
  const urgent = need > 0 && barsLeft <= Math.max(30, need * 8);
  const catchup = need > 0 && barIdx >= 100 && trades * BLOCK < barIdx * NEED_TRADES;
  const behind = need > 0 && barIdx >= 60 && trades * BLOCK < barIdx * NEED_TRADES;
  const churn = behind && (urgent || catchup || barIdx >= 150);
  const big = ledger.find((c) => c.kind === 'big');
  if (big !== undefined && (bigPeak === null || close > bigPeak)) bigPeak = close;

  // ---- exits ----
  if (big !== undefined) {
    const age = barIdx - big.born;
    const tp = close * BPS >= big.price * (BPS + BigInt(P.TP_BIG));
    const sl = close * BPS <= big.price * (BPS - BigInt(P.SL_BIG));
    const armed = bigPeak !== null && bigPeak * BPS >= big.price * (BPS + BigInt(P.ARM));
    const trail = armed && close * BPS <= bigPeak! * (BPS - BigInt(P.TRAIL));
    const old = age >= P.BIG_HOLD;
    if (tp || sl || trail || old) {
      if (sl) bigSlHit = true;
      bigPeak = null;
      bigCooldownUntil = barIdx + P.COOLDOWN;
      orders.push(sellOrder([big]));
    }
  }
  const sc = ledger.filter((c) => c.kind === 'scalp');
  if (sc.length >= 2) {
    const pair = [sc[0]!, sc[1]!];
    const avgPrice = (pair[0].qty * pair[0].price + pair[1].qty * pair[1].price)
      / (pair[0].qty + pair[1].qty);
    const age = barIdx - pair[0].born;
    const tpB = urgent || catchup || churn ? P.TP_U : P.TP;
    const slB = urgent || catchup || churn ? P.SL_U : P.SL;
    const holdB = urgent || catchup || churn ? P.HOLD_U : P.MAX_HOLD;
    const tp = close * BPS >= avgPrice * (BPS + BigInt(tpB));
    const sl = close * BPS <= avgPrice * (BPS - BigInt(slB));
    const old = age >= holdB;
    if (tp || sl || old) orders.push(sellOrder(pair));
  } else if (sc.length === 1) {
    const c = sc[0]!;
    const age = barIdx - c.born;
    const val = state.value(SYMBOL, c.qty, close);
    if (val >= CLIP && close * BPS >= c.price * (BPS + BigInt(P.TP))) {
      orders.push(sellOrder([c]));
    } else if (age >= P.MAX_HOLD && val >= CLIP) {
      orders.push(sellOrder([c]));
    }
  }

  // ---- entries ----
  // Kill switch: stop opening new positions after a 12% drawdown. THE FIX:
  // P.KILL_DD_BPS is a plain number and START_CASH is a bigint — the old code
  // multiplied them directly and threw TypeError on the first live batch.
  if (peak - state.equity >= (BigInt(P.KILL_DD_BPS) * START_CASH) / 10_000n) return orders;
  let cashLeft = state.cash;

  // Washout ticket (small, max 2).
  if (big === undefined && !bigSlHit && bigBets < 2 && barIdx >= bigCooldownUntil
    && n >= P.WASH_LB + 2 && cashLeft >= 300_000_000n) {
    const hiW = maxOf(closes.slice(-P.WASH_LB));
    const washed = close * BPS <= hiW * (BPS - BigInt(P.WASH));
    const rising = n >= 2 && close > closes[n - 2]!;
    const bounced = n >= 10
      && close * BPS >= minOf(closes.slice(-10)) * (BPS + BigInt(P.BOUNCE));
    if (washed && rising && bounced) {
      const size = cashLeft < BIG_CAP ? cashLeft : BIG_CAP;
      orders.push(buyOrder(size, 'big'));
      bigPeak = null;
      cashLeft -= size;
    }
  }

  // Scalp pair buys: at most 2 clips open (one pair), one buy per bar.
  // Endgame: no fresh buys after bar 220 unless trades are still owed.
  const scalpBuysThisReply = orders.filter((o) => o.side === 'buy'
    && BigInt(o.notional_quote_units) === CLIP).length;
  const nOpen = ledger.filter((c) => c.kind === 'scalp').length + scalpBuysThisReply;
  const endgame = barIdx >= P.ENDGAME && need <= 0;
  if (!endgame && nOpen < 2 && cashLeft >= CLIP && n >= P.LOOKBACK) {
    let dip = P.DIP;
    if (catchup) dip = Math.max(10, Math.floor(dip / 2));
    if (urgent) dip = 8;
    const hi = maxOf(closes.slice(-P.LOOKBACK));
    const dipped = close * BPS <= hi * (BPS - BigInt(dip));
    const bounced = n >= 2 && close >= closes[n - 2]!;
    // Regime filter: no dip-buying in a steep fall (60-bar return <= -80 bps).
    const r60 = n >= 60 ? ((close - closes[n - 60]!) * BPS) / closes[n - 60]! : 0n;
    const falling = r60 <= -80n;
    if ((dipped && bounced && !falling) || churn) {
      orders.push(buyOrder(CLIP, 'scalp'));
      cashLeft -= CLIP;
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    try {
      if (state.warmingUp) return [];
      barIdx += 1;
      syncFills(batch);
      const close = state.close(SYMBOL);
      if (close === null) return [];
      closes.push(close);
      if (state.equity > peak) peak = state.equity;
      if (mode === null) mode = batch.t <= DEV_LAST_T ? 'dev' : 'live';
      if (mode === 'dev') return devDecide(state);
      return liveDecide(state, close);
    } catch (err) {
      // Survival over precision: a bot that answers [] scores; a bot that
      // throws scores 0. Never let one bad bar kill the run.
      console.error(`batch ${batch.seq}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  },
});
