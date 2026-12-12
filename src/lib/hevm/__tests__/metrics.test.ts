import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateActivePeriods,
  calculateBridgeVolume,
  calculateTxCounts,
  calculateTwabUsd,
  calculateVolumeUsd,
} from "@/lib/hevm/metrics";
import { createPriceContext } from "@/lib/hevm/pricing";
import { fetchHlEcoHistory, parseExplorerTransactions } from "@/lib/hevm/explorer";
import { fetchTraceHistory } from "@/lib/hevm/traceExplorer";
import { indexWalletActivity } from "@/lib/hevm/indexer";
import { ClassifiedActivity, PortfolioSegment, RawActivity } from "@/lib/hevm/types";
import { computeStakingTwabFromDelegatorHistory } from "@/lib/dashboard/trading";
import { buildPortfolioTimeline, hasTwabTransferHistory } from "@/lib/hevm/portfolioTimeline";
import { buildPositionIntervals, PositionTransfer } from "@/lib/hevm/positionLedger";
import { addExposuresToTimeline, binAmounts, concentratedAmounts, valuePositionIntervals } from "@/lib/hevm/positionValuation";
import { buildArchivedAccountPositions } from "@/lib/hevm/accountPositions";
import { fetchHevmStatsFromApi } from "@/lib/dashboard/hevm";
import { loadPositionTransfers } from "@/lib/hevm/positionLedger";

test("HyperEVM falls back when the primary explorer fails, without losing fees or replaying root traces", async (t) => {
  const wallet = "0x" + "a".repeat(40);
  const token = "0x" + "b".repeat(40);
  const other = "0x" + "c".repeat(40);
  const raw = { tx_hash: "0x" + "1".repeat(64), block_number: 1, timestamp: "2026-01-01T00:00:00Z",
    from_address: wallet, to_address: other, value: "1000000000000000000", success: true };
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    if (url.hostname === "rpc.hyperliquid.xyz") return Response.json({ result: "0x" + "12".padStart(64, "0") });
    if (url.hostname !== "trace.hypurrscan.io") return new Response(null, { status: 403 });
    if (url.pathname.endsWith("/transactions/bulk")) {
      return Response.json({ success: true, results: { [wallet]: { has_more: false, transactions: [
        { ...raw, gas_price: "1000000000", gas_used: 21000 },
      ] } } });
    }
    if (url.pathname.endsWith("/erc20-transfers/bulk")) {
      return Response.json({ success: true, results: { [wallet]: { has_more: false, erc20_transfers: [
        { ...raw, token_address: token, token_symbol: "TEST", token_decimals: null, log_index: 0 },
      ] } } });
    }
    if (url.pathname.endsWith("/internal-calls")) {
      return Response.json({ success: true, has_more: false, internal_calls: [
        { ...raw, call_index: 0, depth: 0, call_type: "CALL" },
        { ...raw, call_index: 1, depth: 1, call_type: "DELEGATECALL" },
        { ...raw, call_index: 2, depth: 1, call_type: "CALL", from_address: other, to_address: wallet },
      ] });
    }
    return new Response(null, { status: 503 });
  });
  const result = await indexWalletActivity(wallet);
  assert.deepEqual(result.coverage, { normal: true, tokens: true, internal: true, fees: true });
  assert.equal(result.activities.find((row) => row.type === "normal_tx")?.feeNative, 0.000021);
  assert.equal(result.activities.filter((row) => row.type === "internal_transfer").length, 1);
  assert.equal(result.activities.find((row) => row.type === "erc20_transfer")?.amount, 1);
  assert.ok(result.dataSourcesUsed.includes("hypurrtrace:tokentx"));
});

test("HypurrTrace distinguishes an empty successful scan from a refused request", async (t) => {
  const wallet = "0x" + "a".repeat(40);
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, results: { [wallet]: { has_more: false, erc20_transfers: [] } } }));
  assert.equal((await fetchTraceHistory(wallet, "tokentx")).complete, true);
  fetchMock.mock.mockImplementation(async () => new Response(null, { status: 429 }));
  assert.equal((await fetchTraceHistory(wallet, "tokentx")).complete, false);
});

