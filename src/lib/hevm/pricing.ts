import { PriceContext, PriceResult } from "@/lib/hevm/types";

const DEFILLAMA_COINS_CURRENT = "https://coins.llama.fi/prices/current";
const DEFILLAMA_HIST = "https://coins.llama.fi/prices/historical";
const DEFILLAMA_BATCH_HIST = "https://coins.llama.fi/batchHistorical";
const DEFILLAMA_CHART = "https://coins.llama.fi/chart";
const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info";
const COINGECKO_SIMPLE = "https://api.coingecko.com/api/v3/simple/price";
const COINGECKO_HISTORY = "https://api.coingecko.com/api/v3/coins/hyperliquid/history";
const COINGECKO_HISTORY_BASE = "https://api.coingecko.com/api/v3/coins";
const FETCH_TIMEOUT_MS = 5000;

const STABLES = new Set(["USDC", "USDT", "DAI", "USD0", "USDH", "USDHL", "USDE", "USDT0", "FDUSD", "USDP", "FEUSD", "LIMUSD"]);
const COINGECKO_SYMBOL_ID = new Map<string, string>([
  ["HYPE", "hyperliquid"],
  ["WHYPE", "hyperliquid"],
  ["USOL", "solana"],
  ["UETH", "ethereum"],
  ["UBTC", "bitcoin"],
  ["SOL", "solana"],
  ["ETH", "ethereum"],
  ["BTC", "bitcoin"],
]);
const LEGACY_VOLUME_COINGECKO_SYMBOL_ID = new Map<string, string>([
  ["HYPE", "hyperliquid"],
  ["WHYPE", "hyperliquid"],
  ["USOL", "unit-solana"],
  ["UETH", "unit-ethereum"],
  ["UBTC", "unit-bitcoin"],
  ["SOL", "solana"],
  ["ETH", "ethereum"],
  ["BTC", "bitcoin"],
]);
const HYPERLIQUID_CANDLE_SYMBOLS = new Map<string, string>([
  ["HYPE", "HYPE"],
  ["WHYPE", "HYPE"],
]);
const WRAPPED_HYPE = "0X5555555555555555555555555555555555555555";

type HyperliquidSpotContext = {
  symbolToCurrentUsd: Map<string, number>;
  aliasToSymbol: Map<string, string>;
  addressToSymbol: Map<string, string>;
};

type SpotMetaTokenRow = {
  index?: number;
  name?: string;
  evmContract?: {
    address?: string;
  } | null;
};

type SpotMetaPairRow = {
  index?: number;
  tokens?: unknown;
  name?: string;
};

const normalizeToken = (token: string) => token.trim().toUpperCase();
const isAddress = (token: string) => token.startsWith("0X") && token.length === 42;
const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : null;
const aliasKey = (token: string) => normalizeToken(token).replaceAll("₮", "T").replace(/[^A-Z0-9]/g, "");
const toNumber = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const setSymbolAlias = (
  aliasToSymbol: Map<string, string>,
  symbol: string
) => {
  const normalized = normalizeToken(symbol);
  if (!normalized) return;
  aliasToSymbol.set(normalized, normalized);
  const alias = aliasKey(normalized);
  if (alias) aliasToSymbol.set(alias, normalized);
};
const isStableLikeSymbol = (symbol: string) => {
  const normalized = normalizeToken(symbol);
  if (STABLES.has(normalized)) return true;
  const alias = aliasKey(normalized);
  return alias === "USDT0" || alias === "USDT" || alias === "USDC" || alias === "DAI" || alias === "USDE";
};

const toCoinKeys = (token: string, legacyVolumeMode = false) => {
  const t = normalizeToken(token);
  if (t === "HYPE" || t === "WHYPE") return ["coingecko:hyperliquid", "hyperevm:0x5555555555555555555555555555555555555555"];
  if (legacyVolumeMode) {
    if (isAddress(t)) return [`hyperevm:${t.toLowerCase()}`, `hyperliquid:${t.toLowerCase()}`];
    return [`coingecko:${t.toLowerCase()}`, `symbol:${t.toLowerCase()}`];
  }
  if (t === "UETH") return ["coingecko:ethereum"];
  if (t === "USOL") return ["coingecko:solana"];
  if (t === "UBTC") return ["coingecko:bitcoin"];
  if (isAddress(t)) return [`hyperevm:${t.toLowerCase()}`, `hyperliquid:${t.toLowerCase()}`];
  return [`coingecko:${t.toLowerCase()}`, `symbol:${t.toLowerCase()}`];
};

