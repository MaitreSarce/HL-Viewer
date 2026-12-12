import { addressWord, callData, PositionArchive, readAddress, StateCall, StateWords } from "@/lib/hevm/positionArchive";
import { PositionInterval } from "@/lib/hevm/positionLedger";
import { Position, PriceContext, PriceResult } from "@/lib/hevm/types";

const DAY = 86_400;
// This layer is separate from indexer metrics. Sampling never extends ownership past an exit event.
const SAMPLE_INTERVAL = 7 * DAY;
const MAX_SAMPLES = 4_000;
const MAX_ARCHIVE_BLOCKS = 420;

export type Exposure = { start: number; end: number; position: Position; prices: PriceResult[] };
type PricedUnderlying = { token: string; price: PriceResult; decimals: number };
type Sample = PositionInterval & { sampleBlock: number | null };
export type PriceWarmup = (entries: Array<{ token: string; timestamp: number }>) => Promise<void>;

const bounded = async <T>(rows: T[], width: number, run: (row: T) => Promise<void>) => {
  for (let i = 0; i < rows.length; i += width) await Promise.all(rows.slice(i, i + width).map(run));
};

const readCalls = async (archive: PositionArchive, block: number, calls: StateCall[]) => {
  const result: Array<StateWords | null> = [];
  for (let i = 0; i < calls.length; i += 64) result.push(...await archive.read(block, calls.slice(i, i + 64)));
  return result;
};

const twabPrice = (price: PriceResult) =>
  price.priceUsd !== null && Number.isFinite(price.priceUsd) && price.priceUsd > 0 &&
  price.source !== "fallback_current" && price.source !== "missing";

export const concentratedAmounts = (liquidity: number, tickLower: number, tickUpper: number, rawPrice: number) => {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0 || !Number.isInteger(tickLower) || !Number.isInteger(tickUpper) ||
    tickLower < -887272 || tickUpper > 887272 || tickUpper <= tickLower || !Number.isFinite(liquidity) || liquidity < 0) return null;
  const low = Math.pow(1.0001, tickLower / 2);
  const high = Math.pow(1.0001, tickUpper / 2);
  const sqrt = Math.min(high, Math.max(low, Math.sqrt(rawPrice)));
  return [liquidity * (1 / sqrt - 1 / high), liquidity * (sqrt - low)] as const;
};

export const binAmounts = (owned: bigint, supply: bigint, reserve0: bigint, reserve1: bigint) =>
  supply > BigInt(0) && owned > BigInt(0) && owned <= supply ? [reserve0 * owned / supply, reserve1 * owned / supply] as const : null;

const workKey = (s: Sample) => `${s.contract}:${s.id}:${s.start}`;