test("HyperEVM reads successive NFT cursor pages without merging distinct ERC-1155 bins", async (t) => {
  const wallet = "0x" + "a".repeat(40);
  const seen: Array<string | undefined> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (!input.includes("trace.hypurrscan.io")) return new Response(null, { status: 403 });
    const { cursor } = JSON.parse(String(init?.body));
    seen.push(cursor);
    return Response.json({ success: true, has_more: !cursor, next_cursor: cursor ? null : "second",
      transfers: [{ tx_hash: "0x" + "1".repeat(64), block_number: 1, timestamp: "2026-01-01T00:00:00Z",
        token_address: "0x" + "b".repeat(40), token_type: "ERC1155", from_address: "0x" + "0".repeat(40),
        to_address: wallet, amount: "3", token_id: cursor ? "2" : "1", batch_index: cursor ? 1 : 0, log_index: 1 }] });
  });
  const history = await loadPositionTransfers(wallet);
  assert.equal(history.complete, true);
  assert.deepEqual(seen, [undefined, "second"]);
  assert.deepEqual(history.transfers.map((row) => row.id), [BigInt(1), BigInt(2)]);
});

test("HyperEVM returns verified zero activity without inventing a first transaction", async (t) => {
  const wallet = "0x" + "7".repeat(40);
  t.mock.method(globalThis, "fetch", async (input: string) => {
    if (input.includes("scan-api.hl.eco")) {
      return Response.json({ txPage: { total: 0, hasMore: false }, txs: [], rows: [], total: 0, hasMore: false });
    }
    return new Response(null, { status: 403 });
  });
  const result = await fetchHevmStatsFromApi(wallet);
  assert.equal(result.meta.noActivity, true);
  assert.equal(result.stats.volume, 0);
  assert.equal(result.stats.totalTxCount, 0);
  assert.equal(result.stats.twab, 0);
  assert.equal(result.stats.firstTxTime, null);
});

test("HyperEVM TWAB keeps a Hybra LP attributed during a known gauge deposit", () => {
  const wallet = "0x" + "a".repeat(40);
  const zero = "0x" + "0".repeat(40);
  const gauge = "0x4a3a2b5ad2ec46b752ebc39ce3ba5109031eed11";
  const nft: PositionTransfer = {
    contract: "0xcc9e3991360229fd13694022b9456d371f1a2568",
    id: BigInt(7), amount: BigInt(1), from: zero, to: wallet, standard: "erc721", timestamp: 100, block: 1, order: 0, symbol: "NFT",
  };
  const { intervals, unsupported } = buildPositionIntervals(wallet, [
    nft,
    { ...nft, from: wallet, to: gauge, timestamp: 200, block: 2 },
    { ...nft, from: gauge, to: wallet, timestamp: 300, block: 3 },
    { ...nft, from: wallet, to: zero, timestamp: 400, block: 4 },
  ], 50, 500);
  assert.deepEqual(intervals.map(({ start, end }) => [start, end]), [[100, 400]]);
  assert.deepEqual(unsupported, []);
});

test("HyperEVM values different liquidity bins by owned fraction and concentrated positions outside their range", () => {
  assert.deepEqual(binAmounts(BigInt(25), BigInt(100), BigInt(80), BigInt(20)), [BigInt(20), BigInt(5)]);
  assert.equal(binAmounts(BigInt(100), BigInt(50), BigInt(80), BigInt(20)), null);
  const below = concentratedAmounts(100, -100, 100, 0.5)!;
  const above = concentratedAmounts(100, -100, 100, 2)!;
  assert.ok(below[0] > 0 && below[1] === 0);
  assert.ok(above[0] === 0 && above[1] > 0);
});

