import { normalizeAddress, readStringKeys, toFiniteNumber } from "@/lib/dashboard/shared";
import { fetchExplorerTransactions, fetchHlEcoHistory } from "@/lib/hevm/explorer";
import { fetchTraceHistory } from "@/lib/hevm/traceExplorer";
import { isCoreBridgeSystemAddress } from "@/lib/hevm/bridge";
import { HevmIndexerResult, RawActivity } from "@/lib/hevm/types";


const ETHERSCAN_V2_API_URL = "https://api.etherscan.io/v2/api";
const HYPEREVM_RPC_URL = "https://rpc.hyperliquid.xyz/evm";
const CHAIN_ID = 999;
const FETCH_TIMEOUT_MS = 15000;
const ACTION_OFFSET = 10000;
const ACTION_MAX_PAGES = 35;
const ACTION_MAX_ROWS = 220000;

type ExplorerAction = "txlist" | "tokentx" | "txlistinternal";
type ExplorerRow = Record<string, unknown>;

type ExplorerProvider = {
  id: "etherscan_v2";
  baseUrl: string;
  chainParam: "chainid";
  apiKeys?: string[];
};

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object";

const toInt = (value: unknown) => Math.floor(toFiniteNumber(value));

const readTime = (row: Record<string, unknown>) =>
  toInt(row.timeStamp ?? row.timestamp ?? row.time ?? 0);

const readBlock = (row: Record<string, unknown>) =>
  toInt(row.blockNumber ?? row.block_number ?? 0);

const normalizeTxHash = (value: string) => value.trim().toLowerCase();

const readMethodId = (inputValue: unknown) => {
  const s = String(inputValue ?? "").trim().toLowerCase();
  if (!s.startsWith("0x") || s.length < 10) return "";
  return s.slice(0, 10);
};

const direction = (wallet: string, from?: string, to?: string): RawActivity["direction"] => {
  const f = normalizeAddress(from ?? "");
  const t = normalizeAddress(to ?? "");
  if (f === wallet && t === wallet) return "self";
  if (f === wallet) return "out";
  if (t === wallet) return "in";
  return "unknown";
};

const rawToFloat = (raw: string | number | undefined, decimals = 18) => {
  const s = String(raw ?? "0").trim();
  if (!/^\d+$/.test(s)) return 0;
  if (s === "0") return 0;
  const value = Number(`${s}e-${Math.min(255, Math.max(0, decimals))}`);
  return Number.isFinite(value) ? value : 0;
};

const readGasFeeNative = (row: Record<string, unknown>) => {
  if (row.feeNative !== undefined) return toFiniteNumber(row.feeNative);
  const gasUsed = toFiniteNumber(row.gasUsed);
  const gasPrice = toFiniteNumber(row.effectiveGasPrice ?? row.gasPrice ?? 0);
  const l1FeesPaid = toFiniteNumber(
    row.L1FeesPaid ??
      row.l1FeesPaid ??
      row.l1Fee ??
      row.l1_fee ??
      0
  );
  if (!Number.isFinite(gasUsed) || !Number.isFinite(gasPrice) || gasUsed <= 0 || gasPrice <= 0) {
    return 0;
  }
  const l2Fee = gasUsed * gasPrice;
  const totalWei = l2Fee + (Number.isFinite(l1FeesPaid) && l1FeesPaid > 0 ? l1FeesPaid : 0);
  return totalWei / 1e18;
};

const hasIndexedFee = (row: ExplorerRow) =>
  String(row.feeNative ?? "").trim() !== "" ||
  (toFiniteNumber(row.gasUsed) > 0 && toFiniteNumber(row.effectiveGasPrice ?? row.gasPrice) > 0);

const isBridgeSystemAddress = (value?: string) => isCoreBridgeSystemAddress(value);

const safeFetchJson = async (url: string) => {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
};