export async function valuePositionIntervals(
  intervals: PositionInterval[], archive: PositionArchive, prices: PriceContext, warmup: PriceWarmup,
  positionChanges: Map<string, Array<{ time: number; block: number }>> = new Map(),
) {
  const gaps: Record<string, number> = {};
  const exposures: Exposure[] = [];
  const mark = (protocol: string) => { gaps[protocol] = (gaps[protocol] ?? 0) + 1; };
  const samples: Sample[] = [];
  const blocks = new Map<number, Sample[]>();
  const pending: Sample[] = [];
  const intervalsInOrder = [...intervals].sort((a, b) => a.start - b.start);
  const sampleByInterval = intervalsInOrder.map((interval) => {
    const changes = (positionChanges.get(interval.contract) ?? [])
      .filter(({ time }) => time > interval.start && time < interval.end)
      .sort((a, b) => a.time - b.time || a.block - b.block);
    const points: Sample[] = [];
    let changeIndex = 0;
    let lastBlock = interval.block;
    for (let start = interval.start; start < interval.end;) {
      const end = Math.min(interval.end, (Math.floor(start / SAMPLE_INTERVAL) + 1) * SAMPLE_INTERVAL,
        changes[changeIndex]?.time ?? Number.POSITIVE_INFINITY);
      const sample = { ...interval, start, end, sampleBlock: lastBlock || null };
      points.push(sample);
      start = end;
      lastBlock = 0;
      while (changes[changeIndex]?.time === start) lastBlock = changes[changeIndex++].block;
    }
    return points;
  });
  // Give every distinct position an opening sample before spending the budget on old checkpoints.
  const maxDepth = sampleByInterval.reduce((max, list) => Math.max(max, list.length), 0);
  for (let depth = 0; depth < maxDepth; depth++) {
    for (const list of sampleByInterval) {
      const sample = list[depth];
      if (!sample) continue;
      if (samples.length >= MAX_SAMPLES) {
        mark(sample.manager.protocol);
        continue;
      }
      if (sample.sampleBlock) {
        const xs = blocks.get(sample.sampleBlock) ?? [];
        xs.push(sample);
        blocks.set(sample.sampleBlock, xs);
      } else pending.push(sample);
      samples.push(sample);
    }
  }
  const sampleDays = [...new Set(pending.map((item) => item.start))].slice(0, MAX_ARCHIVE_BLOCKS);
  const dayBlocks = new Map<number, number | null>();
  await bounded(sampleDays, 8, async (time) => { dayBlocks.set(time, await archive.blockAt(time)); });
  for (const sample of pending) {
    const block = dayBlocks.get(sample.start);
    if (!block) { mark(sample.manager.protocol); continue; }
    sample.sampleBlock = block;
    const xs = blocks.get(block) ?? [];
    xs.push(sample);
    blocks.set(block, xs);
  }

  const definitions = new Map<string, { tokens: [string, string]; data: StateWords }>();
  let processedBlocks = 0;
  const deadline = Date.now() + 55_000;
  const poolAssets = new Map<string, [string, string]>();
  const pools = [...new Set(samples.filter((s) => s.manager.family === "bins").map((s) => s.contract))];
  await bounded(pools, 6, async (pool) => {
    const first = samples.find((s) => s.contract === pool && s.sampleBlock);
    if (!first?.sampleBlock) return;
    const [x, y] = await archive.read(first.sampleBlock, [
      { to: pool, data: "0x05e8746d" }, { to: pool, data: "0xda10610c" },
    ]);
    const token0 = readAddress(x?.[0]), token1 = readAddress(y?.[0]);
    if (token0 && token1) poolAssets.set(pool, [token0, token1]);
  });
  await bounded([...blocks], 8, async ([block, list]) => {
    if (processedBlocks++ >= MAX_ARCHIVE_BLOCKS || Date.now() > deadline) {
      for (const s of list) mark(s.manager.protocol);
      return;
    }
    const calls: StateCall[] = [];
    for (const sample of list) {
      if (sample.manager.family === "bins") {
        calls.push({ to: sample.contract, data: callData("0abe9688", sample.id) },
          { to: sample.contract, data: callData("bd85b039", sample.id) });
      } else calls.push({ to: sample.contract, data: callData("99fbab88", sample.id) });
    }
    const result = await readCalls(archive, block, calls);
    let cursor = 0;
    for (const sample of list) {
      const row = result[cursor++];
      if (sample.manager.family === "bins") {
        const supply = result[cursor++]?.[0];
        const tokens = poolAssets.get(sample.contract);
        if (row && row.length === 2 && supply !== undefined && tokens) {
          definitions.set(workKey(sample), { tokens, data: [row[0], row[1], supply] });
        } else mark(sample.manager.protocol);
      } else {
        const token0 = readAddress(row?.[2]), token1 = readAddress(row?.[3]);
        if (row && token0 && token1 && (row.length === 11 || row.length === 12)) {
          definitions.set(workKey(sample), { tokens: [token0, token1], data: row });
        } else mark(sample.manager.protocol);
      }
    }
  });

  const entries = samples.flatMap((s) => (definitions.get(workKey(s))?.tokens ?? [])
    .map((token) => ({ token, timestamp: s.start })));
  await warmup(entries);
  const decimals = new Map<string, Promise<number | null>>();
  const loadToken = async (token: string, timestamp: number, block: number): Promise<PricedUnderlying | null> => {
    if (!decimals.has(token)) decimals.set(token, archive.read(block, [{ to: token, data: "0x313ce567" }])
      .then(([value]) => value && value[0] <= BigInt(36) ? Number(value[0]) : null));
    const [price, precision] = await Promise.all([prices.resolvePriceUsd(token, timestamp), decimals.get(token)!]);
    return precision !== null && twabPrice(price) ? { token, price, decimals: precision } : null;
  };
  await bounded(samples, 24, async (s) => {
    const def = definitions.get(workKey(s));
    if (!def || !s.sampleBlock) return;
    const block = s.sampleBlock;
    const [a, b] = await Promise.all(def.tokens.map((token) => loadToken(token, s.start, block)));
    if (!a || !b) { mark(s.manager.protocol); return; }
    const p0 = a.price.priceUsd!, p1 = b.price.priceUsd!;
    let raw: readonly [number, number] | null;
    if (s.manager.family === "bins") {
      const result = binAmounts(s.amount, def.data[2], def.data[0], def.data[1]);
      raw = result && [Number(result[0]), Number(result[1])];
    } else {
      const offset = def.data.length === 12 ? 5 : 4;
      const lower = Number(BigInt.asIntN(24, def.data[offset]));
      const upper = Number(BigInt.asIntN(24, def.data[offset + 1]));
      // Use contemporaneous USD prices to infer the pool ratio; fee claims already checkpointed are separate.
      const result = concentratedAmounts(Number(def.data[offset + 2]), lower, upper,
        p0 / p1 * Math.pow(10, b.decimals - a.decimals));
      raw = result && [result[0] + Number(def.data[offset + 5]), result[1] + Number(def.data[offset + 6])];
    }
    if (!raw) { mark(s.manager.protocol); return; }
    for (const [index, u] of [a, b].entries()) {
      const amount = raw[index] / Math.pow(10, u.decimals);
      if (!(amount > 0)) continue;
      exposures.push({
        start: s.start, end: s.end, prices: [u.price],
        position: { protocol: s.manager.protocol, category: s.manager.family, asset: u.token, amount,
          valueUsd: amount * u.price.priceUsd!, blockNumber: block, timestamp: s.start, source: "lp" },
      });
    }
  });
  return { exposures, gaps, samples: samples.length };
}