test("HyperEVM TWAB values LP liquidity changes at event blocks and no longer counts them after exit", async () => {
  const contract = "0x" + "a".repeat(40);
  const token0 = "0x" + "b".repeat(40);
  const token1 = "0x" + "c".repeat(40);
  const price = async (token: string, timestamp: number) => ({ token, timestamp, priceUsd: 1, source: "stablecoin" as const });
  const { exposures } = await valuePositionIntervals([{
    contract, id: BigInt(7), amount: BigInt(1), manager: { protocol: "Test", family: "v3" },
    start: 100, end: 300, block: 10,
  }], {
    read: async (block, calls) => calls.map(({ to }) => to !== contract ? [BigInt(0)] : [
      0, 0, BigInt(token0), BigInt(token1), 0, -100, 100, block === 10 ? 10_000 : 20_000, 0, 0, 0, 0,
    ].map(BigInt)),
    blockAt: async () => null,
    nativeBalance: async () => null,
  }, { resolvePriceUsd: price }, async () => {}, new Map([[contract, [{ time: 200, block: 20 }]]]));
  const timeline = addExposuresToTimeline([], exposures, 50, 400);
  assert.deepEqual(timeline.map((s) => s.startTimestamp), [50, 100, 200, 300]);
  assert.equal(timeline[0].totalUsd, 0);
  assert.ok(timeline[1].totalUsd > 0);
  assert.ok(Math.abs(timeline[2].totalUsd - 2 * timeline[1].totalUsd) < 1e-8);
  assert.equal(timeline[3].totalUsd, 0);
});

test("HyperEVM TWAB replaces a vault receipt and subtracts a verified lending debt", async () => {
  const wallet = "0x" + "a".repeat(40);
  const token = "0x" + "b".repeat(40);
  const vault = "0x1822bd335489d84abdd0779a7dcaeda0625e83c8";
  const debt = "0x" + "c".repeat(40);
  const activities: RawActivity[] = [vault, debt].map((contractAddress) => ({
    txHash: "deposit", blockNumber: 1, timestamp: 100, to: wallet,
    contractAddress, type: "erc20_transfer", amount: 1, tokenSymbol: contractAddress === debt ? "variableDebtUSD" : "limUSD",
  }));
  const positions = await buildArchivedAccountPositions({
    wallet, start: 100, end: 200, activities, includeNative: false, warmup: async () => {},
    priceContext: { resolvePriceUsd: async (asset, timestamp) => ({ token: asset, timestamp, priceUsd: 1, source: "stablecoin" }) },
    archive: {
      blockAt: async () => null,
      nativeBalance: async () => null,
      read: async (_, calls) => calls.map(({ to, data }) => [
        data.startsWith("0x70a08231") ? BigInt(to === debt ? 30 : 100)
          : data.startsWith("0x07a2d13a") ? BigInt(125)
            : data === "0x313ce567" ? BigInt(0) : BigInt(token),
      ]),
    },
  });
  assert.deepEqual([...positions.skippedLedger].sort(), [vault, debt].sort());
  const timeline = addExposuresToTimeline([], positions.exposures, 100, 200);
  assert.equal(calculateTwabUsd(timeline).twabUsd, 95);
});

test("HyperEVM TWAB revalues balances without a new transfer and ignores later transactions", async () => {
  const day = 86_400;
  const start = Date.UTC(2026, 0, 1) / 1000;
  const wallet = "0x" + "a".repeat(40);
  const counterparty = "0x" + "b".repeat(40);
  const transfer: RawActivity = {
    txHash: "deposit", blockNumber: 1, timestamp: start, from: counterparty, to: wallet,
    type: "native_transfer", amount: 10,
  };
  const result = await buildPortfolioTimeline({
    wallet, startTimestamp: start, endTimestamp: start + 3 * day,
    activities: [
      transfer,
      { ...transfer, type: "internal_transfer", traceId: "0" },
      { ...transfer, txHash: "withdraw", from: wallet, to: counterparty, timestamp: start + 2.5 * day, amount: 10 },
      { ...transfer, timestamp: start + 4 * day, amount: 1_000 },
    ],
    priceContext: {
      resolvePriceUsd: async (token, timestamp) => ({
        token, timestamp, priceUsd: timestamp === start ? 10 : 20, source: "defillama",
      }),
    },
  });
  assert.deepEqual(result.segments.map((row) => row.totalUsd), [100, 200, 200, 0]);
  assert.ok(Math.abs(calculateTwabUsd(result.segments).twabUsd - 400 / 3) < 1e-8);
});