type PriceError = {
  token?: string;
  timestamp?: number;
  source: string;
  error: string;
};

const parseDefiLlamaPrice = (payload: unknown, coinKey: string): number | null => {
  const coins = asRecord(asRecord(payload)?.coins);
  const row = asRecord(coins?.[coinKey]);
  const p = typeof row?.price === "number" ? row.price : null;
  return p && Number.isFinite(p) && p > 0 ? p : null;
};

const toCoinGeckoDateParam = (timestampSec: number) => {
  const d = new Date(timestampSec * 1000);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const year = d.getUTCFullYear();
  return `${day}-${month}-${year}`;
};

type PriceContextOptions = {
  legacyVolumeMode?: boolean;
  twabMode?: boolean;
  deadlineMs?: number;
};

export const createPriceContext = async (options: PriceContextOptions = {}): Promise<{
  context: PriceContext;
  warmup: (entries: Array<{ token: string; timestamp: number }>) => Promise<void>;
  ignoredTokens: Array<{ token: string; timestamp: number }>;
  priceErrors: PriceError[];
}> => {
  const legacyVolumeMode = options.legacyVolumeMode === true;
  const symbolIdMap = legacyVolumeMode ? LEGACY_VOLUME_COINGECKO_SYMBOL_ID : COINGECKO_SYMBOL_ID;
  const ignoredTokens: Array<{ token: string; timestamp: number }> = [];
  const priceErrors: PriceError[] = [];
  const cache = new Map<string, PriceResult>();
  const ignoredSet = new Set<string>();
  const permanentlyMissingTokens = new Set<string>();
  const fallbackCurrentByToken = new Map<string, number>();
  const aliasByToken = new Map<string, string>();
  const addressToSymbol = new Map<string, string>();
  const pricedTokenAttempts = new Set<string>();
  const hyperliquidCandleHistory = new Map<string, Promise<Map<number, number>>>();
  const maxDistinctTokenLookups = 120;
  let hyperliquidContextPromise: Promise<HyperliquidSpotContext | null> | null = null;

  const bucketTimestamp = (timestamp: number) => Math.floor(Math.max(0, timestamp) / 86400) * 86400;

  const pushIgnored = (token: string, timestamp: number) => {
    const key = `${token}:${timestamp}`;
    if (ignoredSet.has(key)) return;
    ignoredSet.add(key);
    ignoredTokens.push({ token, timestamp });
  };

  const safeFetchJson = async (url: string, init?: RequestInit) => {
    const remaining = (options.deadlineMs ?? Infinity) - Date.now();
    if (remaining <= 0) return null;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), Math.min(FETCH_TIMEOUT_MS, remaining));
    try {
      const response = await fetch(url, { cache: "no-store", ...init, signal: controller.signal });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  const getHyperliquidSpotContext = async (): Promise<HyperliquidSpotContext | null> => {
    if (hyperliquidContextPromise) return hyperliquidContextPromise;
    hyperliquidContextPromise = (async () => {
      const [spotMetaPayload, allMidsPayload] = await Promise.all([
        safeFetchJson(HYPERLIQUID_INFO_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "spotMeta" }),
        }),
        safeFetchJson(HYPERLIQUID_INFO_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "allMids" }),
        }),
      ]);

      const spotMeta = asRecord(spotMetaPayload);
      const midsObj = asRecord(allMidsPayload);
      if (!spotMeta || !midsObj) return null;

      const symbolToCurrentUsd = new Map<string, number>();
      const aliasToSymbol = new Map<string, string>();
      const addressMap = new Map<string, string>();

      const tokenByIndex = new Map<number, string>();
      const tokens = Array.isArray(spotMeta.tokens) ? (spotMeta.tokens as SpotMetaTokenRow[]) : [];
      for (const token of tokens) {
        if (typeof token.index !== "number") continue;
        const symbol = normalizeToken(String(token.name ?? ""));
        if (!symbol) continue;
        tokenByIndex.set(Math.floor(token.index), symbol);
        setSymbolAlias(aliasToSymbol, symbol);
        const addr = normalizeToken(String(token.evmContract?.address ?? ""));
        if (isAddress(addr)) addressMap.set(addr.toLowerCase(), symbol);
      }

      for (const [key, value] of Object.entries(midsObj)) {
        const price = toNumber(value);
        if (price <= 0) continue;
        const normalizedKey = normalizeToken(key);
        if (!normalizedKey || normalizedKey.startsWith("@") || normalizedKey.startsWith("#")) continue;
        if (!symbolToCurrentUsd.has(normalizedKey)) symbolToCurrentUsd.set(normalizedKey, price);
        setSymbolAlias(aliasToSymbol, normalizedKey);
      }

      const edges: Array<{ base: string; quote: string; mid: number }> = [];
      const universe = Array.isArray(spotMeta.universe) ? (spotMeta.universe as SpotMetaPairRow[]) : [];
      for (const pair of universe) {
        if (typeof pair.index !== "number") continue;
        const idx = Math.floor(pair.index);
        const mid = toNumber(midsObj[`@${idx}`]);
        if (mid <= 0) continue;

        const tokensRaw = Array.isArray(pair.tokens) ? pair.tokens : [];
        if (tokensRaw.length < 2) continue;
        const baseIdx = Math.floor(toNumber(tokensRaw[0]));
        const quoteIdx = Math.floor(toNumber(tokensRaw[1]));
        const base = tokenByIndex.get(baseIdx);
        const quote = tokenByIndex.get(quoteIdx);
        if (!base || !quote) continue;
        edges.push({ base, quote, mid });
        setSymbolAlias(aliasToSymbol, base);
        setSymbolAlias(aliasToSymbol, quote);
      }

      for (const stable of STABLES) {
        symbolToCurrentUsd.set(stable, 1);
        setSymbolAlias(aliasToSymbol, stable);
      }

      for (let iter = 0; iter < 8; iter += 1) {
        let changed = false;
        for (const edge of edges) {
          const basePx = symbolToCurrentUsd.get(edge.base);
          const quotePx = symbolToCurrentUsd.get(edge.quote);

          if (quotePx && quotePx > 0 && !basePx) {
            const v = edge.mid * quotePx;
            if (Number.isFinite(v) && v > 0) {
              symbolToCurrentUsd.set(edge.base, v);
              changed = true;
            }
          }

          if (basePx && basePx > 0 && !quotePx) {
            const v = basePx / edge.mid;
            if (Number.isFinite(v) && v > 0) {
              symbolToCurrentUsd.set(edge.quote, v);
              changed = true;
            }
          }
        }
        if (!changed) break;
      }

      return { symbolToCurrentUsd, aliasToSymbol, addressToSymbol: addressMap };
    })();

    return hyperliquidContextPromise;
  };

  const seedHyperliquidFallbacks = async () => {
    const context = await getHyperliquidSpotContext();
    if (!context) return;

    for (const [symbol, price] of context.symbolToCurrentUsd.entries()) {
      if (!Number.isFinite(price) || price <= 0) continue;
      const normalized = normalizeToken(symbol);
      fallbackCurrentByToken.set(normalized, price);
      const alias = aliasKey(normalized);
      if (alias) aliasByToken.set(alias, normalized);
    }

    for (const [alias, symbol] of context.aliasToSymbol.entries()) {
      const normalizedSymbol = normalizeToken(symbol);
      if (!normalizedSymbol) continue;
      aliasByToken.set(alias, normalizedSymbol);
      aliasByToken.set(normalizeToken(alias), normalizedSymbol);
    }

    for (const [address, symbol] of context.addressToSymbol.entries()) {
      addressToSymbol.set(address.toLowerCase(), normalizeToken(symbol));
    }
  };

  const resolveViaDefiLlama = async (token: string, timestamp: number): Promise<PriceResult | null> => {
    for (const coinKey of toCoinKeys(token, legacyVolumeMode)) {
      const payload = await safeFetchJson(`${DEFILLAMA_HIST}/${timestamp}/${encodeURIComponent(coinKey)}`);
      const price = payload ? parseDefiLlamaPrice(payload, coinKey) : null;
      if (price !== null) {
        return { token, timestamp, priceUsd: price, source: "defillama" };
      }
    }
    return null;
  };

  const getHyperliquidDailyCandles = (coin: string) => {
    if (hyperliquidCandleHistory.has(coin)) return hyperliquidCandleHistory.get(coin)!;
    const promise = (async () => {
      const startTime = Date.UTC(2024, 0, 1);
      const endTime = Date.now() + 86400000;
      const prices = new Map<number, number>();
      const payload = await safeFetchJson(HYPERLIQUID_INFO_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "candleSnapshot",
          req: {
            coin,
            interval: "1d",
            startTime,
            endTime,
          },
        }),
      });
      const candles = Array.isArray(payload) ? payload : [];
      for (const candle of candles) {
        const t = Math.floor(Number(candle?.t ?? 0) / 1000);
        const close = Number((options.twabMode ? candle?.o : candle?.c) ?? 0);
        if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(close) || close <= 0) continue;
        prices.set(bucketTimestamp(t), close);
      }
      return prices;
    })();
    hyperliquidCandleHistory.set(coin, promise);
    return promise;
  };

  const resolveViaHyperliquidCandles = async (token: string, timestamp: number): Promise<PriceResult | null> => {
    const coin = HYPERLIQUID_CANDLE_SYMBOLS.get(token);
    if (!coin) return null;
    const dayStart = bucketTimestamp(timestamp);
    const prices = await getHyperliquidDailyCandles(coin);
    let priceDay = dayStart;
    let close = prices.get(priceDay) ?? null;
    if (close === null) {
      const prior = [...prices.keys()].filter((t) => t <= dayStart).sort((a, b) => b - a)[0];
      close = prior ? prices.get(prior) ?? null : null;
      if (prior) priceDay = prior;
    }
    const priceUsd = Number(close ?? 0);
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null;
    return { token, timestamp: options.twabMode ? priceDay : dayStart, priceUsd, source: "onchain" };
  };

  const lookupDeadline = Date.now() + 55_000;
  const resolvePriceUsd = async (token: string, timestamp: number): Promise<PriceResult> => {
    await seedHyperliquidFallbacks();

    const input = normalizeToken(token || "HYPE");
    let symbol = input;
    if (options.twabMode && input === WRAPPED_HYPE) {
      symbol = "WHYPE";
    } else if (isAddress(input)) {
      const mapped = addressToSymbol.get(input.toLowerCase());
      if (mapped && (!options.twabMode || (isStableLikeSymbol(mapped) && mapped !== "LIMUSD"))) symbol = mapped;
    } else {
      const alias = aliasByToken.get(aliasKey(input)) || aliasByToken.get(input);
      if (alias) symbol = alias;
    }

    const ts = bucketTimestamp(timestamp);
    const key = `${symbol}:${ts}`;
    if (cache.has(key)) return cache.get(key)!;

    if (isStableLikeSymbol(symbol)) {
      const result: PriceResult = { token: symbol, timestamp: ts, priceUsd: 1, source: "stablecoin" };
      cache.set(key, result);
      return result;
    }

    if (options.twabMode) {
      const historical = await resolveViaHyperliquidCandles(symbol, ts);
      if (historical && ts - historical.timestamp <= 3 * 86400) {
        cache.set(key, historical);
        return historical;
      }
      pushIgnored(symbol, ts);
      return { token: symbol, timestamp: ts, priceUsd: null, source: "missing" };
    }

    if (permanentlyMissingTokens.has(symbol) || Date.now() > lookupDeadline) {
      pushIgnored(symbol, ts);
      const missing: PriceResult = { token: symbol, timestamp: ts, priceUsd: null, source: "missing" };
      cache.set(key, missing);
      return missing;
    }

    if (!pricedTokenAttempts.has(symbol)) {
      if (pricedTokenAttempts.size >= maxDistinctTokenLookups) {
        permanentlyMissingTokens.add(symbol);
        pushIgnored(symbol, ts);
        const missing: PriceResult = { token: symbol, timestamp: ts, priceUsd: null, source: "missing" };
        cache.set(key, missing);
        return missing;
      }
      pricedTokenAttempts.add(symbol);
    }

    if (!legacyVolumeMode) {
      const hyperliquidHistorical = await resolveViaHyperliquidCandles(symbol, ts);
      if (hyperliquidHistorical) {
        cache.set(key, hyperliquidHistorical);
        return hyperliquidHistorical;
      }
    }

    const historical = await resolveViaDefiLlama(symbol, ts);
    if (historical) {
      cache.set(key, historical);
      return historical;
    }

    const coingeckoId = symbolIdMap.get(symbol);
    if (coingeckoId) {
      try {
        const dateParam = toCoinGeckoDateParam(ts);
        const endpoint =
          coingeckoId === "hyperliquid"
            ? COINGECKO_HISTORY
            : `${COINGECKO_HISTORY_BASE}/${encodeURIComponent(coingeckoId)}/history`;
        const payload = await safeFetchJson(`${endpoint}?date=${dateParam}&localization=false`);
        const price = Number(payload?.market_data?.current_price?.usd ?? 0);
        if (Number.isFinite(price) && price > 0) {
          const result: PriceResult = { token: symbol, timestamp: ts, priceUsd: price, source: "onchain" };
          cache.set(key, result);
          fallbackCurrentByToken.set(symbol, price);
          return result;
        }
      } catch (error) {
        priceErrors.push({ token: symbol, timestamp: ts, source: "onchain", error: String(error) });
      }
    }

    const tokenFallback = fallbackCurrentByToken.get(symbol);
    if (tokenFallback && Number.isFinite(tokenFallback) && tokenFallback > 0) {
      const result: PriceResult = { token: symbol, timestamp: ts, priceUsd: tokenFallback, source: "fallback_current" };
      cache.set(key, result);
      return result;
    }

    try {
      if (coingeckoId === "hyperliquid") {
        const payload = await safeFetchJson(`${COINGECKO_SIMPLE}?ids=hyperliquid&vs_currencies=usd`);
        if (payload) {
          const price = Number(payload?.hyperliquid?.usd ?? 0);
          if (Number.isFinite(price) && price > 0) {
            fallbackCurrentByToken.set(symbol, price);
            const result: PriceResult = { token: symbol, timestamp: ts, priceUsd: price, source: "fallback_current" };
            cache.set(key, result);
            return result;
          }
        }
      }

      for (const coinKey of toCoinKeys(symbol, legacyVolumeMode)) {
        const payload = await safeFetchJson(`${DEFILLAMA_COINS_CURRENT}/${encodeURIComponent(coinKey)}`);
        const price = payload ? parseDefiLlamaPrice(payload, coinKey) : null;
        if (price !== null) {
          fallbackCurrentByToken.set(symbol, price);
          const result: PriceResult = { token: symbol, timestamp: ts, priceUsd: price, source: "fallback_current" };
          cache.set(key, result);
          return result;
        }
      }
    } catch (error) {
      priceErrors.push({ token: symbol, timestamp: ts, source: "fallback_current", error: String(error) });
    }

    permanentlyMissingTokens.add(symbol);
    pushIgnored(symbol, ts);
    const missing: PriceResult = { token: symbol, timestamp: ts, priceUsd: null, source: "missing" };
    cache.set(key, missing);
    return missing;
  };

  const warmup = async (entries: Array<{ token: string; timestamp: number }>) => {
    await seedHyperliquidFallbacks();
    const dedup = new Map<string, { token: string; timestamp: number }>();
    for (const entry of entries) {
      const rawToken = normalizeToken(entry.token || "HYPE");
      let token = aliasByToken.get(aliasKey(rawToken)) ?? aliasByToken.get(rawToken) ?? rawToken;
      if (isAddress(rawToken)) {
        const mapped = addressToSymbol.get(rawToken.toLowerCase());
        token = mapped && (!options.twabMode || (isStableLikeSymbol(mapped) && mapped !== "LIMUSD")) ? mapped : rawToken;
      }
      if (options.twabMode && rawToken === WRAPPED_HYPE) token = "WHYPE";
      const timestamp = bucketTimestamp(entry.timestamp);
      dedup.set(`${token}:${timestamp}`, { token, timestamp });
    }

    const entriesToPrice = [...dedup.values()];
    if (options.twabMode) {
      const byWindow = new Map<number, Map<string, number[]>>();
      const windowSeconds = 120 * 86400;
      for (const { token, timestamp } of entriesToPrice) {
        if (isStableLikeSymbol(token) || cache.has(`${token}:${timestamp}`)) continue;
        const bucket = Math.floor(timestamp / windowSeconds) * windowSeconds;
        const tokens = byWindow.get(bucket) ?? new Map<string, number[]>();
        const times = tokens.get(token) ?? [];
        times.push(timestamp);
        tokens.set(token, times);
        byWindow.set(bucket, tokens);
      }
      const chartJobs = [...byWindow.values()].flatMap((tokens) => {
        const jobs: Array<Array<[string, number[]]>> = [];
        const rows = [...tokens.entries()];
        for (let i = 0; i < rows.length; i += 4) jobs.push(rows.slice(i, i + 4));
        return jobs;
      });
      const deadline = Math.min(Date.now() + 42_000, options.deadlineMs ?? Infinity);
      for (let i = 0; i < Math.min(chartJobs.length, 200) && Date.now() < deadline; i += 8) {
        await Promise.all(chartJobs.slice(i, i + 8).map(async (batch) => {
          const requested = batch.flatMap(([, times]) => times);
          const start = Math.min(...requested);
          const span = (Math.max(...requested) - start) / 86400 + 1;
          // DeFiLlama limits the aggregate point count across coins.
          const keys = batch.map(([token]) => toCoinKeys(token)[0]).join(",");
          const payload = await safeFetchJson(`${DEFILLAMA_CHART}/${keys}?start=${start}&span=${span}&period=1d&searchWidth=12h`);
          const series = (payload as { coins?: Record<string, { prices?: Array<{ timestamp: number; price: number }> }> } | null)?.coins;
          for (const [token, times] of batch) {
            const nearest = new Map<number, { timestamp: number; price: number }>();
            for (const point of series?.[toCoinKeys(token)[0]]?.prices ?? []) {
              if (!Number.isFinite(point.timestamp) || !Number.isFinite(point.price) || point.price <= 0) continue;
              const time = Math.round(point.timestamp / 86400) * 86400;
              const current = nearest.get(time);
              if (!current || Math.abs(point.timestamp - time) < Math.abs(current.timestamp - time)) nearest.set(time, point);
            }
            for (const time of times) {
              const p = nearest.get(time);
              if (p) cache.set(`${token}:${time}`, { token, timestamp: p.timestamp, priceUsd: p.price, source: "defillama" });
            }
          }
        }));
      }
      return;
    }
    const sample = entriesToPrice.slice(0, legacyVolumeMode ? 500 : 2000);
    if (sample.length === 0) return;

    // The batch endpoint returns a series per coin, not one price for the whole interval.
    const batches: Array<typeof sample> = [];
    for (let i = 0; i < sample.length; i += 100) batches.push(sample.slice(i, i + 100));
    for (let i = 0; i < batches.length; i += 4) {
      await Promise.all(batches.slice(i, i + 4).map(async (batch) => {
        const requested: Record<string, number[]> = {};
        for (const entry of batch) {
          if (isStableLikeSymbol(entry.token)) continue;
          for (const key of toCoinKeys(entry.token, legacyVolumeMode)) {
            (requested[key] ??= []).push(entry.timestamp);
          }
        }
        if (!Object.keys(requested).length) return;
        const params = new URLSearchParams({ coins: JSON.stringify(requested), searchWidth: "12h" });
        const payload = await safeFetchJson(`${DEFILLAMA_BATCH_HIST}?${params}`);
        const items = (payload as { coins?: Record<string, { prices?: Array<{ timestamp: number; price: number }> }> } | null)?.coins;
        if (!items) return;
        for (const entry of batch) {
          for (const coinKey of toCoinKeys(entry.token, legacyVolumeMode)) {
            const price = (items[coinKey]?.prices ?? []).reduce<{ timestamp: number; price: number } | null>((best, row) => {
              const distance = Math.abs(row.timestamp - entry.timestamp);
              if (!Number.isFinite(row.price) || row.price <= 0 || distance > 43_200) return best;
              return !best || distance < Math.abs(best.timestamp - entry.timestamp) ? row : best;
            }, null);
            if (!price) continue;
            cache.set(`${entry.token}:${entry.timestamp}`, {
              token: entry.token, timestamp: price.timestamp, priceUsd: price.price, source: "defillama",
            });
            break;
          }
        }
      }));
    }
  };

  return {
    context: { resolvePriceUsd },
    warmup,
    ignoredTokens,
    priceErrors,
  };
};

export const createLegacyVolumePriceContext = (deadlineMs?: number) => createPriceContext({ legacyVolumeMode: true, deadlineMs });
