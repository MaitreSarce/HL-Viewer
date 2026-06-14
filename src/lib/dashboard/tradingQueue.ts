type QueueTicket = {
  id: string;
  createdAt: number;
  resolve: (release: () => void) => void;
};

export type TradingApiLoadStatus = {
  activeScans: number;
  queuedScans: number;
  maxConcurrentScans: number;
  recentRequestsLastMinute: number;
  oldestQueuedMs: number;
  status: "low" | "busy" | "queueing";
  mode: "distributed" | "local";
};

type TradingQueueState = {
  active: QueueTicket[];
  waiting: QueueTicket[];
  recentStartedAt: number[];
};

type RedisRestConfig = {
  url: string;
  token: string;
};

const GLOBAL_KEY = "__hlViewerTradingApiQueue";
const DEFAULT_MAX_CONCURRENT_SCANS = 1;
const LOCK_TTL_MS = 15 * 60 * 1000;
const WAIT_POLL_MS = 1_250;
const REDIS_PREFIX = "hl-viewer:trading-api-queue";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const getMaxConcurrentScans = () => {
  const configured = Number(process.env.HL_TRADING_SCAN_CONCURRENCY ?? "");
  if (Number.isFinite(configured) && configured >= 1) return Math.floor(configured);
  return DEFAULT_MAX_CONCURRENT_SCANS;
};

const getRedisConfig = (): RedisRestConfig | null => {
  const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url, token };
};