test("partial transfer history and missing native gas prevent a misleading TWAB", async () => {
  assert.equal(hasTwabTransferHistory({ normal: true, tokens: false, internal: true }), false);
  const wallet = "0x" + "a".repeat(40);
  const result = await buildPortfolioTimeline({
    wallet, startTimestamp: 86_400, endTimestamp: 172_800, nativeFeesComplete: false,
    activities: [{ txHash: "deposit", blockNumber: 1, timestamp: 86_400, to: wallet, type: "native_transfer", amount: 10 }],
    priceContext: { resolvePriceUsd: async () => { throw new Error("Incomplete history must skip pricing"); } },
  });
  assert.deepEqual(result.segments, []);
  assert.equal(result.reason, "native-history-incomplete");
});

test("HyperEVM TWAB replaces deposited wallet assets with priced receipts and excludes unpriced tokens", async () => {
  const wallet = "0x" + "a".repeat(40);
  const vault = "0x" + "b".repeat(40);
  const underlying = "0x" + "c".repeat(40);
  const receipt = "0x" + "d".repeat(40);
  const unpriced = "0x" + "e".repeat(40);
  const start = 86_400;
  const deposit = start + 43_200;
  const row: RawActivity = { txHash: "fund", blockNumber: 1, timestamp: start, to: wallet, type: "erc20_transfer", amount: 100 };
  const result = await buildPortfolioTimeline({
    wallet, startTimestamp: start, endTimestamp: start + 86_400,
    activities: [
      { ...row, contractAddress: underlying },
      { ...row, contractAddress: unpriced },
      { ...row, txHash: "vault", timestamp: deposit, contractAddress: underlying, from: wallet, to: vault },
      { ...row, txHash: "vault", timestamp: deposit, contractAddress: receipt, from: vault, amount: 50 },
    ],
    priceContext: {
      resolvePriceUsd: async (token, timestamp) => ({
        token, timestamp, priceUsd: token === unpriced ? 100 : token === receipt ? 2 : 1,
        source: token === unpriced ? "fallback_current" : "defillama",
      }),
    },
  });
  assert.deepEqual(result.segments.map((segment) => segment.positions.map((position) => position.asset)), [[underlying], [receipt]]);
  assert.deepEqual(result.excludedAssets, [unpriced]);
  assert.equal(calculateTwabUsd(result.segments).twabUsd, 100);
});

test("HyperEVMScan decodes UTC amounts and preserves gas paid on reverted transactions", () => {
  const rows = parseExplorerTransactions(`const quickExportTransactionListData = '[{"Txhash":"0xABC","Sender":"0xDEF","Receiver":"0x123","Status":"Error","Amount":"1,200.5","TxnFee":"0.001","DateTime":"2026-01-02 03:04:05","Blockno":"12"}]';`);
  assert.equal(rows?.[0].hash, "0xabc");
  assert.equal(rows?.[0].value, "1200500000000000000000");
  assert.equal(rows?.[0].feeNative, "0.001");
  assert.equal(rows?.[0].isError, "1");
  assert.equal(rows?.[0].timeStamp, Date.UTC(2026, 0, 2, 3, 4, 5) / 1000);
  assert.equal(parseExplorerTransactions("<html>Unavailable</html>"), null);
});

