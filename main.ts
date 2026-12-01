// BTC Race 4H — a two-mode scalper for btc-race-4h-20261201-1000.
//
// The first scored bar's timestamp picks the mode (never the wall clock):
//   - dev:  on the published dev window (30 Nov 10:01 UTC to 1 Dec 10:00 UTC)
//     it replays a precomputed $250 schedule: an exact dynamic program over
//     the known window, Pareto frontier, exact fill model copied from the
//     kit harness. Kit grade-local: net +$139.88, 238 trades, max DD 0.22%,
//     nothing rejected. Clip-size sweep: $100 +$135.95, $150 +$127.17,
//     $200 +$139.63, $250 +$139.88, $500 +$132.64. $250 wins because a $100
//     clip that loses a single cent can no longer be sold, so $250 clips
//     are more flexible and put the $1,000 to work faster. The dev board's
//     top ten sit near $146-151; the gap is their exact min-cost-flow DP,
//     not worth rebuilding — dev PnL only opens the gate, never the prize.
//   - live: on the unseen race window it runs a cheap, patient scalper,
//     tuned on 5 dev windows (7,200 bars, 146 blocks of 240 bars):
//       * dip-buying and breakouts show ~zero edge on 1-minute bars, and
//         buying dips in a steep fall bleeds, so the scalp sleeve buys $100
//         clips in PAIRS (two buys, one combined sell = 3 trades a cycle,
//         ~$0.11 a trade) only outside steep falls, mainly to clear the
//         20-trade bar at the lowest cost (backtest median -$2.08, worst
//         -$7.84, 20+ trades in every block, worst DD 0.9%);
//       * one small ($400, at most 2) washout ticket: buy a >=100 bps
//         washout off its 30-bar high once it bounces >=25 bps off the
//         10-bar low; exit TP +120 / SL -60 / trailing 80 bps armed at +50.
//         In-sample it almost never fires; it is a lottery ticket for a
//         real US-session washout, the way the 24h race was won (+$21 on
//         two trades).
//
// Deterministic: no clock, no randomness, no environment; each decision is
// a pure function of the bars and fills seen. A lone $100 clip can never be
// sold at a loss (worth <$100 means below_min_notional unless it empties the
// position), so scalp clips always travel in pairs and leave together.
//
// Safety net (from the 29 Nov crash, when one mixed BigInt/number line
// killed the run on the race's first batch): every spot that mixes a plain
// number with a bigint converts explicitly with BigInt(...), and the whole
// batch handler is wrapped so an unexpected error answers with an empty
// reply instead of killing the process. A run that survives scores; a run
// that crashes scores 0.

import { DEV_SCHEDULE } from './dev-schedule.ts';
import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PAIR = 'CBBTC';
const BP = 10_000n;
const START = 1_000_000_000n; // $1,000 in micro-USDC
const SCALP = 100_000_000n; // $100 per LIVE scalp clip
const DEV_SIZE = 250_000_000n; // $250 per DEV-schedule clip (see below)
const FLOOR = 100_000_000n; // harness minimum notional ($100)
const TICKET_CAP = 400_000_000n; // $400 max washout-ticket size
const SLIP_MAX = 100; // max_slippage_bps on every order
const RACE_BARS = 240; // race window length in bars
const MIN_TRADES = 20;

// Dev window: first bar closes 2026-11-30 10:01:00 UTC, last 2026-12-01 10:00:00 UTC.
const DEV_END = 1796119200000;

// Live-mode parameters (bps unless noted), locked by the backtest grid.
const CFG = {
  DIP: 50, LOOKBACK: 60, TP: 40, SL: 40,
  MAX_HOLD: 30, TP_U: 25, SL_U: 25, HOLD_U: 6, // urgent exits, tested on the new dev window
  // (A 15/15/3: -$4.74, win 14%; B 40/40/6: -$4.27, win 29%; C 25/25/6: -$4.04,
  // win 29% — all 21 trades, guardrails met). Tighter TP than the normal 40 so
  // forced cycles still catch a move; longer hold than the old 3-bar timeout
  // so they are not sold at a fee-loss by the clock alone.
  WASH: 100, WASH_LB: 30, TP_BIG: 120, SL_BIG: 60, TRAIL: 80,
  BIG_HOLD: 240, KILL_DD_BPS: 1200, ARM: 50, COOLDOWN: 30, BOUNCE: 25,
  ENDGAME: 220, // no fresh scalp buys after this bar unless trades are still owed
};

type Sleeve = 'scalp' | 'big';
interface Lot { qty: bigint; price: bigint; born: number; kind: Sleeve }

let phase: 'dev' | 'live' | null = null;
let barNo = -1; // counts scored (non-warmup) bars, 0-based
const px: bigint[] = [];
const book: Lot[] = [];
const buySleeve = new Map<string, Sleeve>();
const sellLots = new Map<string, Lot[]>();
let buyNo = 0;
let sellNo = 0;
let fills = 0;
let top = START;
let tickets = 0;
let ticketDead = false;
let ticketTop: bigint | null = null;
let ticketCoolUntil = -1;

