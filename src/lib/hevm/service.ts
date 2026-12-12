import { buildAdapters } from "@/lib/hevm/adapters";
import { buildArchivedAccountPositions } from "@/lib/hevm/accountPositions";
import { indexWalletActivity } from "@/lib/hevm/indexer";
import {
  calculateActivePeriods,
  calculateBridgeVolume,
  calculateFeesPaidUsd,
  calculateTxCounts,
  calculateTwabUsd,
  calculateUniqueContracts,
  calculateVolumeUsd,
  calculateWalletAge,
} from "@/lib/hevm/metrics";
import { buildPortfolioTimeline, hasTwabTransferHistory } from "@/lib/hevm/portfolioTimeline";
import { createPositionArchive } from "@/lib/hevm/positionArchive";
import { buildPositionIntervals, loadPositionTransfers } from "@/lib/hevm/positionLedger";
import { addExposuresToTimeline, Exposure, valuePositionIntervals } from "@/lib/hevm/positionValuation";
import { createLegacyVolumePriceContext, createPriceContext } from "@/lib/hevm/pricing";
import { fetchProtocolRegistry } from "@/lib/hevm/protocolRegistry";
import { ClassifiedActivity, HevmDashboardStats, RawActivity } from "@/lib/hevm/types";

const HYPEREVMSCAN_TXS_URL = "https://hyperevmscan.io/txs";
const FETCH_TIMEOUT_MS = 6000;
const TWAB_SNAPSHOT_GRANULARITY_SECONDS = 3600;
const HEVM_STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const HEVM_STATS_CACHE_MAX_SIZE = 200;

export class HevmHistoryUnavailableError extends Error {
  constructor() {
    super("HyperEVM history is temporarily unavailable from the explorers. Please retry HEVM.");
    this.name = "HevmHistoryUnavailableError";
  }
}

type HevmStatsCacheEntry = {
  expiresAtMs: number;
  value: HevmDashboardStats;
};

const hevmStatsCache = new Map<string, HevmStatsCacheEntry>();

const toStableTwabSnapshotTimestamp = (timestampSec: number) => {
  const safe = Math.max(0, Math.floor(timestampSec));
  return Math.floor(safe / TWAB_SNAPSHOT_GRANULARITY_SECONDS) * TWAB_SNAPSHOT_GRANULARITY_SECONDS;
};

const classifyActivities = (
  activities: RawActivity[],
  adapters: ReturnType<typeof buildAdapters>
): { classified: ClassifiedActivity[]; unclassified: RawActivity[] } => {
  const classified: ClassifiedActivity[] = [];
  const unclassified: RawActivity[] = [];

  for (const activity of activities) {
    let selected: ClassifiedActivity | null = null;
    for (const adapter of adapters) {
      const candidates = adapter.classifyActivity(activity);
      if (candidates.length === 0) continue;
      const best = candidates.sort((a, b) => b.confidence - a.confidence)[0];
      if (!selected || best.confidence > selected.confidence) selected = best;
    }
    if (selected) classified.push(selected);
    else unclassified.push(activity);
  }

  return { classified, unclassified };
};

const safe = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await fn();
  } catch {
    return fallback;
  }
};

const buildLegacyVolumeActivities = (activities: ClassifiedActivity[]) => {
  return activities.filter((activity) => {
    const method = (activity.methodId || "").toLowerCase();
    return !(activity.category === "dex" && method === "0xac9650d8");
  });
};