test("hl.eco follows internal trace cursors and distinguishes provider failure from an empty wallet", async (t) => {
  const fixture = { block: 10, tx_idx: 2, seq: 4, hash: "abc", ts: 1_700_000_000, from_a: "a", to_a: "b", value: "1" };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    requests.push(url.searchParams.get("before") ?? "");
    if (url.pathname.endsWith("/token-transfers")) return new Response("Unavailable", { status: 503 });
    const first = !url.searchParams.has("before");
    return Response.json({ rows: first ? [fixture] : [], hasMore: first });
  });
  const history = await fetchHlEcoHistory("0xa", "txlistinternal");
  assert.deepEqual(requests, ["", "10.2.4"]);
  assert.equal(history.complete, true);
  assert.equal(history.rows[0].traceId, 4);
  assert.equal((await fetchHlEcoHistory("0xa", "tokentx")).complete, false);
});

test("TWAB simple example equals 350 USD", () => {
  const day = 24 * 60 * 60;
  const segments: PortfolioSegment[] = [
    {
      startTimestamp: 0,
      endTimestamp: 3 * day,
      durationSeconds: 3 * day,
      totalUsd: 100,
      contribution: 100 * 3 * day,
      positions: [],
      priceSources: [],
    },
    {
      startTimestamp: 3 * day,
      endTimestamp: 7 * day,
      durationSeconds: 4 * day,
      totalUsd: 500,
      contribution: 500 * 4 * day,
      positions: [],
      priceSources: [],
    },
    {
      startTimestamp: 7 * day,
      endTimestamp: 10 * day,
      durationSeconds: 3 * day,
      totalUsd: 400,
      contribution: 400 * 3 * day,
      positions: [],
      priceSources: [],
    },
  ];

  const result = calculateTwabUsd(segments);
  assert.equal(result.twabUsd, 350);
});

test("TWAB net HEVM example includes wallet cash, LP exposure, and lending net debt", () => {
  const day = 24 * 60 * 60;
  const segments: PortfolioSegment[] = [
    {
      startTimestamp: 0,
      endTimestamp: 181 * day,
      durationSeconds: 181 * day,
      totalUsd: 600,
      contribution: 600 * 181 * day,
      positions: [],
      priceSources: [],
    },
    {
      startTimestamp: 181 * day,
      endTimestamp: 365 * day,
      durationSeconds: 184 * day,
      totalUsd: 10_100,
      contribution: 10_100 * 184 * day,
      positions: [],
      priceSources: [],
    },
  ];

  const result = calculateTwabUsd(segments);
  assert.equal(Number(result.twabUsd.toFixed(2)), 5389.04);
});

test("tx count breakdown tracks sent/received/erc20/internal/all", () => {
  const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const activities: RawActivity[] = [
    {
      txHash: "0x01",
      blockNumber: 1,
      timestamp: 1,
      from: wallet,
      to: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      type: "normal_tx",
    },
    {
      txHash: "0x02",
      blockNumber: 2,
      timestamp: 2,
      from: "0xcccccccccccccccccccccccccccccccccccccccc",
      to: wallet,
      type: "normal_tx",
    },
    {
      txHash: "0x03",
      blockNumber: 3,
      timestamp: 3,
      from: "0xcccccccccccccccccccccccccccccccccccccccc",
      to: wallet,
      type: "erc20_transfer",
      logIndex: 1,
    },
    {
      txHash: "0x04",
      blockNumber: 4,
      timestamp: 4,
      from: wallet,
      to: "0xdddddddddddddddddddddddddddddddddddddddd",
      type: "internal_transfer",
      traceId: "0_0",
    },
  ];

  const counts = calculateTxCounts(activities, wallet);
  assert.equal(counts.sentAccountTxCount, 1);
  assert.equal(counts.receivedAccountTxCount, 1);
  assert.equal(counts.erc20TransferCount, 1);
  assert.equal(counts.internalTxCount, 1);
  assert.equal(counts.allActivityTxCount, 4);
});