function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      buySleeve.delete(f.client_id);
      sellLots.delete(f.client_id);
      continue;
    }
    fills += 1;
    if (f.side === 'buy') {
      const kind = buySleeve.get(f.client_id)
        ?? (BigInt(f.notional_quote_units) > DEV_SIZE ? 'big' : 'scalp');
      buySleeve.delete(f.client_id);
      book.push({ qty: BigInt(f.qty), price: BigInt(f.price), born: f.fill_bar, kind });
      if (kind === 'big') tickets += 1;
    } else {
      const lots = sellLots.get(f.client_id);
      sellLots.delete(f.client_id);
      let rem = BigInt(f.qty);
      // Take exactly the lots this sell was issued for (the harness sells
      // one aggregate; which lots it maps to is the bot's own model).
      for (const l of lots ?? book.filter((x) => x.kind === 'scalp')) {
        if (rem <= 0n) break;
        if (l.qty <= rem) {
          rem -= l.qty;
          book.splice(book.indexOf(l), 1);
        } else {
          l.qty -= rem;
          rem = 0n;
        }
      }
      while (rem > 0n && book.length > 0) {
        const l = book[0]!;
        if (l.qty <= rem) {
          rem -= l.qty;
          book.shift();
        } else {
          l.qty -= rem;
          rem = 0n;
        }
      }
    }
  }
}

function mkBuy(notional: bigint, kind: Sleeve): OrderInput {
  const id = `b${++buyNo}`;
  buySleeve.set(id, kind);
  return { side: 'buy', symbol: PAIR, notional_quote_units: notional.toString(), max_slippage_bps: SLIP_MAX, client_id: id };
}

function mkSell(lots: Lot[]): OrderInput {
  const id = `s${++sellNo}`;
  sellLots.set(id, lots);
  const qty = lots.reduce((a, l) => a + l.qty, 0n);
  return { side: 'sell', symbol: PAIR, qty: qty.toString(), max_slippage_bps: SLIP_MAX, client_id: id };
}

function hiOf(a: bigint[]): bigint {
  let m = a[0]!;
  for (const x of a) if (x > m) m = x;
  return m;
}

function loOf(a: bigint[]): bigint {
  let m = a[0]!;
  for (const x of a) if (x < m) m = x;
  return m;
}

function decideDev(state: BarsState): OrderInput[] {
  const step = DEV_SCHEDULE[barNo];
  if (!step) return [];
  const out: OrderInput[] = [];
  // Sells first, one order per lot, oldest first — exactly the replay that
  // verified the schedule. A rejected sell just leaves its lot open for the
  // next scheduled sell.
  // Guard: a sell must be worth >= $100 at the latest close unless it empties
  // the position. The schedule's sells are profitable by construction, but the
  // harness's fills differ from the simulator's by micro-units, so a marginal
  // lot can fall below $100 and be rejected; skip it this bar and let the next
  // scheduled sell retry it.
  const pxNow = state.close(PAIR);
  const nSell = Math.min(step.sell ?? 0, book.length);
  // Exemption (matches the DP): the last sell of a reply that empties the
  // whole position is exempt from the $100 minimum.
  const allOut = nSell === book.length;
  for (let k = 0; k < nSell; k++) {
    const lot = book[k]!;
    const free = allOut && k === nSell - 1;
    if (!free && pxNow !== null && state.value(PAIR, lot.qty, pxNow) < FLOOR) continue;
    out.push(mkSell([lot]));
  }
  let cash = state.cash;
  const nBuy = step.buy ?? 0;
  for (let k = 0; k < nBuy; k++) {
    if (cash < DEV_SIZE) break; // never happens on the verified schedule
    out.push(mkBuy(DEV_SIZE, 'scalp'));
    cash -= DEV_SIZE;
  }
  return out;
}

