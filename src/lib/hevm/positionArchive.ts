import { isEvmAddress } from "@/lib/dashboard/shared";

const RPC_TIMEOUT = 6_000;
const DEFAULT_ARCHIVE_RPC = "https://hyperliquid.drpc.org";
const MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11";
const ARCHIVE_PROBE = "0x934c4f47b2d3ffca0156a45deb3a436202af1efa";

export type StateCall = { to: string; data: string };
export type StateWords = bigint[];

export const addressWord = (address: string) => BigInt(address);
export const callData = (selector: string, ...args: bigint[]) =>
  "0x" + selector + args.map((n) => word(n)).join("");
export const readAddress = (value: bigint | undefined) => value && value < BigInt(2) ** BigInt(160)
  ? "0x" + value.toString(16).padStart(40, "0")
  : null;

const word = (n: bigint | number) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, "0");

const encodeMulticall = (calls: StateCall[]) => {
  const items = calls.map(({ to, data }) => {
    const body = data.slice(2);
    return word(addressWord(to)) + word(1) + word(96) + word(body.length / 2) + body.padEnd(Math.ceil(body.length / 64) * 64, "0");
  });
  let offset = items.length * 32;
  const offsets = items.map((item) => {
    const head = word(offset);
    offset += item.length / 2;
    return head;
  });
  return "0x82ad56cb" + word(32) + word(items.length) + offsets.join("") + items.join("");
};

const words = (data: unknown): StateWords | null =>
  typeof data === "string" && /^0x(?:[\da-f]{64})+$/i.test(data)
    ? data.slice(2).match(/.{64}/g)!.map((n) => BigInt("0x" + n))
    : null;

const decodeMulticall = (data: unknown, count: number) => {
  const values = words(data);
  if (!values || values[0] !== BigInt(32) || values[1] !== BigInt(count)) return null;
  return Array.from({ length: count }, (_, i) => {
    const ptr = 2 + Number((values[2 + i] ?? BigInt(0)) / BigInt(32));
    if (ptr < count + 2 || values[ptr] !== BigInt(1) || values[ptr + 1] !== BigInt(64)) return null;
    const size = Number(values[ptr + 2] ?? BigInt(0));
    if (!Number.isSafeInteger(size) || size <= 0 || size % 32 || ptr + 3 + size / 32 > values.length) return null;
    return values.slice(ptr + 3, ptr + 3 + size / 32);
  });
};

const getJson = async (url: string, init?: RequestInit) => {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(RPC_TIMEOUT), cache: "no-store" });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
};

export interface PositionArchive {
  read(block: number, calls: StateCall[]): Promise<Array<StateWords | null>>;
  blockAt(timestamp: number): Promise<number | null>;
  nativeBalance(block: number, wallet: string): Promise<number | null>;
}

export const createPositionArchive = (deadlineMs = Infinity): PositionArchive => {
  const configuredUrl = process.env.HEVM_ARCHIVE_RPC_URL?.trim();
  const url = configuredUrl || DEFAULT_ARCHIVE_RPC;
  const deadline = Math.min(Date.now() + 95_000, deadlineMs);
  let nextCallAt = 0;
  let throttledUntil = 0;
  const rpc = async (method: string, params: unknown[]) => {
    if (Date.now() < throttledUntil || Date.now() >= deadline) return null;
    if (!configuredUrl) {
      const start = Math.max(Date.now(), nextCallAt);
      if (start >= deadline) return null;
      nextCallAt = start + 140;
      if (start > Date.now()) await new Promise((resolve) => setTimeout(resolve, start - Date.now()));
      if (Date.now() < throttledUntil || Date.now() >= deadline) return null;
    }
    const payload = await getJson(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (payload?.error && /rate limit|too many requests/i.test(String(payload.error.message ?? ""))) {
      throttledUntil = Date.now() + 8_000;
    }
    return payload?.result ?? null;
  };
  const tag = (block: number) => "0x" + block.toString(16);
  // The official RPC can silently serve latest state for a historical request.
  const verified = Promise.all([
    rpc("eth_chainId", []),
    rpc("eth_call", [{ to: ARCHIVE_PROBE, data: "0x06fdde03" }, "0x1"]),
    rpc("eth_call", [{ to: ARCHIVE_PROBE, data: "0x06fdde03" }, "latest"]),
  ]).then(([chain, old, latest]) => chain === "0x3e7" && old === "0x" && typeof latest === "string" && latest.length > 10);
  const blockCache = new Map<number, Promise<number | null>>();
  return {
    async read(block, calls) {
      if (!calls.length) return [];
      if (!Number.isSafeInteger(block) || block < 1 || !(await verified) ||
        calls.some((call) => !isEvmAddress(call.to) || !/^0x[\da-f]+$/i.test(call.data))) return calls.map(() => null);
      if (calls.length === 1) return [words(await rpc("eth_call", [calls[0], tag(block)]))];
      const result = await rpc("eth_call", [{ to: MULTICALL, data: encodeMulticall(calls) }, tag(block)]);
      return decodeMulticall(result, calls.length) ?? calls.map(() => null);
    },
    blockAt(timestamp) {
      if (!blockCache.has(timestamp)) {
        blockCache.set(timestamp, (async () => {
          if (!(await verified) || Date.now() >= deadline) return null;
          const point = await getJson(`https://coins.llama.fi/block/hyperliquid/${timestamp}`);
          const height = Number(point?.height);
          if (!Number.isSafeInteger(height) || height < 1) return null;
          const block = await rpc("eth_getBlockByNumber", [tag(height), false]);
          const blockTime = Number(block?.timestamp);
          return Number.isFinite(blockTime) && blockTime <= timestamp && timestamp - blockTime <= 120 ? height : null;
        })());
      }
      return blockCache.get(timestamp)!;
    },
    async nativeBalance(block, wallet) {
      if (!(await verified)) return null;
      const result = await rpc("eth_getBalance", [wallet, tag(block)]);
      return typeof result === "string" && /^0x[\da-f]+$/i.test(result) ? Number(BigInt(result)) / 1e18 : null;
    },
  };
};