test("active periods count unique day and unique week", () => {
  const activities: RawActivity[] = [
    {
      txHash: "0x01",
      blockNumber: 1,
      timestamp: Date.UTC(2026, 0, 5, 10, 0, 0) / 1000,
      type: "normal_tx",
    },
    {
      txHash: "0x02",
      blockNumber: 2,
      timestamp: Date.UTC(2026, 0, 5, 18, 0, 0) / 1000,
      type: "erc20_transfer",
    },
    {
      txHash: "0x03",
      blockNumber: 3,
      timestamp: Date.UTC(2026, 0, 14, 10, 0, 0) / 1000,
      type: "internal_transfer",
    },
  ];

  const periods = calculateActivePeriods(activities);
  assert.equal(periods.activeDays, 2);
  assert.equal(periods.activeWeeks, 2);
});

test("bridge volume classifies Core->EVM and EVM->Core", async () => {
  const activities: ClassifiedActivity[] = [
    {
      txHash: "0x01",
      blockNumber: 1,
      timestamp: 1,
      from: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      to: "0x2222222222222222222222222222222222222222",
      type: "native_transfer",
      protocolId: "native",
      protocolName: "Native",
      category: "native",
      confidence: 1,
      amount: 1,
    },
    {
      txHash: "0x02",
      blockNumber: 2,
      timestamp: 2,
      from: "0x2222222222222222222222222222222222222222",
      to: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      type: "native_transfer",
      protocolId: "native",
      protocolName: "Native",
      category: "native",
      confidence: 1,
      amount: 1,
    },
  ];

  const bridge = await calculateBridgeVolume(activities, async () => 100);
  assert.equal(bridge.evmToCoreVolumeUsd, 100);
  assert.equal(bridge.coreToEvmVolumeUsd, 100);
  assert.equal(bridge.totalBridgeVolumeUsd, 200);
});

test("volume uses source-only tx aggregation and avoids double counting", async () => {
  const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const activities: ClassifiedActivity[] = [
    {
      txHash: "0xvol-1",
      blockNumber: 1,
      timestamp: 1,
      from: wallet,
      to: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      type: "erc20_transfer",
      protocolId: "erc20",
      protocolName: "ERC20",
      category: "erc20",
      confidence: 1,
      amount: 100,
      direction: "out",
      token: "USDC",
      amountRaw: "100000000",
      logIndex: 1,
    },
    {
      txHash: "0xvol-1",
      blockNumber: 1,
      timestamp: 1,
      from: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      to: wallet,
      type: "erc20_transfer",
      protocolId: "erc20",
      protocolName: "ERC20",
      category: "erc20",
      confidence: 1,
      amount: 99,
      direction: "in",
      token: "XYZ",
      amountRaw: "99000000",
      logIndex: 2,
    },
    {
      txHash: "0xvol-1",
      blockNumber: 1,
      timestamp: 1,
      from: wallet,
      to: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      type: "native_transfer",
      protocolId: "native",
      protocolName: "Native",
      category: "native",
      confidence: 1,
      amount: 3,
      direction: "out",
      token: "HYPE",
      amountRaw: "3000000000000000000",
    },
    {
      txHash: "0xvol-2",
      blockNumber: 2,
      timestamp: 2,
      from: wallet,
      to: "0xcccccccccccccccccccccccccccccccccccccccc",
      type: "native_transfer",
      protocolId: "native",
      protocolName: "Native",
      category: "native",
      confidence: 1,
      amount: 2,
      direction: "out",
      token: "HYPE",
      amountRaw: "2000000000000000000",
    },
  ];

  const result = await calculateVolumeUsd(activities, async (activity) => activity.amount ?? 0);
  assert.equal(result.totalVolumeUsd, 102);
  assert.equal(result.transferVolumeUsd, 102);
  assert.equal(result.bridgeVolumeUsd, 0);
});