export const addExposuresToTimeline = (
  segments: import("@/lib/hevm/types").PortfolioSegment[], exposures: Exposure[], start: number, end: number,
) => {
  const times = new Set([start, end]);
  const wallet = new Map<number, (typeof segments)[number]>();
  const opened = new Map<number, Exposure[]>();
  const closed = new Map<number, Exposure[]>();
  for (const segment of segments) { times.add(segment.startTimestamp); times.add(segment.endTimestamp); wallet.set(segment.startTimestamp, segment); }
  for (const e of exposures) {
    times.add(e.start);
    times.add(e.end);
    opened.set(e.start, [...(opened.get(e.start) ?? []), e]);
    closed.set(e.end, [...(closed.get(e.end) ?? []), e]);
  }
  const live = new Set<Exposure>();
  const sorted = [...times].sort((a, b) => a - b);
  let base: (typeof segments)[number] | undefined;
  return sorted.slice(0, -1).map((t, i) => {
    for (const e of closed.get(t) ?? []) live.delete(e);
    for (const e of opened.get(t) ?? []) live.add(e);
    if (wallet.has(t)) base = wallet.get(t);
    if (base && t >= base.endTimestamp) base = undefined;
    const positions = [...(base?.positions ?? []), ...[...live].map((e) => e.position)];
    const totalUsd = positions.reduce((sum, p) => sum + p.valueUsd, 0);
    const durationSeconds = sorted[i + 1] - t;
    return { startTimestamp: t, endTimestamp: sorted[i + 1], durationSeconds, totalUsd,
      contribution: totalUsd * durationSeconds, positions,
      priceSources: [...(base?.priceSources ?? []), ...[...live].flatMap((e) => e.prices)] };
  });
};

export const walletBalanceCall = (token: string, wallet: string) => ({ to: token, data: callData("70a08231", addressWord(wallet)) });
