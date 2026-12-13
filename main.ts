import * as readline from "node:readline";

const SOL = 1_000_000_000n;
const MIN_RESERVE_LAMPORTS = 1_500_000_000n; // 1.5 SOL
const COMPLETION_RESERVE_LAMPORTS = 35_000_000_000n; // 35 SOL
const MAX_OPEN = 5;
const MIN_BUY_LAMPORTS = 12_000_000n; // 0.012 SOL

type MintState = {
  createSlot: number;
  createPrice: number;
  buyers: Set<string>;
  buyVolSol: number;
  sellVolSol: number;
  lastPrice: number;
  realSolLamports: bigint;
  peakPrice: number;
  entered: boolean;
  exited: boolean;
  pending: boolean;
  lastSlot: number;
  traded: boolean;
};

type Position = {
  mint: string;
  entryPrice: number;
  tokenAmount: bigint;
  costLamports: bigint;
  enteredSlot: number;
  peakPrice: number;
  halfSold: boolean;
};

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const tradedMints = new Set<string>();
const lastBatchPrice = new Map<string, number>();

let orderCounter = 0;
let cashLamports = 10n * SOL;
let firstBatchSlot: number | null = null;
let batchCount = 0;

function num(x: unknown): number {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

function toBigInt(x: unknown, fallback = 0n): bigint {
  try {
    return BigInt(String(x ?? fallback));
  } catch {
    return fallback;
  }
}

function priceOf(vSol: number, vTok: number): number {
  if (!(vTok > 0) || !(vSol > 0)) return 0;
  return vSol / vTok;
}

function mintState(mint: string): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      createSlot: 0,
      createPrice: 0,
      buyers: new Set<string>(),
      buyVolSol: 0,
      sellVolSol: 0,
      lastPrice: 0,
      realSolLamports: 0n,
      peakPrice: 0,
      entered: false,
      exited: false,
      pending: false,
      lastSlot: 0,
      traded: false,
    };
    mints.set(mint, m);
  }
  return m;
}

function nextClientId(mint: string, side: string): string {
  orderCounter += 1;
  return `pumpfun-${String(orderCounter).padStart(6, "0")}-${side}-${mint.slice(0, 6)}`;
}

function handleEvent(ev: any): void {
  const mint: string | undefined = ev?.mint;
  if (!mint) return;
  const slot = num(ev.slot);
  const m = mintState(mint);

  if (ev.event === "CreateEvent" || ev.event === "create") {
    m.createSlot = slot;
    m.createPrice = priceOf(num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves));
    if (m.createPrice > 0) m.lastPrice = m.createPrice;
    m.realSolLamports = toBigInt(ev.real_sol_reserves);
    return;
  }

  if (ev.event === "TradeEvent" || ev.event === "trade") {
    const sol = toBigInt(ev.sol_amount);
    const isBuy = ev.is_buy === true;
    if (isBuy) {
      m.buyVolSol += Number(sol) / 1e9;
      const user = String(ev.user ?? "");
      if (user) m.buyers.add(user);
    } else {
      m.sellVolSol += Number(sol) / 1e9;
    }
    m.traded = true;
    tradedMints.add(mint);
    m.lastSlot = slot;
    m.realSolLamports = toBigInt(ev.real_sol_reserves, m.realSolLamports);
    const p = priceOf(num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves));
    if (p > 0) {
      m.lastPrice = p;
      if (p > m.peakPrice) m.peakPrice = p;
    }
    return;
  }

  if (ev.event === "CompleteEvent" || ev.event === "complete") {
    m.lastSlot = slot;
    return;
  }
}

function handleMark(mk: any): void {
  const mint: string | undefined = mk?.mint;
  if (!mint) return;
  const m = mintState(mint);
  const p = priceOf(num(mk.virtual_quote_reserves), num(mk.virtual_token_reserves));
  if (p > 0) {
    m.lastPrice = p;
    if (p > m.peakPrice) m.peakPrice = p;
  }
  if (mk.real_quote_reserves !== undefined) {
    m.realSolLamports = toBigInt(mk.real_quote_reserves);
  }
}

function handleFill(fill: any): void {
  const mint: string | undefined = fill?.mint;
  if (!mint) return;
  const m = mintState(mint);
  const status = String(fill.status ?? "");
  const ok = status === "filled" || status === "success" || status === "ok";
  if (fill.side === "buy") {
    m.pending = false;
    if (ok) {
      const tok = toBigInt(fill.token_amount);
      const cost = toBigInt(fill.quote_lamports);
      const basis = tok > 0n ? Number(cost) / Number(tok) : 0;
      const entryPrice = basis > 0 ? basis : m.lastPrice > 0 ? m.lastPrice : m.createPrice;
      positions.set(mint, {
        mint,
        entryPrice,
        tokenAmount: tok,
        costLamports: cost,
        enteredSlot: m.lastSlot,
        peakPrice: m.createPrice,
        halfSold: false,
      });
      m.entered = true;
    }
    return;
  }
  if (fill.side === "sell" && ok) {
    const pos = positions.get(mint);
    if (pos) {
      const soldTok = toBigInt(fill.token_amount);
      const remaining = pos.tokenAmount - soldTok;
      if (remaining <= 0n) {
        positions.delete(mint);
        m.exited = true;
      } else {
        pos.tokenAmount = remaining;
      }
    }
  }
}

