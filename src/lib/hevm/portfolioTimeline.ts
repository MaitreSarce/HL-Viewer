import { normalizeAddress } from "@/lib/dashboard/shared";
import { PortfolioSegment, Position, PriceContext, PriceResult, RawActivity } from "@/lib/hevm/types";

const DAY = 86_400;
const EPSILON = 1e-10;

type PriceRequest = { token: string; timestamp: number };
type TimelineArgs = {
  wallet: string;
  activities: RawActivity[];
  startTimestamp: number;
  endTimestamp: number;
  priceContext: PriceContext;
  warmup?: (entries: PriceRequest[]) => Promise<void>;
  nativeFeesComplete?: boolean;
  allowPartial?: boolean;
  skipAssets?: Set<string>;
};

type Timeline = {
  segments: PortfolioSegment[];
  currentPositions: Position[];
  currentPortfolioUsd: number;
  excludedAssets: string[];
  reason?: "price-unavailable" | "work-limit" | "native-history-incomplete";
};

const usablePrice = (price: PriceResult) =>
  price.priceUsd !== null && Number.isFinite(price.priceUsd) && price.priceUsd > 0 &&
  price.source !== "fallback_current" && price.source !== "missing";

const nativeKey = (row: RawActivity) =>
  JSON.stringify([row.txHash, row.from, row.to, row.amount]);

const balanceDeltas = (activities: RawActivity[], wallet: string, start: number, end: number) => {
  const events = new Map<number, Map<string, number>>();
  const roots = new Set(activities.filter((row) => row.type === "native_transfer").map(nativeKey));
  for (const row of activities) {
    if (!Number.isFinite(row.timestamp) || row.timestamp < start || row.timestamp > end) continue;
    const incoming = row.to === wallet;
    const outgoing = row.from === wallet;
    let asset = "HYPE";
    let delta = 0;
    if (row.type === "normal_tx" && outgoing) {
      delta = -(row.feeNative ?? 0);
    } else if (incoming !== outgoing) {
      if (row.type === "erc20_transfer") {
        asset = row.contractAddress || row.token || "";
        if (!/^0x[0-9a-f]{40}$/i.test(asset)) continue;
      } else if (row.type === "internal_transfer") {
        if ((row.traceId === "0" || row.traceId === "") && roots.has(nativeKey(row))) continue;
      } else if (row.type !== "native_transfer") {
        continue;
      }
      delta = (incoming ? 1 : -1) * (row.amount ?? 0);
    }
    if (!Number.isFinite(delta) || delta === 0) continue;
    const changes = events.get(row.timestamp) ?? new Map<string, number>();
    changes.set(asset, (changes.get(asset) ?? 0) + delta);
    events.set(row.timestamp, changes);
  }
  return events;
};

export const hasTwabTransferHistory = (coverage: { normal: boolean; tokens: boolean; internal: boolean }) =>
  coverage.normal && coverage.tokens && coverage.internal;