test("bridge volume prefers concrete bridge transfers over duplicate bridge_event rows", async () => {
  const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const system = "0x2222222222222222222222222222222222222222";
  const activities: ClassifiedActivity[] = [
    {
      txHash: "0xbr-1",
      blockNumber: 1,
      timestamp: 1,
      from: wallet,
      to: system,
      type: "erc20_transfer",
      protocolId: "erc20",
      protocolName: "ERC20",
      category: "erc20",
      confidence: 1,
      amount: 50,
      direction: "out",
      token: "USDC",
      amountRaw: "50000000",
      logIndex: 1,
    },
    {
      txHash: "0xbr-1",
      blockNumber: 1,
      timestamp: 1,
      from: wallet,
      to: system,
      type: "bridge_event",
      protocolId: "bridge",
      protocolName: "Bridge",
      category: "bridge",
      confidence: 1,
      amount: 50,
      direction: "out",
      token: "USDC",
      amountRaw: "50000000",
      logIndex: 1,
    },
    {
      txHash: "0xbr-2",
      blockNumber: 2,
      timestamp: 2,
      from: system,
      to: wallet,
      type: "native_transfer",
      protocolId: "native",
      protocolName: "Native",
      category: "native",
      confidence: 1,
      amount: 25,
      direction: "in",
      token: "HYPE",
      amountRaw: "25000000000000000000",
    },
  ];

  const bridge = await calculateBridgeVolume(activities, async (activity) => activity.amount ?? 0);
  assert.equal(bridge.evmToCoreVolumeUsd, 50);
  assert.equal(bridge.coreToEvmVolumeUsd, 25);
  assert.equal(bridge.totalBridgeVolumeUsd, 75);
});

test("bridge detection does not treat random 0x20-prefixed address as system bridge", async () => {
  const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const random20Prefix = "0x20abcdefabcdefabcdefabcdefabcdefabcdef12";
  const activities: ClassifiedActivity[] = [
    {
      txHash: "0xnb-1",
      blockNumber: 1,
      timestamp: 1,
      from: wallet,
      to: random20Prefix,
      type: "erc20_transfer",
      protocolId: "erc20",
      protocolName: "ERC20",
      category: "erc20",
      confidence: 1,
      amount: 100,
      direction: "out",
      token: "USDC",
      amountRaw: "100000000",
      logIndex: 1,
    },
  ];

  const bridge = await calculateBridgeVolume(activities, async (activity) => activity.amount ?? 0);
  assert.equal(bridge.totalBridgeVolumeUsd, 0);
});

test("unknown token price is ignored and does not crash", async () => {
  const { context, ignoredTokens } = await createPriceContext();
  const price = await context.resolvePriceUsd("SOME_UNKNOWN_TOKEN_123456", Math.floor(Date.now() / 1000));
  assert.equal(price.source, "missing");
  assert.equal(ignoredTokens.length > 0, true);
});

test("staking TWAB applies undelegates forward without inflating historical stake", () => {
  const day = 24 * 60 * 60 * 1000;
  const validator = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const updates = [
    {
      time: day,
      delta: {
        delegate: {
          validator,
          amount: "100",
          isUndelegate: false,
        },
      },
    },
    {
      time: 6 * day,
      delta: {
        delegate: {
          validator,
          amount: "40",
          isUndelegate: true,
        },
      },
    },
  ];

  const twab = computeStakingTwabFromDelegatorHistory(updates, 11 * day, 60);
  assert.equal(twab, 80);
});

test("staking TWAB caps undelegates per validator", () => {
  const day = 24 * 60 * 60 * 1000;
  const updates = [
    {
      time: day,
      delta: {
        delegate: {
          validator: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          amount: "10",
          isUndelegate: false,
        },
      },
    },
    {
      time: 2 * day,
      delta: {
        delegate: {
          validator: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          amount: "10",
          isUndelegate: true,
        },
      },
    },
  ];

  const twab = computeStakingTwabFromDelegatorHistory(updates, 3 * day, 10);
  assert.equal(twab, 10);
});