function considerExits(slot: number, prevPrices: Map<string, number>): any[] {
  const orders: any[] = [];
  const completionGlobal = false;
  for (const pos of Array.from(positions.values())) {
    const m = mints.get(pos.mint);
    if (!m) continue;
    const price = m.lastPrice;
    if (!(price > 0) || !(pos.entryPrice > 0)) continue;

    if (price > pos.peakPrice) pos.peakPrice = price;
    const peak = pos.peakPrice;
    const heldSlots = slot - pos.enteredSlot;
    const prev = prevPrices.get(pos.mint);
    const oneBatchDrop = prev && prev > 0 && price <= prev * 0.92;
    const completion = m.realSolLamports >= COMPLETION_RESERVE_LAMPORTS;

    let sellTok: bigint | null = null;

    if (oneBatchDrop) {
      sellTok = pos.tokenAmount;
    } else if (completion) {
      if (!pos.halfSold && price >= pos.entryPrice * 1.7) {
        pos.halfSold = true;
        const half = pos.tokenAmount / 2n;
        sellTok = half > 0n ? half : pos.tokenAmount;
      } else if (price >= pos.entryPrice * 2.6) {
        sellTok = pos.tokenAmount;
      } else if (pos.halfSold && price <= peak * 0.88) {
        sellTok = pos.tokenAmount;
      } else if (heldSlots >= 3500) {
        sellTok = pos.tokenAmount;
      }
    } else {
      if (price <= pos.entryPrice * 0.94) {
        sellTok = pos.tokenAmount;
      } else if (price >= pos.entryPrice * 1.2) {
        sellTok = pos.tokenAmount;
      } else if (peak >= pos.entryPrice * 1.1 && price <= peak * 0.93) {
        sellTok = pos.tokenAmount;
      } else if (heldSlots >= 450) {
        sellTok = pos.tokenAmount;
      }
    }

    if (sellTok !== null && sellTok > 0n) {
      orders.push({
        side: "sell",
        client_id: nextClientId(pos.mint, "sell"),
        mint: pos.mint,
        token_amount: sellTok.toString(),
        max_slippage_bps: 500,
      });
    }
  }
  void completionGlobal;
  return orders;
}

function considerEntries(slot: number): any[] {
  const orders: any[] = [];
  const elapsed = firstBatchSlot === null ? 0 : slot - firstBatchSlot;
  const relaxed = elapsed > 25000 && tradedMints.size < 25;

  const maxAge = relaxed ? 700 : 300;
  const minBuyers = relaxed ? 2 : 3;
  const minBuyVol = relaxed ? 0.3 : 0.8;
  const sizeCap = relaxed ? 50_000_000n : 300_000_000n;

  for (const [mint, m] of mints) {
    if (m.entered || m.exited || m.pending) continue;
    if (positions.has(mint)) continue;
    if (positions.size >= MAX_OPEN) break;
    if (!(m.lastPrice > 0) || !(m.createPrice > 0)) continue;

    const age = slot - m.createSlot;
    if (age > maxAge) continue;

    const growth = m.lastPrice / m.createPrice - 1;
    if (growth < 0.04 || growth > 0.45) continue;
    if (m.buyers.size < minBuyers) continue;
    if (m.buyVolSol < minBuyVol) continue;
    if (m.sellVolSol > 0.45 * m.buyVolSol) continue;
    if (m.realSolLamports < MIN_RESERVE_LAMPORTS) continue;

    const reserveCap = (m.realSolLamports * 8n) / 1000n;
    const cashCap = cashLamports - MIN_RESERVE_LAMPORTS;
    if (cashCap <= 0n) continue;
    let size = sizeCap;
    if (reserveCap < size) size = reserveCap;
    if (cashCap < size) size = cashCap;
    if (size < MIN_BUY_LAMPORTS) continue;

    m.pending = true;
    orders.push({
      side: "buy",
      client_id: nextClientId(mint, "buy"),
      mint,
      quote_lamports: size.toString(),
      max_slippage_bps: 300,
    });
  }
  return orders;
}

function processBatch(msg: any): any {
  batchCount += 1;
  const slot = num(msg.slot);
  if (firstBatchSlot === null) firstBatchSlot = slot;

  const prevPrices = new Map<string, number>();
  for (const mint of positions.keys()) {
    const m = mints.get(mint);
    if (m && m.lastPrice > 0) prevPrices.set(mint, m.lastPrice);
  }

  if (Array.isArray(msg.events)) for (const ev of msg.events) handleEvent(ev);
  if (Array.isArray(msg.marks)) for (const mk of msg.marks) handleMark(mk);
  if (Array.isArray(msg.fills)) for (const f of msg.fills) handleFill(f);

  if (msg.account && msg.account.cash_lamports !== undefined) {
    cashLamports = toBigInt(msg.account.cash_lamports);
  }
  if (msg.account && Array.isArray(msg.account.positions)) {
    for (const ap of msg.account.positions) {
      const pos = positions.get(String(ap?.mint));
      if (!pos) continue;
      const tok = toBigInt(ap.token_amount);
      const cost = toBigInt(ap.cost_lamports);
      if (tok > 0n) pos.tokenAmount = tok;
      if (cost > 0n && tok > 0n) pos.entryPrice = Number(cost) / Number(tok);
    }
  }

  let orders = considerExits(slot, prevPrices);
  if (orders.length === 0) orders = considerEntries(slot);

  if (orders.length > 16) orders = orders.slice(0, 16);
  return { type: "reply", seq: msg.seq, orders };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "batch") {
    const reply = processBatch(msg);
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
});
rl.on("close", () => {
  process.exit(0);
});