const redisCommand = async <T>(config: RedisRestConfig, command: unknown[]): Promise<T | null> => {
  const response = await fetch(config.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  if (!response.ok) return null;
  const payload = (await response.json().catch(() => null)) as { result?: T } | null;
  return payload?.result ?? null;
};

const keyForSlot = (slot: number) => `${REDIS_PREFIX}:slot:${slot}`;
const waitingKey = `${REDIS_PREFIX}:waiting`;
const waitingSinceKey = `${REDIS_PREFIX}:waiting-since`;
const recentKey = `${REDIS_PREFIX}:recent-starts`;

const createId = () => {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const getQueueState = (): TradingQueueState => {
  const globalStore = globalThis as typeof globalThis & { [GLOBAL_KEY]?: TradingQueueState };
  if (!globalStore[GLOBAL_KEY]) {
    globalStore[GLOBAL_KEY] = {
      active: [],
      waiting: [],
      recentStartedAt: [],
    };
  }
  return globalStore[GLOBAL_KEY];
};

const pruneRecent = (state: TradingQueueState) => {
  const cutoff = Date.now() - 60_000;
  state.recentStartedAt = state.recentStartedAt.filter((time) => time >= cutoff);
};

const startLocalTicket = (state: TradingQueueState, ticket: QueueTicket) => {
  state.active.push(ticket);
  state.recentStartedAt.push(Date.now());
  pruneRecent(state);
  ticket.resolve(() => {
    const latestState = getQueueState();
    latestState.active = latestState.active.filter((activeTicket) => activeTicket.id !== ticket.id);
    drainLocalQueue();
  });
};

const drainLocalQueue = () => {
  const state = getQueueState();
  const maxConcurrentScans = getMaxConcurrentScans();
  while (state.active.length < maxConcurrentScans && state.waiting.length > 0) {
    const ticket = state.waiting.shift();
    if (ticket) startLocalTicket(state, ticket);
  }
};

const getLocalLoadStatus = (): TradingApiLoadStatus => {
  const state = getQueueState();
  pruneRecent(state);
  const maxConcurrentScans = getMaxConcurrentScans();
  const oldestQueuedAt = state.waiting[0]?.createdAt;
  const queuedScans = state.waiting.length;
  const activeScans = state.active.length;

  return {
    activeScans,
    queuedScans,
    maxConcurrentScans,
    recentRequestsLastMinute: state.recentStartedAt.length,
    oldestQueuedMs: oldestQueuedAt ? Math.max(0, Date.now() - oldestQueuedAt) : 0,
    status: queuedScans > 0 ? "queueing" : activeScans >= maxConcurrentScans ? "busy" : "low",
    mode: "local",
  };
};

const getDistributedLoadStatus = async (config: RedisRestConfig): Promise<TradingApiLoadStatus> => {
  const maxConcurrentScans = getMaxConcurrentScans();
  const now = Date.now();
  const waitingRaw = await redisCommand<string | number>(config, ["GET", waitingKey]);
  const waitingSinceRaw = await redisCommand<string | number>(config, ["GET", waitingSinceKey]);
  await redisCommand(config, ["ZREMRANGEBYSCORE", recentKey, 0, now - 60_000]);
  const recentRaw = await redisCommand<string | number>(config, ["ZCARD", recentKey]);

  let activeScans = 0;
  for (let slot = 0; slot < maxConcurrentScans; slot += 1) {
    const owner = await redisCommand<string>(config, ["GET", keyForSlot(slot)]);
    if (owner) activeScans += 1;
  }

  const queuedScans = Math.max(0, Number(waitingRaw ?? 0) || 0);
  const waitingSince = Number(waitingSinceRaw ?? 0) || 0;

  return {
    activeScans,
    queuedScans,
    maxConcurrentScans,
    recentRequestsLastMinute: Math.max(0, Number(recentRaw ?? 0) || 0),
    oldestQueuedMs: queuedScans > 0 && waitingSince > 0 ? Math.max(0, now - waitingSince) : 0,
    status: queuedScans > 0 ? "queueing" : activeScans >= maxConcurrentScans ? "busy" : "low",
    mode: "distributed",
  };
};

const acquireDistributedSlot = async (config: RedisRestConfig, owner: string): Promise<() => void> => {
  let registeredWaiting = false;

  while (true) {
    for (let slot = 0; slot < getMaxConcurrentScans(); slot += 1) {
      const slotKey = keyForSlot(slot);
      const acquired = await redisCommand<string>(config, ["SET", slotKey, owner, "NX", "PX", LOCK_TTL_MS]);
      if (acquired === "OK") {
        if (registeredWaiting) {
          await redisCommand(config, ["DECR", waitingKey]);
          await redisCommand(config, ["DEL", waitingSinceKey]);
        }
        const now = Date.now();
        await redisCommand(config, ["ZADD", recentKey, now, `${owner}:${now}`]);
        await redisCommand(config, ["EXPIRE", recentKey, 90]);

        return () => {
          void (async () => {
            const currentOwner = await redisCommand<string>(config, ["GET", slotKey]);
            if (currentOwner === owner) await redisCommand(config, ["DEL", slotKey]);
          })();
        };
      }
    }

    if (!registeredWaiting) {
      registeredWaiting = true;
      await redisCommand(config, ["INCR", waitingKey]);
      await redisCommand(config, ["SET", waitingSinceKey, Date.now(), "NX", "PX", LOCK_TTL_MS]);
      await redisCommand(config, ["EXPIRE", waitingKey, Math.ceil(LOCK_TTL_MS / 1000)]);
    }

    await sleep(WAIT_POLL_MS + Math.floor(Math.random() * 500));
  }
};

const runWithLocalQueue = async <T>(task: () => Promise<T>): Promise<T> => {
  let release: () => void = () => undefined;
  const state = getQueueState();

  await new Promise<void>((resolve) => {
    const ticket: QueueTicket = {
      id: createId(),
      createdAt: Date.now(),
      resolve: (releaseFn) => {
        release = releaseFn;
        resolve();
      },
    };

    if (state.active.length < getMaxConcurrentScans()) {
      startLocalTicket(state, ticket);
      return;
    }

    state.waiting.push(ticket);
  });

  try {
    return await task();
  } finally {
    release();
  }
};

export const getTradingApiLoadStatus = async (): Promise<TradingApiLoadStatus> => {
  const config = getRedisConfig();
  if (!config) return getLocalLoadStatus();
  try {
    return await getDistributedLoadStatus(config);
  } catch {
    return getLocalLoadStatus();
  }
};

export const runWithTradingApiQueue = async <T>(address: string, task: () => Promise<T>): Promise<T> => {
  const config = getRedisConfig();
  if (!config) return runWithLocalQueue(task);

  let release: () => void = () => undefined;
  const owner = `${address.toLowerCase()}:${createId()}`;
  try {
    release = await acquireDistributedSlot(config, owner);
    return await task();
  } catch (error) {
    if (!release) return runWithLocalQueue(task);
    throw error;
  } finally {
    release();
  }
};