const parseExplorerTxTotalFromHtml = (html: string) => {
  const metaMatch = html.match(/Transactions:\s*([0-9,]+)/i);
  if (metaMatch) {
    const n = Number.parseInt(metaMatch[1].replace(/,/g, ""), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const tableMatch = html.match(/A total of\s*([0-9,]+)\s*transactions found/i);
  if (tableMatch) {
    const n = Number.parseInt(tableMatch[1].replace(/,/g, ""), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
};

const parseExplorerPageCount = (html: string) => {
  const match = html.match(/Page\s+\d+\s+of\s+(\d+)/i);
  if (!match) return 1;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
};

const parseExplorerMinTimestamp = (html: string) => {
  const regex = /showLocalDate[^>]*>\s*<span[^>]*>(\d+)<\/span>/gi;
  const values: number[] = [];
  let m = regex.exec(html);
  while (m) {
    const ts = Number.parseInt(m[1], 10);
    if (Number.isFinite(ts) && ts > 0) values.push(ts);
    m = regex.exec(html);
  }
  if (values.length === 0) return 0;
  return Math.min(...values);
};

const fetchExplorerTxPageHtml = async (wallet: string, page: number) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${HYPEREVMSCAN_TXS_URL}?a=${wallet}&p=${page}`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return "";
    return await response.text();
  } catch {
    return "";
  } finally {
    clearTimeout(timeout);
  }
};

const fetchExplorerSnapshot = async (wallet: string) => {
  const pageOneHtml = await fetchExplorerTxPageHtml(wallet, 1);
  if (!pageOneHtml) {
    return { totalTx: 0, firstSeenTimestamp: 0 };
  }

  const totalTx = parseExplorerTxTotalFromHtml(pageOneHtml);
  const pageCount = parseExplorerPageCount(pageOneHtml);
  let firstSeenTimestamp = parseExplorerMinTimestamp(pageOneHtml);

  if (pageCount <= 1) {
    return { totalTx, firstSeenTimestamp };
  }

  let left = 1;
  let right = pageCount;
  let lastNonEmptyPage = 1;
  let lastNonEmptyMinTs = firstSeenTimestamp;
  const pageCache = new Map<number, string>([[1, pageOneHtml]]);

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const html = pageCache.get(mid) ?? await fetchExplorerTxPageHtml(wallet, mid);
    if (!pageCache.has(mid) && html) pageCache.set(mid, html);
    if (!html) {
      right = mid - 1;
      continue;
    }
    const minTs = parseExplorerMinTimestamp(html);
    const hasRows = minTs > 0 && !/There are no matching entries/i.test(html);
    if (hasRows) {
      lastNonEmptyPage = mid;
      lastNonEmptyMinTs = minTs;
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }

  if (lastNonEmptyPage > 1) {
    const html = pageCache.get(lastNonEmptyPage) ?? await fetchExplorerTxPageHtml(wallet, lastNonEmptyPage);
    const minTs = parseExplorerMinTimestamp(html);
    if (minTs > 0) lastNonEmptyMinTs = minTs;
  }

  if (lastNonEmptyMinTs > 0) firstSeenTimestamp = lastNonEmptyMinTs;
  return { totalTx, firstSeenTimestamp };
};

export const buildHevmDashboardStats = async (wallet: string): Promise<HevmDashboardStats> => {
  const deadline = Date.now() + 200_000;
  const now = Math.floor(Date.now() / 1000);
  const twabEndTimestamp = Math.max(0, Math.min(now, toStableTwabSnapshotTimestamp(now)));
  const cacheKey = `${wallet.toLowerCase()}:${twabEndTimestamp}`;
  const nowMs = Date.now();

  const cached = hevmStatsCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.value;
  }

  const positionHistoryPromise = safe(() => loadPositionTransfers(wallet), { complete: false, transfers: [] });
  const [protocols, indexer, explorerSnapshot] = await Promise.all([
    safe(() => fetchProtocolRegistry(), []),
    indexWalletActivity(wallet),
    safe(() => fetchExplorerSnapshot(wallet), { totalTx: 0, firstSeenTimestamp: 0 }),
  ]);
  const positionHistory = await positionHistoryPromise;
  if (!indexer.coverage.normal && !indexer.coverage.tokens && !indexer.coverage.internal &&
    indexer.activities.length === 0 && explorerSnapshot.totalTx === 0 &&
    !positionHistory.complete && positionHistory.transfers.length === 0) {
    throw new HevmHistoryUnavailableError();
  }
  const adapters = buildAdapters(protocols);
  const rawActivities = indexer.activities;

  const { classified, unclassified } = classifyActivities(rawActivities, adapters);

  const { context: priceContext, warmup, ignoredTokens, priceErrors } = await createPriceContext({ twabMode: true, deadlineMs: deadline });
  const adapterById = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const volumeClassified = buildLegacyVolumeActivities(classified);
  const volumePoints: HevmDashboardStats["volumePoints"] = [];
  const volumeResultPromise = safe(async () => {
    const {
      context: volumePriceContext,
      warmup: warmupVolumePrices,
      ignoredTokens: unpricedVolumeTokens,
    } = await createLegacyVolumePriceContext(deadline);
    await warmupVolumePrices(
      volumeClassified.filter((activity) => (activity.amount ?? 0) > 0).map((activity) => ({
        token: activity.token || "HYPE",
        timestamp: activity.timestamp,
      }))
    );

    let usedCurrentVolumePrice = false;
    const volume = await calculateVolumeUsd(volumeClassified, async (activity) => {
      const adapter = adapterById.get(activity.protocolId);
      if (!adapter) return 0;
      const price = await volumePriceContext.resolvePriceUsd(activity.token || "HYPE", activity.timestamp);
      if (price.source === "fallback_current") usedCurrentVolumePrice = true;
      return adapter.getVolumeUsd(activity, volumePriceContext);
    }, wallet, (startTimestamp, totalUsd) => volumePoints.push({ startTimestamp, totalUsd }));

    const bridge = await calculateBridgeVolume(volumeClassified, async (activity) => {
      const adapter = adapterById.get(activity.protocolId);
      if (!adapter) return 0;
      return adapter.getVolumeUsd(activity, volumePriceContext);
    }, wallet);

    return { volume, bridge, unpricedVolumeTokens, usedCurrentVolumePrice };
  }, null);

  const walletAge = calculateWalletAge(rawActivities);
  const earliest = [walletAge.firstSeenTimestamp, explorerSnapshot.firstSeenTimestamp,
    ...positionHistory.transfers.map((row) => row.timestamp)].filter((time) => time > 0);
  const timelineStart = earliest.reduce((oldest, time) => Math.min(oldest, time), Number.POSITIVE_INFINITY);
  const completeTwabHistory = hasTwabTransferHistory(indexer.coverage) &&
    (walletAge.firstSeenTimestamp === timelineStart || !rawActivities.length);
  const noActivity = earliest.length === 0 && explorerSnapshot.totalTx === 0 &&
    hasTwabTransferHistory(indexer.coverage) && positionHistory.complete;
  const validTwabPeriod = Number.isFinite(timelineStart) && timelineStart < twabEndTimestamp;
  const archive = validTwabPeriod && indexer.coverage.tokens ? createPositionArchive(deadline - 20_000) : null;
  const nftLedger = buildPositionIntervals(wallet, positionHistory.transfers, timelineStart, twabEndTimestamp);
  const positionContracts = new Set(nftLedger.intervals.map((position) => position.contract));
  const positionChanges = new Map<string, Array<{ time: number; block: number }>>();
  for (const row of rawActivities) {
    if (row.type !== "normal_tx" || !row.to || !positionContracts.has(row.to) || row.from !== wallet || row.blockNumber <= 0 ||
      ["0x095ea7b3", "0xa22cb465"].includes(row.methodId ?? "")) continue;
    const changes = positionChanges.get(row.to) ?? [];
    changes.push({ time: row.timestamp, block: row.blockNumber });
    positionChanges.set(row.to, changes);
  }
  const emptyExposures: Exposure[] = [];
  const [lp, accountPositions] = archive ? await Promise.all([
    safe(() => valuePositionIntervals(nftLedger.intervals, archive, priceContext, warmup, positionChanges),
      { exposures: emptyExposures, gaps: { "LP valuation": 1 } as Record<string, number>, samples: 0 }),
    safe(() => buildArchivedAccountPositions({
      wallet, archive, start: timelineStart, end: twabEndTimestamp, activities: rawActivities, priceContext, warmup,
      includeNative: rawActivities.some((row) => row.type === "native_transfer" || row.type === "internal_transfer" ||
        (row.type === "normal_tx" && row.from === wallet)),
    }), { exposures: emptyExposures, gaps: { "Account valuation": 1 } as Record<string, number>, skippedLedger: new Set<string>() }),
  ]) : [
    { exposures: emptyExposures, gaps: {} as Record<string, number>, samples: 0 },
    { exposures: emptyExposures, gaps: {} as Record<string, number>, skippedLedger: new Set<string>() },
  ];
  const exposures = [...lp.exposures, ...accountPositions.exposures];
  const timeline = validTwabPeriod && indexer.coverage.tokens
    ? await safe(() => buildPortfolioTimeline({
      wallet, activities: rawActivities, startTimestamp: timelineStart,
      endTimestamp: twabEndTimestamp, priceContext, warmup,
      nativeFeesComplete: indexer.coverage.fees, allowPartial: true, skipAssets: accountPositions.skippedLedger,
    }), null)
    : null;
  const twabCoverageGaps = { ...accountPositions.gaps, ...lp.gaps };
  const twabWarnings: string[] = [];
  if (!completeTwabHistory || !positionHistory.complete) twabWarnings.push("Some wallet or LP history could not be verified.");
  if (!indexer.coverage.tokens) twabWarnings.push("HyperEVM TWAB unavailable: the wallet token history is incomplete.");
  if (!indexer.tokenPrecisionComplete) twabWarnings.push("Some tokens could not be included because their on-chain precision is unknown.");
  if (nftLedger.unsupported.length) twabWarnings.push("Some NFT positions or custody contracts are not supported.");
  if (Object.keys(twabCoverageGaps).length || timeline?.reason) twabWarnings.push("Some balances or positions could not be valued for the full period.");
  if (timeline?.excludedAssets.some((asset) => !accountPositions.skippedLedger.has(asset))) twabWarnings.push("Some token balances or historical prices were missing.");

  const volumeResult = await volumeResultPromise;
  const volume = volumeResult?.volume ?? {
    totalVolumeUsd: 0,
    swapVolumeUsd: 0,
    bridgeVolumeUsd: 0,
    lendingVolumeUsd: 0,
    stakingVolumeUsd: 0,
    transferVolumeUsd: 0,
    otherContractVolumeUsd: 0,
  };
  const bridge = volumeResult?.bridge ?? {
    coreToEvmVolumeUsd: 0,
    evmToCoreVolumeUsd: 0,
    externalBridgeVolumeUsd: 0,
    totalBridgeVolumeUsd: 0,
  };

  const walletSegments = timeline?.segments ?? [];
  const hasMeaningfulPositions = walletSegments.some((segment) => segment.positions.length > 0) || exposures.length > 0;
  const twabSegments = validTwabPeriod && hasMeaningfulPositions
    ? addExposuresToTimeline(walletSegments, exposures, timelineStart, twabEndTimestamp)
    : [];
  if (!twabSegments.length && !noActivity && indexer.coverage.tokens) {
    twabWarnings.push("HyperEVM TWAB unavailable: no verified historical positions could be valued.");
  }
  const twab = calculateTwabUsd(twabSegments);
  const twabByProtocol: Record<string, number> = Object.create(null);
  if (walletSegments.length && twab.durationSeconds > 0) {
    twabByProtocol["Wallet ERC-20"] = walletSegments.reduce((area, s) => area + s.contribution, 0) / twab.durationSeconds;
  }
  for (const e of exposures) {
    const protocol = e.position.protocol;
    if (twab.durationSeconds > 0) {
      twabByProtocol[protocol] = (twabByProtocol[protocol] ?? 0)
        + e.position.valueUsd * (e.end - e.start) / twab.durationSeconds;
    }
  }
  const contracts = calculateUniqueContracts(rawActivities, wallet);
  const activePeriods = calculateActivePeriods(rawActivities);
  const txCounts = calculateTxCounts(rawActivities, wallet);
  const normalTxCount = new Set(
    rawActivities.filter((activity) => activity.type === "normal_tx").map((activity) => activity.txHash)
  ).size;
  const explorerTotalTxCount = explorerSnapshot.totalTx || indexer.normalTotal || 0;
  const ageSeconds = Number.isFinite(timelineStart) ? Math.max(0, now - timelineStart) : 0;
  const walletAgeWithExplorer = { firstSeenTimestamp: Number.isFinite(timelineStart) ? timelineStart : 0,
    ageSeconds, ageDays: Math.floor(ageSeconds / 86400) };
  const feePriceContext = await createPriceContext({ deadlineMs: deadline });
  const feeRows = rawActivities.filter((row) => row.type === "normal_tx" && row.from === wallet && (row.feeNative ?? 0) > 0);
  await feePriceContext.warmup(feeRows.map((row) => ({ token: "HYPE", timestamp: row.timestamp })));
  let missingFeePrices = false;
  const feesPaidUsd = await calculateFeesPaidUsd(feeRows, wallet, async (timestamp) => {
    const price = await feePriceContext.context.resolvePriceUsd("HYPE", timestamp);
    if (price.priceUsd === null || price.source === "fallback_current") {
      missingFeePrices = true;
      return 0;
    }
    return price.priceUsd;
  });
  const missingVolumePrices = Boolean(volumeResult?.unpricedVolumeTokens.length);
  const volumePartial = !indexer.coverage.normal || !indexer.coverage.tokens || !volumeResult ||
    !indexer.tokenPrecisionComplete || missingVolumePrices || Boolean(volumeResult?.usedCurrentVolumePrice);
  const feesPartial = !indexer.coverage.fees || missingFeePrices;
  const partial = volumePartial || feesPartial || !indexer.coverage.internal || !positionHistory.complete;
  if (missingFeePrices) indexer.warnings.push("Historical HYPE prices are missing for some fees.");
  if (!volumeResult) indexer.warnings.push("HyperEVM volume could not be calculated.");
  if (missingVolumePrices) indexer.warnings.push("Unpriced token transfers were excluded from HyperEVM volume.");
  if (volumeResult?.usedCurrentVolumePrice) indexer.warnings.push("Some HyperEVM transfers use a current-price estimate.");
  const protocolClassification: Record<string, number> = {};
  for (const activity of classified) {
    const key = `${activity.protocolName} (${activity.category})`;
    protocolClassification[key] = (protocolClassification[key] ?? 0) + 1;
  }

  const unknownContracts = [
    ...new Set(
      [
        ...unclassified.map((activity) => activity.contractAddress || activity.to || ""),
        ...classified
          .filter((activity) => activity.category === "unknown")
          .map((activity) => activity.contractAddress || activity.to || ""),
      ]
        .map((addr) => addr.toLowerCase().trim())
        .filter((addr) => addr.startsWith("0x") && addr.length === 42)
    ),
  ];

  const confidenceScore = Math.max(
    0,
    Math.min(
      1,
      1 - (
        ignoredTokens.length * 0.01 +
        unknownContracts.length * 0.005 +
        unclassified.length * 0.001 +
        priceErrors.length * 0.015
      )
    )
  );

  const result: HevmDashboardStats = {
    wallet,
    chainId: 999,
    startTime: twab.startTime || walletAgeWithExplorer.firstSeenTimestamp || now,
    endTime: twab.endTime || twabEndTimestamp,
    twabUsd: noActivity ? 0 : twabSegments.length && indexer.coverage.tokens ? twab.twabUsd : null,
    twabSegments,
    currentPortfolioUsd: twabSegments.at(-1)?.totalUsd ?? 0,
    currentPositions: twabSegments.at(-1)?.positions ?? [],
    volume,
    contracts,
    activePeriods,
    walletAge: walletAgeWithExplorer,
    bridge,
    txCounts,
    feesPaidUsd: feesPaidUsd > 0 || (indexer.coverage.fees && !missingFeePrices) ? feesPaidUsd : null,
    volumePoints: volumeResult ? volumePoints : [],
    debug: {
      ignoredTokens: [...ignoredTokens.slice(0, 100), ...(volumeResult?.unpricedVolumeTokens.slice(0, 100) ?? [])],
      unknownContracts: unknownContracts.slice(0, 100),
      unclassifiedActivities: unclassified.slice(0, 100),
      priceErrors: priceErrors.slice(0, 100),
      dataSourcesUsed: [...new Set([...indexer.dataSourcesUsed, "defillama:protocols", "defillama:prices"])],
      confidenceScore,
      volumeBreakdownByCategory: {
        total: volume.totalVolumeUsd,
        swap: volume.swapVolumeUsd,
        bridge: volume.bridgeVolumeUsd,
        lending: volume.lendingVolumeUsd,
        staking: volume.stakingVolumeUsd,
        transfer: volume.transferVolumeUsd,
        other: volume.otherContractVolumeUsd,
      },
      txCountBreakdown: {
        explorerTotal: explorerTotalTxCount,
        normal: normalTxCount,
        sent: txCounts.sentAccountTxCount,
        received: txCounts.receivedAccountTxCount,
        erc20: txCounts.erc20TransferCount,
        internal: txCounts.internalTxCount,
        interactions: txCounts.contractInteractionCount,
        all: txCounts.allActivityTxCount,
      },
      protocolClassification,
      twabSummary: {
        durationSeconds: twab.durationSeconds,
        area: twab.area,
        segmentCount: twabSegments.length,
        excludedAssets: timeline?.excludedAssets.filter((asset) => !accountPositions.skippedLedger.has(asset)) ?? [],
        warnings: twabWarnings,
        byProtocol: twabByProtocol,
        lpIntervals: nftLedger.intervals.length,
        lpSamples: lp.samples,
        missingSamples: twabCoverageGaps,
        unsupportedContracts: nftLedger.unsupported,
      },
      indexer: {
        warnings: indexer.warnings,
        errors: indexer.errors,
        partial,
        coverage: indexer.coverage,
        noActivity,
        volumePartial,
        feesPartial,
        tokenPrecisionComplete: indexer.tokenPrecisionComplete,
      },
    },
  };

  if (!partial && !twabWarnings.length) hevmStatsCache.set(cacheKey, {
    value: result,
    expiresAtMs: nowMs + HEVM_STATS_CACHE_TTL_MS,
  });

  if (hevmStatsCache.size > HEVM_STATS_CACHE_MAX_SIZE) {
    for (const [key, entry] of hevmStatsCache.entries()) {
      if (entry.expiresAtMs <= nowMs) hevmStatsCache.delete(key);
    }
    if (hevmStatsCache.size > HEVM_STATS_CACHE_MAX_SIZE) {
      const oldestKey = hevmStatsCache.keys().next().value;
      if (oldestKey) hevmStatsCache.delete(oldestKey);
    }
  }

  return result;
};
