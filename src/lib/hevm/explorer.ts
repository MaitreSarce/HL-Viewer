const SCAN_API = "https://scan-api.hl.eco/api";
const PAGE_SIZE = 200;
const MAX_PAGES = 150;
type Row = Record<string, unknown>;
export type ExplorerAction = "txlist" | "tokentx" | "txlistinternal";
export type History = { rows: Row[]; complete: boolean; total?: number; source: string };

const asObject = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

const prefixed = (value: unknown) => {
  if (typeof value !== "string" || !value) return "";
  const hex = value.toLowerCase();
  return hex.startsWith("0x") ? hex : `0x${hex}`;
};

const scanRow = (wallet: string, action: ExplorerAction, row: Row): Row => {
  const normal = action === "txlist";
  const counterparty = prefixed(row.counterparty);
  const meta = asObject(row.meta);
  return {
    hash: prefixed(row.hash),
    from: normal ? (row.direction === "in" ? counterparty : wallet) : prefixed(row.from_a),
    to: normal ? (row.direction === "out" ? counterparty : wallet) : prefixed(row.to_a),
    timeStamp: row.ts,
    blockNumber: row.block,
    input: prefixed(row.method4),
    value: row.value ?? row.amount,
    contractAddress: prefixed(row.token),
    tokenSymbol: meta.symbol,
    tokenDecimal: meta.decimals,
    logIndex: row.log_idx,
    traceId: row.seq,
    isError: row.error ? "1" : "0",
  };
};

const tokenScans = new Map<string, Promise<History>>();

export async function fetchHlEcoHistory(wallet: string, action: ExplorerAction, positionTokensOnly = false): Promise<History> {
  if (action !== "tokentx") return fetchHistory(wallet, action);
  if (!tokenScans.has(wallet)) {
    tokenScans.set(wallet, fetchHistory(wallet, action).finally(() => tokenScans.delete(wallet)));
  }
  const history = await tokenScans.get(wallet)!;
  const rows = positionTokensOnly
    ? history.rows.filter((row) => row.standard === "erc721" || row.standard === "erc1155")
    : history.rows.filter((row) => row.standard === "erc20").map((row) => scanRow(wallet, action, row));
  return { ...history, rows };
}

async function fetchHistory(wallet: string, action: ExplorerAction): Promise<History> {
  const suffix = action === "txlist" ? "" : action === "tokentx" ? "/token-transfers" : "/internal";
  const rows: Row[] = [];
  const deadline = Date.now() + 55_000;
  let before = "";
  const seen = new Set<string>();
  let total: number | undefined;
  for (let page = 1; page <= MAX_PAGES && Date.now() < deadline; page += 1) {
    const params = new URLSearchParams({ meta: "1", limit: String(PAGE_SIZE) });
    if (action !== "txlistinternal") params.set("page", String(page));
    if (before) params.set("before", before);
    try {
      let response = await fetch(`${SCAN_API}/address/${wallet}${suffix}?${params}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        if (response.status === 429 || response.status < 500) break;
        const retry = await fetch(`${SCAN_API}/address/${wallet}${suffix}?${params}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(8_000),
        });
        if (!retry.ok) break;
        response = retry;
      }
      const payload = asObject(await response.json());
      const pagination = action === "txlist" ? asObject(payload.txPage) : payload;
      const pageRows = action === "txlist" ? payload.txs : payload.rows;
      if (!Array.isArray(pageRows) || typeof pagination.hasMore !== "boolean") break;
      if (typeof pagination.total === "number") total = pagination.total;
      for (const raw of pageRows) {
        const row = asObject(raw);
        const key = `${row.hash}:${row.log_idx ?? ""}:${row.seq ?? ""}:${row.sub_idx ?? ""}`;
        if (typeof row.hash !== "string" || seen.has(key)) continue;
        seen.add(key);
        rows.push(action === "tokentx" ? row : scanRow(wallet, action, row));
      }
      if (!pagination.hasMore) {
        const complete = !pagination.capNote && (total === undefined || seen.size === total);
        return { rows, complete, total, source: `hl_eco:${action}` };
      }
      if (pageRows.length === 0) break;
      if (action === "txlistinternal") {
        const last = asObject(pageRows.at(-1));
        if (![last.block, last.tx_idx, last.seq].every(Number.isInteger)) break;
        const next = `${last.block}.${last.tx_idx}.${last.seq}`;
        if (next === before) break;
        before = next;
      }
    } catch {
      break;
    }
  }
  return { rows, complete: false, total, source: `hl_eco:${action}` };
}

export function parseExplorerTransactions(html: string): Row[] | null {
  const table = html.match(/quickExportTransactionListData\s*=\s*'(\[[\s\S]*?\])';/);
  if (!table) return /There are no matching entries/i.test(html) ? [] : null;
  const normalized = table[1].replace(/\\'/g, "'");
  try {
    const rows: Row[] = JSON.parse(normalized);
    return rows.map((row) => {
      const value = String(row.Amount ?? "").replaceAll(",", "");
      const [whole, fraction = ""] = value.split(".");
      return {
        hash: String(row.Txhash ?? "").toLowerCase(),
        from: String(row.Sender ?? "").toLowerCase(),
        to: String(row.Receiver ?? "").toLowerCase(),
        timeStamp: Date.parse(`${String(row.DateTime).replace(" ", "T")}Z`) / 1000,
        blockNumber: row.Blockno,
        value: /^\d+(?:\.\d+)?$/.test(value) ? `${whole}${fraction.padEnd(18, "0").slice(0, 18)}` : "",
        feeNative: row.TxnFee,
        isError: row.Status === "Success" ? "0" : "1",
      };
    });
  } catch {
    return null;
  }
}

export async function fetchExplorerTransactions(wallet: string): Promise<History> {
  const source = "hyperevmscan:txlist";
  const fetchPage = async (page: number) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await fetch(`https://hyperevmscan.io/txs?a=${wallet}&ps=100&p=${page}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(6_000),
        });
        if (result.ok) return await result.text();
        if (result.status < 500) break;
      } catch {
        // Retry one transient connection failure.
      }
    }
    return "";
  };
  const html = await fetchPage(1);
  const rows = parseExplorerTransactions(html);
  if (!rows) return { rows: [], complete: false, source };
  const total = Number(html.match(/A total of\s+([0-9,]+)\s+transactions found/i)?.[1]?.replaceAll(",", "")) || undefined;
  const pages = Number(html.match(/Page\s+\d+\s+of\s+(\d+)/i)?.[1] ?? 1);
  let complete = pages <= MAX_PAGES;
  const deadline = Date.now() + 55_000;
  for (let page = 2; page <= Math.min(pages, MAX_PAGES); page += 5) {
    if (Date.now() >= deadline) { complete = false; break; }
    const batch = await Promise.all(Array.from({ length: Math.min(5, pages - page + 1, MAX_PAGES - page + 1) },
      (_, index) => fetchPage(page + index)));
    for (const body of batch) {
      const next = parseExplorerTransactions(body);
      if (next?.length) rows.push(...next);
      else complete = false;
    }
  }
  const unique = [...new Map(rows.map((row) => [row.hash, row])).values()];
  return { rows: unique, complete: complete && (total === undefined || unique.length === total), total, source };
}
