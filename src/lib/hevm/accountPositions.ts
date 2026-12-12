import { PositionArchive, callData, readAddress } from "@/lib/hevm/positionArchive";
import { Exposure, PriceWarmup, walletBalanceCall } from "@/lib/hevm/positionValuation";
import { PriceContext, RawActivity } from "@/lib/hevm/types";

const WEEK = 7 * 86400;
const MAX_SNAPSHOTS = 110;
const MAX_ASSETS = 12;

const supportedShares: Record<string, { protocol: string; asset?: string; decimals?: number }> = {
  "0x1822bd335489d84abdd0779a7dcaeda0625e83c8": { protocol: "Liminal" },
  "0xe2d2959f89b6389deb624bf076fe7d9e5401f377": { protocol: "Monetrix USDM" },
  "0xe1cd070e064c99fc414f775995fa55486ff8c1c8": {
    protocol: "Monetrix Genesis",
    asset: "0xb88339cb7199b77e23db6e890353e22632ba630f",
    decimals: 6,
  },
};

const asAmount = (value: bigint, decimals: number) => Number(value) / Math.pow(10, decimals);

export async function buildArchivedAccountPositions(args: {
  wallet: string;
  archive: PositionArchive;
  start: number;
  end: number;
  activities: RawActivity[];
  priceContext: PriceContext;
  warmup: PriceWarmup;
  includeNative: boolean;
}) {
  const { wallet, archive, start, end, activities, priceContext, warmup, includeNative } = args;
  type Asset = { address: string; protocol: string; kind: "debt" | "receipt" | "native"; asset?: string; decimals?: number; ticks: Set<number> };
  const assets = new Map<string, Asset>();
  const candidateVaults = new Map<string, Set<number>>();
  const gaps: Record<string, number> = {};
  const skippedLedger = new Set<string>();
  const exposures: Exposure[] = [];
  const eventBlocks = new Map<number, number>();
  for (const row of activities) {
    if (row.blockNumber > 0) eventBlocks.set(row.timestamp, Math.max(eventBlocks.get(row.timestamp) ?? 0, row.blockNumber));
    if (row.type !== "erc20_transfer" || !row.contractAddress || !(row.amount && row.amount > 0)) continue;
    const protocol = supportedShares[row.contractAddress];
    const debt = /^(VARIABLEDEBT|STABLEDEBT)/i.test(row.tokenSymbol ?? "");
    if (!protocol && !debt) {
      if (row.timestamp >= start && row.timestamp < end) {
        const times = candidateVaults.get(row.contractAddress) ?? new Set<number>();
        times.add(row.timestamp);
        candidateVaults.set(row.contractAddress, times);
      }
      continue;
    }
    if (debt) skippedLedger.add(row.contractAddress);
    if (!assets.has(row.contractAddress)) assets.set(row.contractAddress, {
      address: row.contractAddress, protocol: protocol?.protocol ?? "Lending debt", kind: debt ? "debt" : "receipt",
      asset: protocol?.asset, decimals: protocol?.decimals, ticks: new Set(),
    });
    if (row.timestamp >= start && row.timestamp < end) assets.get(row.contractAddress)!.ticks.add(row.timestamp);
  }
  if (includeNative) {
    const ticks = new Set([start]);
    for (const row of activities) {
      if ((row.type === "native_transfer" || row.type === "internal_transfer") &&
        (row.amount ?? 0) >= 1 && row.timestamp >= start && row.timestamp < end) ticks.add(row.timestamp);
    }
    if (ticks.size > MAX_SNAPSHOTS) { ticks.clear(); ticks.add(start); }
    assets.set("HYPE", { address: "HYPE", protocol: "Native HYPE (archive)", kind: "native", ticks });
    skippedLedger.add("HYPE");
  }
  // Detect additional ERC-4626 receipts by their interface, not by their symbol or protocol TVL.
  const candidates = [...candidateVaults].sort((a, b) => b[1].size - a[1].size).slice(0, 24);
  const firstBlocks = new Map<number, Array<[string, Set<number>]>>();
  for (const candidate of candidates) {
    const block = eventBlocks.get(Math.min(...candidate[1]));
    if (!block) continue;
    const list = firstBlocks.get(block) ?? [];
    list.push(candidate);
    firstBlocks.set(block, list);
  }
  const checks = [...firstBlocks.entries()];
  for (let i = 0; i < checks.length; i += 6) {
    await Promise.all(checks.slice(i, i + 6).map(async ([block, list]) => {
      const checked = await archive.read(block, list.flatMap(([token]) => [
        { to: token, data: "0x38d52e0f" },
        { to: token, data: callData("07a2d13a", BigInt(10) ** BigInt(18)) },
      ]));
      for (const [j, [token, ticks]] of list.entries()) {
        const underlying = readAddress(checked[j * 2]?.[0]);
        const converted = checked[j * 2 + 1]?.[0];
        if (assets.size < MAX_ASSETS && underlying && underlying !== token && converted && converted > BigInt(0)) {
          assets.set(token, { address: token, protocol: `ERC-4626 ${token}`, kind: "receipt", ticks });
        }
      }
    }));
  }
  type State = { asset: Asset; from: number; to: number; block: number; token: string; amount: number };
  const samples = new Map<number, Array<{ asset: Asset; to: number }>>();
  for (const [i, asset] of [...assets.values()].entries()) {
    if ((i >= MAX_ASSETS && asset.kind !== "native") || !asset.ticks.size) { gaps[asset.protocol] = (gaps[asset.protocol] ?? 0) + 1; continue; }
    const ticks = [...asset.ticks].sort((a, b) => a - b);
    const interval = WEEK * Math.max(1, Math.ceil((end - ticks[0]) / (WEEK * MAX_SNAPSHOTS)));
    for (let t = (Math.floor(ticks[0] / interval) + 1) * interval; t < end; t += interval) asset.ticks.add(t);
    const points = [...asset.ticks].sort((a, b) => a - b);
    if (points.length > MAX_SNAPSHOTS * 2) { gaps[asset.protocol] = (gaps[asset.protocol] ?? 0) + 1; continue; }
    for (let j = 0; j < points.length; j++) {
      const t = points[j];
      const list = samples.get(t) ?? [];
      list.push({ asset, to: points[j + 1] ?? end });
      samples.set(t, list);
    }
  }
  const states: State[] = [];
  const mark = (p: string) => { gaps[p] = (gaps[p] ?? 0) + 1; };
  const entries = [...samples.entries()].sort((a, b) => a[0] - b[0]);
  const deadline = Date.now() + 85_000;
  for (let i = 0; i < entries.length; i += 8) {
    await Promise.all(entries.slice(i, i + 8).map(async ([from, list]) => {
      const block = Date.now() < deadline ? eventBlocks.get(from) ?? await archive.blockAt(from) : null;
      if (!block) { for (const { asset } of list) mark(asset.protocol); return; }
      const erc = list.filter(({ asset }) => asset.kind !== "native");
      const calls = erc.flatMap(({ asset }) => [
        walletBalanceCall(asset.address, wallet),
        { to: asset.address, data: asset.kind === "debt" ? "0xb16a19de" : "0x38d52e0f" },
      ]);
      const results = await archive.read(block, calls);
      await Promise.all(list.map(async ({ asset, to }) => {
        if (asset.kind === "native") {
          const amount = await archive.nativeBalance(block, wallet);
          if (amount === null) mark(asset.protocol);
          else if (amount > 0) states.push({ asset, from, to, block, token: "HYPE", amount });
          return;
        }
        const idx = erc.findIndex((e) => e.asset === asset) * 2;
        const units = results[idx]?.[0];
        if (units === BigInt(0)) return;
        const token = asset.asset ?? readAddress(results[idx + 1]?.[0]);
        if (units === undefined || !token) { mark(asset.protocol); return; }
        const [dec, converted] = await archive.read(block, [
          { to: token, data: "0x313ce567" },
          { to: asset.address, data: callData("07a2d13a", units) },
        ]);
        if (!dec || dec[0] > BigInt(36) || (asset.kind === "receipt" && !asset.asset && converted?.[0] === undefined)) {
          mark(asset.protocol); return;
        }
        const raw = asset.kind === "receipt" && !asset.asset ? converted![0] : units;
        const amount = asAmount(raw, asset.decimals ?? Number(dec[0])) * (asset.kind === "debt" ? -1 : 1);
        if (Number.isFinite(amount) && amount !== 0) states.push({ asset, from, to, block, token, amount });
      }));
    }));
  }
  await warmup(states.map((row) => ({ token: row.token, timestamp: row.from })));
  const valued: Array<{ row: State; exposure: Exposure }> = [];
  for (const row of states) {
    const price = await priceContext.resolvePriceUsd(row.token, row.from);
    if (!price.priceUsd || price.source === "missing" || price.source === "fallback_current") { mark(row.asset.protocol); continue; }
    valued.push({ row, exposure: { start: row.from, end: row.to, prices: [price], position: {
      protocol: row.asset.protocol, category: row.asset.kind, asset: row.token, amount: row.amount,
      valueUsd: row.amount * price.priceUsd, blockNumber: row.block, timestamp: row.from,
      source: row.asset.kind === "debt" ? "lending" : row.asset.kind === "native" ? "wallet_balance" : "vault",
    } } });
  }
  // An ERC-20 receipt uses either archive conversion or the wallet's token price, never both.
  for (const { row, exposure } of valued) {
    if (row.asset.kind === "receipt" && gaps[row.asset.protocol]) continue;
    if (row.asset.kind === "receipt") skippedLedger.add(row.asset.address);
    exposures.push(exposure);
  }
  return { exposures, gaps, skippedLedger };
}