export async function buildPortfolioTimeline(args: TimelineArgs): Promise<Timeline> {
  const { startTimestamp: start, endTimestamp: end, priceContext } = args;
  const empty = { segments: [], currentPositions: [], currentPortfolioUsd: 0, excludedAssets: [] };
  if (start <= 0 || end <= start) return empty;

  const events = balanceDeltas(args.activities, normalizeAddress(args.wallet), start, end);
  const missingNativeFees = args.nativeFeesComplete === false && [...events.values()].some((changes) => changes.has("HYPE"));
  if (missingNativeFees && !args.allowPartial) {
    return { ...empty, reason: "native-history-incomplete", excludedAssets: ["HYPE"] };
  }
  const timestamps = new Set([start, end, ...events.keys()]);
  for (let day = (Math.floor(start / DAY) + 1) * DAY; day < end; day += DAY) timestamps.add(day);

  const times = [...timestamps].sort((a, b) => a - b);
  const balances = new Map<string, number>();
  const negativeAssets = new Set<string>();
  const excludedAssets = new Set<string>(args.skipAssets);
  if (missingNativeFees) excludedAssets.add("HYPE");
  const priceRequests = new Map<string, PriceRequest>();
  const snapshots: Array<Map<string, number>> = [];
  let positionsProcessed = 0;

  for (const time of times) {
    for (const [asset, delta] of events.get(time) ?? []) {
      if (excludedAssets.has(asset)) continue;
      const amount = (balances.get(asset) ?? 0) + delta;
      if (amount < -EPSILON) negativeAssets.add(asset);
      if (Math.abs(amount) <= EPSILON) balances.delete(asset);
      else balances.set(asset, amount);
    }
    const snapshot = new Map<string, number>();
    for (const [token, amount] of balances) {
      if (amount <= EPSILON) continue;
      snapshot.set(token, amount);
      if (time < end) {
        const timestamp = Math.floor(time / DAY) * DAY;
        priceRequests.set(`${token}:${timestamp}`, { token, timestamp });
      }
    }
    positionsProcessed += snapshot.size;
    if (priceRequests.size > 80_000 || positionsProcessed > 600_000) {
      return { ...empty, reason: "work-limit" };
    }
    snapshots.push(snapshot);
  }

  if (negativeAssets.has("HYPE") && !args.allowPartial) {
    return { ...empty, reason: "native-history-incomplete", excludedAssets: ["HYPE"] };
  }
  for (const token of negativeAssets) excludedAssets.add(token);
  const excludedBalances = new Set(excludedAssets);
  const requests = [...priceRequests.values()].filter((entry) => !negativeAssets.has(entry.token));
  await args.warmup?.(requests);
  const prices = new Map<string, PriceResult>();
  for (let offset = 0; offset < requests.length; offset += 8) {
    await Promise.all(requests.slice(offset, offset + 8).map(async ({ token, timestamp }) => {
      const price = await priceContext.resolvePriceUsd(token, timestamp);
      if (!usablePrice(price)) {
        excludedAssets.add(token);
        if (!args.allowPartial) excludedBalances.add(token);
      } else prices.set(`${token}:${timestamp}`, price);
    }));
  }

  // A known balance whose ledger or daily price history is incomplete is excluded for the entire period.
  const segments: PortfolioSegment[] = [];
  let currentPositions: Position[] = [];
  let currentPortfolioUsd = 0;
  let pricedHistoricalBalance = false;
  for (let index = 0; index < times.length; index += 1) {
    const timestamp = times[index];
    const priceTimestamp = timestamp === end ? end - 1 : timestamp;
    const day = Math.floor(priceTimestamp / DAY) * DAY;
    const positions: Position[] = [];
    const priceSources: PriceResult[] = [];
    let totalUsd = 0;
    for (const [asset, amount] of snapshots[index]) {
      if (excludedBalances.has(asset)) continue;
      const price = prices.get(`${asset}:${day}`);
      if (!price?.priceUsd) continue;
      const valueUsd = amount * price.priceUsd;
      if (!Number.isFinite(valueUsd)) continue;
      totalUsd += valueUsd;
      positions.push({ protocol: "wallet", category: "wallet_balance", asset, amount, valueUsd, blockNumber: 0, timestamp, source: "wallet_balance" });
      priceSources.push(price);
    }
    const endTimestamp = times[index + 1];
    if (endTimestamp === undefined) {
      currentPositions = positions;
      currentPortfolioUsd = totalUsd;
      continue;
    }
    if (positions.length > 0) pricedHistoricalBalance = true;
    const durationSeconds = endTimestamp - timestamp;
    segments.push({ startTimestamp: timestamp, endTimestamp, durationSeconds, totalUsd, contribution: totalUsd * durationSeconds, positions, priceSources });
  }

  if ((!pricedHistoricalBalance && excludedAssets.size > 0) || (!args.allowPartial && excludedAssets.has("HYPE"))) {
    return { ...empty, excludedAssets: [...excludedAssets], reason: "price-unavailable" };
  }
  return { segments, currentPositions, currentPortfolioUsd, excludedAssets: [...excludedAssets] };
}
