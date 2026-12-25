// Entry for make.fun "Clean Pump.fun 6H Paper Trading Benchmark".
// Paper simulation only: the bot reads the agent-fun/replay/v2
// stream (a hello naming the caps, then one batch per slot) and
// answers each batch with orders the harness fills on paper
// against recorded bonding-curve events. No network, no wallet,
// no keys, no real trades.
//
// Strategy "Quiet Accumulation": instead of chasing the loudest
// pump, it looks for curves where buyers keep arriving in size
// while the price has barely moved yet -- real SOL reserve
// already meaningful, trade count healthy, recent flow mostly
// buys, but the price still near where it was twenty trades
// ago, so the entry is not paying for someone else's exit. It
// stakes a little more per coin than a scalper would, gives the
// position room (wide stop, patient time limit), and banks the
// trade on a near-double or when the flow turns one-sided the
// other way, which usually means the crowd is leaving.
import { createInterface } from 'node:readline';

const STAKE_LAMPORTS = 100_000_000n; // 0.10 SOL
const FLOOR_LAMPORTS = 15_000_000n;
const RESERVE_FLOOR = 2_000_000_000n; // 2 SOL real reserve
const TARGET = 1.8;
const FLOOR_RATIO = 0.74;
// 8000 slots is roughly fifty minutes: long enough for a quiet
// curve to wake, short enough to recycle into fresh mints.
const PATIENCE_SLOTS = 8000;

type Book = {
  lastPrice: number;
  priceTrail: number[];
  buys: number;
  sells: number;
  reserve: bigint;
  trades: number;
  done: boolean;
  enteredSlot: number;
};

const books = new Map<string, Book>();
const inFlight = new Map<string, string>();
const everBought = new Set<string>();
let positionCap = 5;
let orderCap = 16;
let reserveBps = 100;
let seq = 0;

function book(mint: string): Book {
  let b = books.get(mint);
  if (!b) {
    b = {
      lastPrice: 0, priceTrail: [], buys: 0, sells: 0,
      reserve: 0n, trades: 0, done: false, enteredSlot: -1,
    };
    books.set(mint, b);
  }
  return b;
}

function mark(b: Book, vQuote: string, vToken: string, rQuote: string) {
  const tokens = Number(BigInt(vToken));
  if (tokens > 0) {
    b.lastPrice = Number(BigInt(vQuote)) / tokens;
    b.priceTrail.push(b.lastPrice);
    if (b.priceTrail.length > 64) b.priceTrail.shift();
  }
  b.reserve = BigInt(rQuote);
}

function shouldExit(b: Book, value: number, cost: number, slot: number): boolean {
  if (cost <= 0 || value <= 0) return false;
  const ratio = value / cost;
  if (ratio >= TARGET) return true;
  if (ratio <= FLOOR_RATIO) return true;
  // The crowd leaving: sells dominate recent flow while we hold.
  const flow = b.buys + b.sells;
  if (flow > 0.05 && b.sells / flow > 0.72 && ratio < 1.1) return true;
  if (b.enteredSlot >= 0 && slot - b.enteredSlot > PATIENCE_SLOTS) return true;
  return false;
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    positionCap = msg.caps.max_open_positions;
    orderCap = msg.caps.max_orders_per_batch;
    reserveBps = msg.caps.max_order_bps_of_real_reserve;
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  for (const f of msg.fills ?? []) inFlight.delete(f.client_id);
  for (const e of msg.events ?? []) {
    const b = book(e.mint);
    if (e.event === 'TradeEvent') {
      b.trades += 1;
      b.buys *= 0.95;
      b.sells *= 0.95;
      const size = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) b.buys += size; else b.sells += size;
      mark(b, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
    } else if (e.event === 'CreateEvent') {
      mark(b, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'CompleteEvent') {
      b.done = true;
    }
  }
  for (const m of msg.marks ?? []) {
    mark(book(m.mint), m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }

  const orders: Record<string, unknown>[] = [];
  const held = new Map<string, any>(
    (msg.account.positions ?? []).map((p: any) => [p.mint, p]),
  );
  const busy = new Set(inFlight.values());
  let cash = BigInt(msg.account.cash_lamports);

  for (const [mint, pos] of held) {
    const b = books.get(mint);
    if (!b || b.done || busy.has(mint) || orders.length >= orderCap) continue;
    if (b.enteredSlot < 0) b.enteredSlot = msg.slot;
    const value = Number(BigInt(pos.token_amount)) * b.lastPrice;
    const cost = Number(BigInt(pos.cost_lamports));
    if (!shouldExit(b, value, cost, msg.slot)) continue;
    const id = `q${++seq}`;
    orders.push({
      side: 'sell', client_id: id, mint,
      token_amount: pos.token_amount, max_slippage_bps: 1200,
    });
    inFlight.set(id, mint);
    busy.add(mint);
    b.enteredSlot = -1;
  }

  let room = positionCap - held.size - [...busy].filter((m) => !held.has(m)).length;
  const ranked: { mint: string; b: Book; score: number }[] = [];
  for (const [mint, b] of books) {
    if (b.done || held.has(mint) || busy.has(mint) || everBought.has(mint)) continue;
    if (b.trades < 12 || b.reserve < RESERVE_FLOOR || b.priceTrail.length < 21) continue;
    const reference = b.priceTrail[b.priceTrail.length - 21];
    if (reference <= 0) continue;
    const drift = b.lastPrice / reference;
    const flow = b.buys + b.sells;
    if (flow <= 0) continue;
    const buyShare = b.buys / flow;
    // Quiet, not vertical: buyers present, price not yet run away.
    if (drift < 0.96 || drift > 1.25 || buyShare < 0.58) continue;
    ranked.push({ mint, b, score: buyShare * Number(b.reserve / 1_000_000_000n) });
  }
  ranked.sort((x, y) => y.score - x.score || (x.mint < y.mint ? -1 : 1));

  for (const { mint, b } of ranked) {
    if (room <= 0 || orders.length >= orderCap) break;
    const cap = (b.reserve * BigInt(reserveBps) * 95n) / 1_000_000n;
    const stake = STAKE_LAMPORTS < cap ? STAKE_LAMPORTS : cap;
    if (stake < FLOOR_LAMPORTS || cash < stake + 1_000_000n) continue;
    const id = `q${++seq}`;
    orders.push({
      side: 'buy', client_id: id, mint,
      quote_lamports: stake.toString(), max_slippage_bps: 600,
    });
    inFlight.set(id, mint);
    everBought.add(mint);
    cash -= stake + 1_000_000n;
    room -= 1;
  }

  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
}
