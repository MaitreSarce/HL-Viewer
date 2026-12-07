import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { fetchHyperliquidInfo, fetchTimeRangeWithSplit, fillUniqueId, HyperliquidFill } from "../hyperliquid";
import { mergeFills, summarizeTradingFills } from "../trading";
import { parseHypedexerCsvGz } from "../fullExport";
import { computeTwabUsdFromValuePoints } from "../twab";

const context = {
  knownSpotCoins: new Set(["UBTC/USDC"]),
  knownPerpCoins: new Set(["BTC", "XYZ:ABC", "ELECTION-YES"]),
  knownOutcomeCoins: new Set(["ELECTION-YES"]),
  knownUnitSpotIds: new Set<string>(),
};
const fill = (overrides: Partial<HyperliquidFill> = {}): HyperliquidFill => ({
  coin: "BTC", dir: "Open Long", time: 1_700_000_000_000,
  hash: "0xabc", px: "100", sz: "2", fee: "0.1", feeToken: "USDC", ...overrides,
});

test("continuations deduplicate fills without tid while retaining distinct executions", () => {
  const first = fill();
  const second = fill({ sz: "3", oid: 2 });
  const merged = mergeFills([first, second], [{ ...first }, { ...second }]);
  assert.equal(merged.length, 2);
  assert.notEqual(fillUniqueId(first), fillUniqueId(second));
  assert.equal(mergeFills([fill({ tid: 7 })], [fill({ tid: "7" })]).length, 1);
});

test("bucket totals exclude outcomes from perps and rebates from paid Unit fees", () => {
  const result = summarizeTradingFills([
    fill(), fill({ coin: "XYZ:ABC", closedPnl: "-4", hash: "0x2" }),
    fill({ coin: "ELECTION-YES", dir: "Settlement", hash: "0x3" }),
    fill({ coin: "UBTC/USDC", dir: "Buy", fee: "0.5", hash: "0x4" }),
    fill({ coin: "UBTC/USDC", dir: "Sell", fee: "-0.5", hash: "0x5" }),
  ], undefined, context);
  assert.equal(result.totals.perps.volume, 400);
  assert.equal(result.totals.outcomes.volume, 200);
  assert.equal(result.totals.spotVolume, 400);
  assert.equal(result.totals.totalVolume, 1000);
  assert.equal(result.totals.spotFeesPaid, 0.5);
  assert.equal(result.totals.unitFeesPaid, 0.5);
  for (const granularity of ["day", "week", "month", "year"] as const) {
    assert.equal(result.charts.perps[granularity].reduce((sum, row) => sum + row.volume, 0), 400);
  }
});

test("export accepts UTC timestamps and removes duplicate rows using real trade ids", () => {
  const csv = "time,coin,dir,px,sz,fee,feeToken,closedPnl,hash,tid\n" +
    "2026-01-01T00:00:00Z,BTC,Open Long,100,2,0.1,USDC,0,0xabc,7\n" +
    "2026-01-01T00:00:00Z,BTC,Open Long,100,2,0.1,USDC,0,0xabc,7\n";
  const rows = parseHypedexerCsvGz(gzipSync(csv));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].time, Date.UTC(2026, 0, 1));
});

test("TWAB respects the requested end, latest state at equal timestamps, and zero balances", () => {
  assert.equal(computeTwabUsdFromValuePoints([
    { timeSec: 10, valueUsd: 100 }, { timeSec: 20, valueUsd: 200 },
    { timeSec: 20, valueUsd: 400 }, { timeSec: 40, valueUsd: 1_000_000 },
  ], 30), 250);
  assert.equal(computeTwabUsdFromValuePoints([{ timeSec: 10, valueUsd: 0 }], 30), 0);
});

test("split scan and stateless continuation recover each boundary fill exactly once", async () => {
  const originalFetch = globalThis.fetch;
  const oldSpacing = process.env.HL_INFO_REQUEST_SPACING_MS;
  const oldJitter = process.env.HL_INFO_REQUEST_JITTER_MS;
  process.env.HL_INFO_REQUEST_SPACING_MS = "0";
  process.env.HL_INFO_REQUEST_JITTER_MS = "0";
  const rows = [fill({ time: 10, tid: 1 }), fill({ time: 15, tid: 2 }), fill({ time: 20, tid: 3 })];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const matches = rows.filter((row) => row.time! >= body.startTime && row.time! <= body.endTime);
    return Response.json(matches.slice(0, 2));
  };
  try {
    const initial = await fetchTimeRangeWithSplit({ type: "userFillsByTime", user: "fixture", startTime: 10, endTime: 20, pageLimit: 2, minWindowMs: 0, maxRequests: 2 });
    assert.ok(initial.pendingWindows.length > 0);
    const remaining = await fetchTimeRangeWithSplit({ type: "userFillsByTime", user: "fixture", startTime: 10, endTime: 20, pageLimit: 2, minWindowMs: 0, initialWindows: initial.pendingWindows });
    assert.equal(remaining.truncated, false);
    assert.deepEqual(mergeFills(initial.rows, remaining.rows).map((row) => row.tid), [1, 2, 3]);
    await fetchHyperliquidInfo({ type: "spotMeta" });
  } finally {
    globalThis.fetch = originalFetch;
    if (oldSpacing === undefined) delete process.env.HL_INFO_REQUEST_SPACING_MS; else process.env.HL_INFO_REQUEST_SPACING_MS = oldSpacing;
    if (oldJitter === undefined) delete process.env.HL_INFO_REQUEST_JITTER_MS; else process.env.HL_INFO_REQUEST_JITTER_MS = oldJitter;
  }
});