const jsonRpc = async (method: string, params: unknown[], timeoutMs = FETCH_TIMEOUT_MS) => {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(HYPEREVM_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    if (!isObject(payload)) return null;
    return payload.result ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
};

const toHexInt = (hex: string) => {
  if (!hex || typeof hex !== "string") return 0;
  const n = Number.parseInt(hex, 16);
  return Number.isFinite(n) ? n : 0;
};

const dedupeActivities = (items: RawActivity[]) => {
  const byKey = new Map<string, RawActivity>();
  for (const item of items) {
    const key = [
      item.txHash,
      item.type,
      item.logIndex ?? "",
      item.traceId ?? "",
      item.contractAddress ?? "",
      item.amountRaw ?? "",
      item.direction ?? "",
      item.token ?? "",
      item.from ?? "",
      item.to ?? "",
    ].join("|");
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()].sort(
    (a, b) => (a.timestamp - b.timestamp) || (a.blockNumber - b.blockNumber)
  );
};

const getExplorerProviders = (): ExplorerProvider[] => {
  const envPrimaryKey = String(process.env.ETHERSCAN_API_KEY ?? "").trim();
  const envKeyList = String(process.env.ETHERSCAN_API_KEYS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const apiKeys = [
    ...new Set([envPrimaryKey, ...envKeyList].filter(Boolean)),
  ];

  const providers: ExplorerProvider[] = [];
  if (apiKeys.length > 0) {
    providers.push({
      id: "etherscan_v2",
      baseUrl: ETHERSCAN_V2_API_URL,
      chainParam: "chainid",
      apiKeys,
    });
  }
  return providers;
};

const fetchActionFromProvider = async (
  provider: ExplorerProvider,
  action: ExplorerAction,
  address: string
) => {
  const rows: ExplorerRow[] = [];
  const warnings: string[] = [];
  const errors: Array<{ stage: string; message: string }> = [];
  let startBlock = 0;
  const keyCandidates = provider.apiKeys && provider.apiKeys.length > 0 ? provider.apiKeys : [undefined];
  let keyIndex = 0;
  let temporaryUnavailableRetries = 2;
  let noPayloadRetries = 1;
  const deadline = Date.now() + 30_000;

  for (let pageNo = 0; pageNo < ACTION_MAX_PAGES && Date.now() < deadline; pageNo += 1) {
    const activeKey = keyCandidates[keyIndex % keyCandidates.length];
    const params = new URLSearchParams({
      module: "account",
      action,
      address,
      startblock: String(startBlock),
      endblock: "99999999",
      page: "1",
      offset: String(ACTION_OFFSET),
      sort: "asc",
    });
    if (provider.chainParam) params.set(provider.chainParam, String(CHAIN_ID));
    if (activeKey) params.set("apikey", activeKey);

    const payload = await safeFetchJson(`${provider.baseUrl}?${params.toString()}`);
    if (!payload || !isObject(payload)) {
      if (noPayloadRetries > 0) {
        noPayloadRetries -= 1;
        if (keyCandidates.length > 1) keyIndex += 1;
        await new Promise((resolve) => setTimeout(resolve, 350));
        pageNo -= 1;
        continue;
      }
      errors.push({
        stage: `${provider.id}:${action}`,
        message: "No response payload from explorer endpoint.",
      });
      break;
    }
    noPayloadRetries = 1;

    const status = String((payload as Record<string, unknown>).status ?? "");
    const message = String((payload as Record<string, unknown>).message ?? "");
    const result = (payload as Record<string, unknown>).result;

    if (typeof result === "string") {
      const msg = result.toLowerCase();
      if (msg.includes("no transactions")) return { rows, warnings, errors, complete: true };
      const invalidKey =
        msg.includes("invalid api key") ||
        msg.includes("missing/invalid api key") ||
        msg.includes("#err2") ||
        msg.includes("too many invalid api key attempts");
      if (invalidKey && keyIndex + 1 < keyCandidates.length) {
        keyIndex += 1;
        continue;
      }
      if (invalidKey) {
        errors.push({
          stage: `${provider.id}:${action}`,
          message: "Etherscan rejected the configured API key.",
        });
        break;
      }
      if (msg.includes("rate limit") && keyIndex + 1 < keyCandidates.length) {
        keyIndex += 1;
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }
      if (msg.includes("temporarily unavailable") && temporaryUnavailableRetries > 0) {
        temporaryUnavailableRetries -= 1;
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      warnings.push(`${provider.id} ${action}: ${result}`);
      break;
    }

    if (!Array.isArray(result)) {
      if (status === "0" && message.toLowerCase().includes("no transactions")) return { rows, warnings, errors, complete: true };
      warnings.push(`${provider.id} ${action}: unexpected payload shape.`);
      break;
    }

    const pageRows = result.filter(isObject) as ExplorerRow[];
    if (pageRows.length === 0) return { rows, warnings, errors, complete: status === "1" || /no transactions/i.test(message) };

    rows.push(...pageRows);
    if (rows.length >= ACTION_MAX_ROWS) {
      warnings.push(`${provider.id} ${action} capped at ${ACTION_MAX_ROWS} rows for runtime safety.`);
      break;
    }

    if (pageRows.length < ACTION_OFFSET) return { rows, warnings, errors, complete: true };
    const lastBlock = readBlock(pageRows[pageRows.length - 1]);
    if (lastBlock <= startBlock) break;
    startBlock = lastBlock + 1;
    if (provider.id === "etherscan_v2") {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  return { rows, warnings, errors, complete: false };
};

const fetchExplorerAction = async (action: ExplorerAction, address: string) => {
  const providers = getExplorerProviders();
  const mergedWarnings: string[] = [];
  const mergedErrors: Array<{ stage: string; message: string }> = [];
  for (const provider of providers) {
    const result = await fetchActionFromProvider(provider, action, address);
    mergedWarnings.push(...result.warnings);
    mergedErrors.push(...result.errors);
    if (result.complete) {
      return { ...result, source: `etherscan_v2:${action}`, feesComplete: true, total: undefined };
    }
  }

  const [history, explorer] = await Promise.all([
    (async () => {
      const primary = await fetchHlEcoHistory(address, action);
      if (primary.complete) return primary;
      const fallback = await fetchTraceHistory(address, action);
      if ((fallback.complete && fallback.rows.length >= primary.rows.length) || fallback.rows.length > primary.rows.length) {
        mergedWarnings.push(`HEVM ${action}: primary history incomplete or unavailable; using HypurrTrace.`);
        return fallback;
      }
      mergedErrors.push({ stage: `hypurrtrace:${action}`, message: "No usable history from fallback explorer." });
      return primary;
    })(),
    action === "txlist" ? fetchExplorerTransactions(address) : Promise.resolve(null),
  ]);
  if (!history.complete && !explorer?.complete) {
    mergedWarnings.push(`HEVM ${action} history is incomplete or unavailable.`);
  }
  const explorerByHash = new Map((explorer?.rows ?? []).map((row) => [row.hash, row]));
  const rows = history.rows.map((row) => {
    const matching = explorerByHash.get(row.hash);
    explorerByHash.delete(row.hash);
    return matching ? { ...row, feeNative: matching.feeNative ?? row.feeNative, isError: matching.isError ?? row.isError } : row;
  });
  rows.push(...explorerByHash.values());
  if (action === "txlist") {
    const missing = rows.filter((row) => row.from === address && !hasIndexedFee(row));
    const feeDeadline = Date.now() + 8_000;
    // Recover a small number of gaps without requiring thousands of receipt calls.
    for (let i = 0; i < Math.min(missing.length, 20) && Date.now() < feeDeadline; i += 5) {
      await Promise.all(missing.slice(i, Math.min(i + 5, 20)).map(async (row) => {
        const receipt = await jsonRpc("eth_getTransactionReceipt", [row.hash], Math.max(1, feeDeadline - Date.now()));
        if (!isObject(receipt) || typeof receipt.gasUsed !== "string" || typeof receipt.effectiveGasPrice !== "string") return;
        const gasUsed = Number(receipt.gasUsed);
        const gasPrice = Number(receipt.effectiveGasPrice);
        if (!Number.isFinite(gasUsed) || !Number.isFinite(gasPrice)) return;
        row.feeNative = String(gasUsed * gasPrice / 1e18);
        row.isError = receipt.status === "0x0" ? "1" : "0";
      }));
    }
  }
  const feesComplete = action !== "txlist" ||
    (Boolean(history.complete || explorer?.complete) && rows.every((row) => row.from !== address || hasIndexedFee(row)));
  if (!feesComplete) mergedWarnings.push("Some outgoing transaction fees were unavailable. Any displayed fee total is partial.");
  return {
    rows,
    complete: history.complete || Boolean(explorer?.complete),
    feesComplete,
    total: explorer?.total ?? history.total,
    warnings: mergedWarnings,
    errors: mergedErrors,
    source: history.rows.length || history.complete ? history.source : explorer?.source ?? history.source,
  };
};

const enrichMissingTimestamps = async (activities: RawActivity[]) => {
  const deadline = Date.now() + 10_000;
  const blockNumbers = [
    ...new Set(
      activities
        .filter((a) => a.timestamp <= 0 && a.blockNumber > 0)
        .map((a) => a.blockNumber)
    ),
  ].slice(0, 320);
  if (blockNumbers.length === 0) return false;

  const tsByBlock = new Map<number, number>();
  for (const row of activities) if (row.blockNumber > 0 && row.timestamp > 0) tsByBlock.set(row.blockNumber, row.timestamp);
  const missing = blockNumbers.filter((block) => !tsByBlock.has(block));
  const concurrency = 10;
  for (let i = 0; i < missing.length && Date.now() < deadline; i += concurrency) {
    const chunk = missing.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (blockNumber) => {
        const result = await jsonRpc("eth_getBlockByNumber", [
          `0x${blockNumber.toString(16)}`,
          false,
        ], Math.max(1, deadline - Date.now()));
        if (!result || typeof result !== "object") return;
        const blockTs = toHexInt(String((result as Record<string, unknown>).timestamp ?? "0x0"));
        if (blockTs > 0) tsByBlock.set(blockNumber, blockTs);
      })
    );
  }

  for (const activity of activities) {
    if (activity.timestamp > 0) continue;
    const blockTs = tsByBlock.get(activity.blockNumber);
    if (blockTs && blockTs > 0) activity.timestamp = blockTs;
  }
  return tsByBlock.size > 0;
};

const readDecimals = (value: unknown) => {
  if ((typeof value !== "string" || !/^\d+$/.test(value.trim())) && typeof value !== "number") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
};

const recoverTokenDecimals = async (rows: ExplorerRow[]) => {
  const known = new Map<string, number>();
  const missing = new Set<string>();
  const deadline = Date.now() + 8_000;
  const address = (row: ExplorerRow) => normalizeAddress(readStringKeys(row, ["contractAddress", "tokenAddress"]));
  for (const row of rows) {
    const token = address(row);
    if (!/^0x[0-9a-f]{40}$/.test(token)) continue;
    const decimals = readDecimals(row.tokenDecimal);
    if (decimals === null) missing.add(token);
    else known.set(token, decimals);
  }
  const unresolved = [...missing].filter((token) => !known.has(token)).slice(0, 32);
  for (let i = 0; i < unresolved.length && Date.now() < deadline; i += 8) {
    await Promise.all(unresolved.slice(i, i + 8).map(async (token) => {
      const raw = await jsonRpc("eth_call", [{ to: token, data: "0x313ce567" }, "latest"], Math.max(1, deadline - Date.now()));
      if (typeof raw !== "string" || !/^0x[0-9a-f]{64}$/i.test(raw)) return;
      const decimals = readDecimals(Number(raw));
      if (decimals !== null) known.set(token, decimals);
    }));
  }
  for (const row of rows) {
    if (readDecimals(row.tokenDecimal) === null) row.tokenDecimal = known.get(address(row));
  }
};

export const indexWalletActivity = async (walletAddress: string): Promise<HevmIndexerResult> => {
  const wallet = normalizeAddress(walletAddress);
  const out: RawActivity[] = [];
  const warnings: string[] = [];
  const errors: Array<{ stage: string; message: string }> = [];
  const dataSourcesUsed = new Set<string>();

  const [normalRes, tokenRes, internalRes] = await Promise.all([
    fetchExplorerAction("txlist", wallet),
    fetchExplorerAction("tokentx", wallet),
    fetchExplorerAction("txlistinternal", wallet),
  ]);

  dataSourcesUsed.add(normalRes.source);
  dataSourcesUsed.add(tokenRes.source);
  dataSourcesUsed.add(internalRes.source);
  warnings.push(...normalRes.warnings, ...tokenRes.warnings, ...internalRes.warnings);
  errors.push(...normalRes.errors, ...tokenRes.errors, ...internalRes.errors);

  const normalRows = normalRes.rows;
  const tokenRows = tokenRes.rows;
  await recoverTokenDecimals(tokenRows);
  const internalRows = internalRes.rows;
  let tokenPrecisionMissing = false;

  for (const row of normalRows) {
    const txHash = normalizeTxHash(readStringKeys(row, ["hash", "transactionHash"]));
    if (!txHash) continue;

    const timestamp = readTime(row);
    const blockNumber = readBlock(row);
    const from = normalizeAddress(readStringKeys(row, ["from"]));
    const to = normalizeAddress(readStringKeys(row, ["to"]));
    const amountRaw = String(row.value ?? "0");
    const amount = String(row.isError ?? "0") === "1" ? 0 : rawToFloat(amountRaw, 18);
    const methodId = readMethodId(row.input);
    const dir = direction(wallet, from, to);
    const source = normalRes.source.startsWith("etherscan_v2")
      ? "etherscan_v2_txlist"
      : normalRes.source.startsWith("hypurrtrace") ? "hypurrtrace_txlist"
        : normalRes.source.startsWith("hl_eco") ? "hl_eco_txlist" : "hyperevmscan_txlist";

    out.push({
      txHash,
      blockNumber,
      timestamp,
      from,
      to,
      type: "normal_tx",
      token: "HYPE",
      amountRaw,
      amount,
      feeNative: readGasFeeNative(row),
      direction: dir,
      methodId,
      source,
    });

    if (amount > 0) {
      out.push({
        txHash,
        blockNumber,
        timestamp,
        from,
        to,
        type: "native_transfer",
        token: "HYPE",
        amountRaw,
        amount,
        direction: dir,
        methodId,
        source,
      });
    }

    if (isBridgeSystemAddress(from) || isBridgeSystemAddress(to)) {
      out.push({
        txHash,
        blockNumber,
        timestamp,
        from,
        to,
        type: "bridge_event",
        token: "HYPE",
        amountRaw,
        amount,
        direction: dir,
        methodId,
        source,
      });
    }
  }

  for (const row of tokenRows) {
    const txHash = normalizeTxHash(readStringKeys(row, ["hash", "transactionHash"]));
    if (!txHash) continue;

    const from = normalizeAddress(readStringKeys(row, ["from"]));
    const to = normalizeAddress(readStringKeys(row, ["to"]));
    const tokenAddress = normalizeAddress(readStringKeys(row, ["contractAddress", "tokenAddress"]));
    const tokenSymbol = readStringKeys(row, ["tokenSymbol", "symbol"]).toUpperCase();
    const decimals = readDecimals(row.tokenDecimal);
    const amountRaw = String(row.value ?? "0");
    const validDecimals = decimals !== null;
    const amount = decimals !== null ? rawToFloat(amountRaw, decimals) : 0;
    if (!validDecimals && toFiniteNumber(amountRaw) > 0) tokenPrecisionMissing = true;
    const dir = direction(wallet, from, to);
    const source = tokenRes.source.startsWith("etherscan_v2")
      ? "etherscan_v2_tokentx"
      : tokenRes.source.startsWith("hypurrtrace") ? "hypurrtrace_tokentx" : "hl_eco_tokentx";
    const rawLogIndex = toFiniteNumber(row.logIndex);
    const logIndex = row.logIndex != null ? Math.floor(rawLogIndex) : undefined;

    out.push({
      txHash,
      blockNumber: readBlock(row),
      timestamp: readTime(row),
      from,
      to,
      contractAddress: tokenAddress,
      type: "erc20_transfer",
      token: tokenAddress || tokenSymbol,
      tokenSymbol: tokenSymbol || undefined,
      amountRaw,
      amount,
      direction: dir,
      logIndex,
      source,
    });

    if (isBridgeSystemAddress(from) || isBridgeSystemAddress(to) || isBridgeSystemAddress(tokenAddress)) {
      out.push({
        txHash,
        blockNumber: readBlock(row),
        timestamp: readTime(row),
        from,
        to,
        contractAddress: tokenAddress,
        type: "bridge_event",
        token: tokenAddress || tokenSymbol,
        tokenSymbol: tokenSymbol || undefined,
        amountRaw,
        amount,
        direction: dir,
        logIndex,
        source,
      });
    }
  }

  for (const row of internalRows) {
    if (String(row.isError ?? "0") === "1") continue;
    const txHash = normalizeTxHash(readStringKeys(row, ["hash", "transactionHash", "transactionHash"]));
    if (!txHash) continue;

    const from = normalizeAddress(readStringKeys(row, ["from"]));
    const to = normalizeAddress(readStringKeys(row, ["to"]));
    const amountRaw = String(row.value ?? "0");
    const amount = String(row.isError ?? "0") === "1" ? 0 : rawToFloat(amountRaw, 18);
    const dir = direction(wallet, from, to);
    const source = internalRes.source.startsWith("etherscan_v2")
      ? "etherscan_v2_internal"
      : internalRes.source.startsWith("hypurrtrace") ? "hypurrtrace_internal" : "hl_eco_internal";

    out.push({
      txHash,
      blockNumber: readBlock(row),
      timestamp: readTime(row),
      from,
      to,
      type: "internal_transfer",
      token: "HYPE",
      amountRaw,
      amount,
      direction: dir,
      traceId: readStringKeys(row, ["traceId", "trace_id", "index"]),
      source,
    });

    if (isBridgeSystemAddress(from) || isBridgeSystemAddress(to)) {
      out.push({
        txHash,
        blockNumber: readBlock(row),
        timestamp: readTime(row),
        from,
        to,
        type: "bridge_event",
        token: "HYPE",
        amountRaw,
        amount,
        direction: dir,
        traceId: readStringKeys(row, ["traceId", "trace_id", "index"]),
        source,
      });
    }
  }

  const rpcBlocksUsed = await enrichMissingTimestamps(out);
  if (rpcBlocksUsed) dataSourcesUsed.add("rpc:eth_getBlockByNumber");

  const activities = dedupeActivities(out).filter((a) => a.timestamp > 0);
  const missingTimestamps = out.some((a) => a.timestamp <= 0);
  if (missingTimestamps) warnings.push("Some activity was excluded because its block timestamp could not be recovered.");
  if (tokenPrecisionMissing) warnings.push("Some ERC-20 transfers lack token precision and were excluded from USD calculations.");
  if (activities.length === 0) {
    warnings.push("No HEVM activity detected from explorer sources.");
  }

  return {
    activities,
    warnings,
    errors,
    dataSourcesUsed: [...dataSourcesUsed],
    coverage: { normal: normalRes.complete && !missingTimestamps,
      tokens: tokenRes.complete && !out.some((a) => a.type === "erc20_transfer" && a.timestamp <= 0),
      internal: internalRes.complete, fees: normalRes.feesComplete },
    tokenPrecisionComplete: !tokenPrecisionMissing,
    normalTotal: normalRes.total,
  };
};
