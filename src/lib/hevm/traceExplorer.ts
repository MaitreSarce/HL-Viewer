import { ExplorerAction, History } from "@/lib/hevm/explorer";

const BASE_URL = "https://trace.hypurrscan.io/api/v1/indexed";
const MAX_PAGES = 100;
type TraceAction = ExplorerAction | "nft";

const STREAMS = {
  txlist: { path: "transactions/bulk", rows: "transactions", bulk: true },
  tokentx: { path: "erc20-transfers/bulk", rows: "erc20_transfers", bulk: true },
  txlistinternal: { path: "internal-calls", rows: "internal_calls", bulk: false },
  nft: { path: "nft-transfers", rows: "transfers", bulk: false },
} as const;

type Row = History["rows"][number];
const isRecord = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const isRawInteger = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value);

const normalize = (action: TraceAction, row: Row): Row | null => {
  const hash = typeof row.tx_hash === "string" ? row.tx_hash.toLowerCase() : "";
  const value = action === "nft" ? row.amount : row.value;
  if (!/^0x[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(row.block_number) || !isRawInteger(value)) return null;
  const time = typeof row.timestamp === "string" ? Math.floor(Date.parse(row.timestamp) / 1000) : 0;
  const base = {
    hash,
    blockNumber: row.block_number,
    timeStamp: Number.isFinite(time) ? time : 0,
    from: row.from_address,
    to: row.to_address,
    value,
  };
  if (action === "nft") {
    const standard = String(row.token_type ?? "").toLowerCase();
    if (!Number.isSafeInteger(row.log_index) || !Number.isSafeInteger(row.batch_index) ||
      typeof row.token_address !== "string" || !isRawInteger(row.token_id) ||
      (standard !== "erc721" && standard !== "erc1155")) return null;
    return { ...base, token: row.token_address, standard, token_id: row.token_id, amount: value,
      block: row.block_number, ts: base.timeStamp, from_a: row.from_address, to_a: row.to_address,
      log_idx: row.log_index, sub_idx: row.batch_index, meta: { symbol: row.token_symbol } };
  }
  if (action === "txlist") {
    if (typeof row.success !== "boolean") return null;
    return { ...base, isError: row.success ? "0" : "1", gasUsed: row.gas_used, gasPrice: row.gas_price, input: row.method_id };
  }
  if (action === "tokentx") {
    if (!Number.isSafeInteger(row.log_index) || typeof row.token_address !== "string") return null;
    return { ...base, contractAddress: row.token_address, tokenSymbol: row.token_symbol, tokenDecimal: row.token_decimals, logIndex: row.log_index };
  }
  if (!Number.isSafeInteger(row.call_index)) return null;
  return { ...base, isError: row.success === true ? "0" : "1", traceId: row.call_index };
};

const isNativeMovement = (row: Row) =>
  row.success === true && typeof row.depth === "number" && row.depth > 0 &&
  /^(CALL|CREATE2?|SELFDESTRUCT|SUICIDE)$/i.test(String(row.call_type ?? "")) &&
  isRawInteger(row.value) && /[1-9]/.test(row.value);

export async function fetchTraceHistory(wallet: string, action: TraceAction): Promise<History> {
  const stream = STREAMS[action];
  const rows: Row[] = [];
  const source = `hypurrtrace:${action}`;
  const internal = action === "txlistinternal";
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const deadline = Date.now() + 22_000;
  let cursor: string | undefined;
  let valid = true;
  for (let page = 0; page < MAX_PAGES && Date.now() < deadline; page++) {
    try {
      const request = stream.bulk
        ? { addresses: [wallet], limit: 250, order: "asc", cursors: cursor ? { [wallet]: cursor } : undefined }
        : { address: wallet, limit: 1000, order: "asc", pagination: internal ? "cursor" : undefined, cursor };
      const response = await fetch(`${BASE_URL}/${stream.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        cache: "no-store",
        signal: AbortSignal.timeout(Math.max(1, Math.min(7_000, deadline - Date.now()))),
      });
      if (!response.ok) break;
      const payload: unknown = await response.json();
      if (!isRecord(payload) || payload.success !== true) break;
      const result = stream.bulk && isRecord(payload.results) ? payload.results[wallet] : payload;
      if (!isRecord(result)) break;
      const batch = result[stream.rows];
      if (!Array.isArray(batch)) break;
      for (const raw of batch) {
        if (!isRecord(raw)) { valid = false; continue; }
        if (internal && !isNativeMovement(raw)) continue;
        const row = normalize(action, raw);
        if (!row) { valid = false; continue; }
        const key = `${row.hash}:${row.logIndex ?? row.traceId ?? row.log_idx ?? ""}:${row.sub_idx ?? ""}`;
        if (!seen.has(key)) {
          rows.push(row);
          seen.add(key);
        } else valid = false;
      }

      if (result.has_more === false) return { rows, complete: valid, source, total: action === "txlist" && valid ? rows.length : undefined };
      const next = result.next_cursor;
      if (result.has_more !== true || !batch.length || typeof next !== "string" || !next || cursors.has(next)) break;
      cursor = next;
      cursors.add(next);
    } catch {
      break;
    }
  }
  return { rows, complete: false, source };
}
