import { isEvmAddress, normalizeAddress } from "@/lib/dashboard/shared";
import { fetchHlEcoHistory } from "@/lib/hevm/explorer";
import { fetchTraceHistory } from "@/lib/hevm/traceExplorer";

type Manager = { protocol: string; family: "v3" | "algebra" | "bins"; gauges?: string[] };

const managers: Record<string, Manager> = {
  "0x934c4f47b2d3ffca0156a45deb3a436202af1efa": { protocol: "Hybra CL", family: "v3" },
  "0xcc9e3991360229fd13694022b9456d371f1a2568": {
    protocol: "Hybra V4", family: "v3", gauges: ["0x4a3a2b5ad2ec46b752ebc39ce3ba5109031eed11"],
  },
  "0xb9201e89f94a01ff13ad4caecf43a2e232513754": { protocol: "KittenSwap", family: "v3" },
  "0x9ea4459c8defbf561495d95414b9cf1e2242a3e2": { protocol: "KittenSwap Algebra", family: "algebra" },
  "0xead19ae861c29bbb2101e834922b2feee69b9091": { protocol: "Project X", family: "v3" },
  "0x6eda206207c09e5428f281761ddc0d300851fbc8": { protocol: "HyperSwap V3", family: "v3" },
  "0x37e59f4355b6e5c4998332188e8b74fa3290dac8": { protocol: "HyperBrick", family: "bins" },
};

const ZERO = "0x" + "0".repeat(40);
const addr = (x: unknown) => normalizeAddress(String(x ?? "")).replace(/^(?!0x)/, "0x");
const int = (x: unknown) => {
  const s = String(x ?? "");
  return /^\d+$/.test(s) && s.length <= 78 ? BigInt(s) : null;
};

export type PositionTransfer = {
  contract: string;
  id: bigint;
  amount: bigint;
  standard: "erc721" | "erc1155";
  from: string;
  to: string;
  timestamp: number;
  block: number;
  order: number;
  symbol: string;
};

export type PositionInterval = {
  contract: string;
  id: bigint;
  amount: bigint;
  manager: Manager;
  start: number;
  end: number;
  block: number;
};

export const loadPositionTransfers = async (wallet: string) => {
  const primary = await fetchHlEcoHistory(wallet, "tokentx", true);
  const fallback = !primary.complete ? await fetchTraceHistory(wallet, "nft") : null;
  const history = fallback && (fallback.complete || fallback.rows.length > primary.rows.length) ? fallback : primary;
  const transfers: PositionTransfer[] = [];
  let validRows = true;
  for (const row of history.rows) {
    const standard = row.standard;
    const contract = addr(row.token);
    const from = addr(row.from_a);
    const to = addr(row.to_a);
    const id = int(row.token_id);
    const amount = standard === "erc721" ? BigInt(1) : int(row.amount);
    const block = Number(row.block);
    const timestamp = Number(row.ts);
    if (amount === BigInt(0)) continue;
    if ((standard !== "erc721" && standard !== "erc1155") || !isEvmAddress(contract) ||
      id === null || amount === null || !Number.isSafeInteger(timestamp) || timestamp <= 0 ||
      !Number.isSafeInteger(block) || block <= 0 || !isEvmAddress(from) || !isEvmAddress(to)) {
      validRows = false;
      continue;
    }
    transfers.push({ contract, standard, from, to, timestamp, block, id, amount, order: Number(row.log_idx) || 0,
      symbol: String((row.meta as { symbol?: string } | undefined)?.symbol ?? "").slice(0, 100) });
  }
  return { transfers, complete: history.complete && validRows };
};

export const buildPositionIntervals = (wallet: string, transfers: PositionTransfer[], start: number, end: number) => {
  const intervals: PositionInterval[] = [];
  const unsupported = new Map<string, string>();
  const groups = new Map<string, PositionTransfer[]>();
  for (const t of transfers) {
    if (t.timestamp >= end || (t.from !== wallet && t.to !== wallet)) continue;
    const key = `${t.contract}:${t.id}`;
    const rows = groups.get(key) ?? [];
    rows.push(t);
    groups.set(key, rows);
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.timestamp - b.timestamp || a.block - b.block || a.order - b.order);
    const { contract, id, standard, symbol } = rows[0];
    const manager = managers[contract] ??
      (standard === "erc1155" && symbol === "LBT" ? { protocol: `Liquidity Book ${contract}`, family: "bins" as const } : undefined) ??
      (standard === "erc721" && /^(ALGB-POS|UNI-V3-POS)$/i.test(symbol)
        ? { protocol: `${symbol} ${contract}`, family: symbol === "ALGB-POS" ? "algebra" as const : "v3" as const } : undefined);
    if (!manager) {
      unsupported.set(contract, symbol || contract);
      continue;
    }
    let balance = BigInt(0);
    let last = 0;
    let block = 0;
    let heldByGauge = "";
    const record = (stop: number) => {
      if (balance > BigInt(0) && Math.max(start, last) < stop) {
        intervals.push({ contract, id, amount: balance, manager, start: Math.max(start, last), end: stop, block });
      }
    };
    for (const t of rows) {
      if (t.from === t.to) continue;
      if (t.from === wallet && manager.gauges?.includes(t.to) && balance === BigInt(1)) {
        heldByGauge = t.to;
        continue;
      }
      if (t.to === wallet && t.from === heldByGauge) {
        heldByGauge = "";
        continue;
      }
      record(t.timestamp);
      if (t.from === wallet && t.to !== ZERO && standard === "erc721" && !manager.gauges?.includes(t.to)) {
        unsupported.set(t.to, `${manager.protocol}: unverified custody or transfer`);
      }
      balance += t.to === wallet ? t.amount : -t.amount;
      if (balance < BigInt(0)) {
        unsupported.set(contract, `${manager.protocol}: incomplete unit history`);
        balance = BigInt(0);
      }
      last = t.timestamp;
      block = t.block;
    }
    record(end);
  }
  return { intervals, unsupported: [...unsupported].map(([contract, label]) => ({ contract, label })) };
};