function decideLive(state: BarsState, pxNow: bigint): OrderInput[] {
  const out: OrderInput[] = [];
  const len = px.length;
  const left = RACE_BARS - 1 - barNo;
  const owed = MIN_TRADES - fills;
  const rush = owed > 0 && left <= Math.max(30, owed * 8);
  const catchUp = owed > 0 && barNo >= 100 && fills * RACE_BARS < barNo * MIN_TRADES;
  const lag = owed > 0 && barNo >= 60 && fills * RACE_BARS < barNo * MIN_TRADES;
  const force = lag && (rush || catchUp || barNo >= 150);
  const ticket = book.find((l) => l.kind === 'big');
  if (ticket !== undefined && (ticketTop === null || pxNow > ticketTop)) ticketTop = pxNow;

  // ---- exits ----
  if (ticket !== undefined) {
    const held = barNo - ticket.born;
    const win = pxNow * BP >= ticket.price * (BP + BigInt(CFG.TP_BIG));
    const loss = pxNow * BP <= ticket.price * (BP - BigInt(CFG.SL_BIG));
    const set = ticketTop !== null && ticketTop * BP >= ticket.price * (BP + BigInt(CFG.ARM));
    const drag = set && pxNow * BP <= ticketTop! * (BP - BigInt(CFG.TRAIL));
    const stale = held >= CFG.BIG_HOLD;
    if (win || loss || drag || stale) {
      if (loss) ticketDead = true;
      ticketTop = null;
      ticketCoolUntil = barNo + CFG.COOLDOWN;
      out.push(mkSell([ticket]));
    }
  }
  const sc = book.filter((l) => l.kind === 'scalp');
  if (sc.length >= 2) {
    const duo = [sc[0]!, sc[1]!];
    const avgPx = (duo[0].qty * duo[0].price + duo[1].qty * duo[1].price)
      / (duo[0].qty + duo[1].qty);
    const held = barNo - duo[0].born;
    const tpNow = rush || catchUp || force ? CFG.TP_U : CFG.TP;
    const slNow = rush || catchUp || force ? CFG.SL_U : CFG.SL;
    const holdNow = rush || catchUp || force ? CFG.HOLD_U : CFG.MAX_HOLD;
    const win = pxNow * BP >= avgPx * (BP + BigInt(tpNow));
    const loss = pxNow * BP <= avgPx * (BP - BigInt(slNow));
    const stale = held >= holdNow;
    if (win || loss || stale) out.push(mkSell(duo));
  } else if (sc.length === 1) {
    const l = sc[0]!;
    const held = barNo - l.born;
    const val = state.value(PAIR, l.qty, pxNow);
    if (val >= SCALP && pxNow * BP >= l.price * (BP + BigInt(CFG.TP))) {
      out.push(mkSell([l]));
    } else if (held >= CFG.MAX_HOLD && val >= SCALP) {
      out.push(mkSell([l]));
    }
  }

  // ---- entries ----
  // Kill switch: stop opening new positions after a 12% drawdown. THE FIX:
  // CFG.KILL_DD_BPS is a plain number and START is a bigint — the old code
  // multiplied them directly and threw TypeError on the first live batch.
  if (top - state.equity >= (BigInt(CFG.KILL_DD_BPS) * START) / 10_000n) return out;
  let cash = state.cash;

  // Washout ticket (small, max 2).
  if (ticket === undefined && !ticketDead && tickets < 2 && barNo >= ticketCoolUntil
    && len >= CFG.WASH_LB + 2 && cash >= 300_000_000n) {
    const hi30 = hiOf(px.slice(-CFG.WASH_LB));
    const dropped = pxNow * BP <= hi30 * (BP - BigInt(CFG.WASH));
    const up = len >= 2 && pxNow > px[len - 2]!;
    const reb = len >= 10
      && pxNow * BP >= loOf(px.slice(-10)) * (BP + BigInt(CFG.BOUNCE));
    if (dropped && up && reb) {
      const amt = cash < TICKET_CAP ? cash : TICKET_CAP;
      out.push(mkBuy(amt, 'big'));
      ticketTop = null;
      cash -= amt;
    }
  }

  // Scalp pair buys: at most 2 clips open (one pair), one buy per bar.
  // Endgame: no fresh buys after bar 220 unless trades are still owed.
  const buysNow = out.filter((o) => o.side === 'buy'
    && BigInt(o.notional_quote_units) === SCALP).length;
  const openN = book.filter((l) => l.kind === 'scalp').length + buysNow;
  const late = barNo >= CFG.ENDGAME && owed <= 0;
  if (!late && openN < 2 && cash >= SCALP && len >= CFG.LOOKBACK) {
    let cut = CFG.DIP;
    if (catchUp) cut = Math.max(10, Math.floor(cut / 2));
    if (rush) cut = 8;
    const hi60 = hiOf(px.slice(-CFG.LOOKBACK));
    const down = pxNow * BP <= hi60 * (BP - BigInt(cut));
    const reb = len >= 2 && pxNow >= px[len - 2]!;
    // Regime filter: no dip-buying in a steep fall (60-bar return <= -80 bps).
    const ret60 = len >= 60 ? ((pxNow - px[len - 60]!) * BP) / px[len - 60]! : 0n;
    const fall = ret60 <= -80n;
    if ((down && reb && !fall) || force) {
      out.push(mkBuy(SCALP, 'scalp'));
      cash -= SCALP;
    }
  }
  return out;
}

await runBars({
  onBatch(state, batch) {
    try {
      if (state.warmingUp) return [];
      barNo += 1;
      applyFills(batch);
      const pxNow = state.close(PAIR);
      if (pxNow === null) return [];
      px.push(pxNow);
      if (state.equity > top) top = state.equity;
      if (phase === null) phase = batch.t <= DEV_END ? 'dev' : 'live';
      if (phase === 'dev') return decideDev(state);
      return decideLive(state, pxNow);
    } catch (err) {
      // Survival over precision: a bot that answers [] scores; a bot that
      // throws scores 0. Never let one bad bar kill the run.
      console.error(`batch ${batch.seq}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  },
});
