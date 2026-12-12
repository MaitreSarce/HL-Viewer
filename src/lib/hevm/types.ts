export type RawActivity = {
  txHash: string;
  blockNumber: number;
  timestamp: number;
  from?: string;
  to?: string;
  contractAddress?: string;
  type:
    | "normal_tx"
    | "native_transfer"
    | "erc20_transfer"
    | "internal_transfer"
    | "contract_log"
    | "defi_event"
    | "bridge_event";
  token?: string;
  tokenSymbol?: string;
  amountRaw?: string;
  amount?: number;
  feeNative?: number;
  direction?: "in" | "out" | "self" | "unknown";
  logIndex?: number;
  traceId?: string;
  methodId?: string;
  topics?: string[];
  data?: string;
  source?:
    | "etherscan_v2_txlist"
    | "etherscan_v2_tokentx"
    | "etherscan_v2_internal"
    | "hyperscan_txlist"
    | "hyperscan_tokentx"
    | "hyperscan_internal"
    | "hl_eco_txlist"
    | "hl_eco_tokentx"
    | "hl_eco_internal"
    | "hypurrtrace_txlist"
    | "hypurrtrace_tokentx"
    | "hypurrtrace_internal"
    | "hyperevmscan_txlist"
    | "rpc_receipt_log"
    | "rpc_getLogs";
};

export type Protocol = {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  contracts: string[];
  source: "defillama" | "manual" | "detected";
};

export type PriceResult = {
  token: string;
  timestamp: number;
  priceUsd: number | null;
  source: "defillama" | "stablecoin" | "onchain" | "fallback_current" | "missing";
};

export type Position = {
  protocol: string;
  category: string;
  asset: string;
  amount: number;
  valueUsd: number;
  blockNumber: number;
  timestamp: number;
  source: "wallet_balance" | "lending" | "vault" | "lp" | "staking" | "bridge" | "unknown";
};

export type PortfolioSegment = {
  startTimestamp: number;
  endTimestamp: number;
  durationSeconds: number;
  totalUsd: number;
  contribution: number;
  positions: Position[];
  priceSources: PriceResult[];
};

export type ClassifiedActivity = RawActivity & {
  protocolId: string;
  protocolName: string;
  category: "dex" | "lending" | "vault" | "staking" | "bridge" | "erc20" | "native" | "unknown";
  confidence: number;
};

export type PriceContext = {
  resolvePriceUsd: (token: string, timestamp: number) => Promise<PriceResult>;
};

export interface HevmProtocolAdapter {
  id: string;
  name: string;
  category: "dex" | "lending" | "vault" | "staking" | "bridge" | "erc20" | "native" | "unknown";
  contracts: string[];
  classifyActivity(activity: RawActivity): ClassifiedActivity[];
  getPositions(wallet: string, blockNumber: number): Promise<Position[]>;
  getVolumeUsd(activity: ClassifiedActivity, priceContext: PriceContext): Promise<number>;
}

export type HevmIndexerResult = {
  activities: RawActivity[];
  warnings: string[];
  errors: Array<{ stage: string; message: string }>;
  dataSourcesUsed: string[];
  coverage: { normal: boolean; tokens: boolean; internal: boolean; fees: boolean };
  tokenPrecisionComplete: boolean;
  normalTotal?: number;
};

export type HevmDashboardStats = {
  wallet: string;
  chainId: 999;
  startTime: number;
  endTime: number;

  twabUsd: number | null;
  twabSegments: PortfolioSegment[];
  currentPortfolioUsd: number;
  currentPositions: Position[];

  volume: {
    totalVolumeUsd: number;
    swapVolumeUsd: number;
    bridgeVolumeUsd: number;
    lendingVolumeUsd: number;
    stakingVolumeUsd: number;
    transferVolumeUsd: number;
    otherContractVolumeUsd: number;
  };

  contracts: {
    directContracts: number;
    touchedContracts: number;
    protocolContracts: number;
    list: string[];
  };

  activePeriods: {
    activeDays: number;
    activeWeeks: number;
    activeMonths: number;
    activeYears: number;
  };

  walletAge: {
    firstSeenTimestamp: number;
    ageSeconds: number;
    ageDays: number;
  };

  bridge: {
    coreToEvmVolumeUsd: number;
    evmToCoreVolumeUsd: number;
    externalBridgeVolumeUsd: number;
    totalBridgeVolumeUsd: number;
  };

  txCounts: {
    sentAccountTxCount: number;
    receivedAccountTxCount: number;
    erc20TransferCount: number;
    internalTxCount: number;
    contractInteractionCount: number;
    allActivityTxCount: number;
  };

  feesPaidUsd: number | null;
  volumePoints: Array<{ startTimestamp: number; totalUsd: number }>;

  debug: {
    ignoredTokens: Array<{ token: string; timestamp: number }>;
    unknownContracts: string[];
    unclassifiedActivities: RawActivity[];
    priceErrors: Array<{ token?: string; timestamp?: number; source: string; error: string }>;
    dataSourcesUsed: string[];
    confidenceScore: number;
    volumeBreakdownByCategory: Record<string, number>;
    txCountBreakdown: Record<string, number>;
    protocolClassification: Record<string, number>;
    twabSummary: {
      durationSeconds: number;
      area: number;
      segmentCount: number;
      excludedAssets: string[];
      warnings: string[];
      byProtocol: Record<string, number>;
      lpIntervals: number;
      lpSamples: number;
      missingSamples: Record<string, number>;
      unsupportedContracts: Array<{ contract: string; label: string }>;
    };
    indexer: {
      warnings: string[];
      errors: Array<{ stage: string; message: string }>;
      partial: boolean;
      coverage: HevmIndexerResult["coverage"];
      noActivity: boolean;
      volumePartial: boolean;
      feesPartial: boolean;
      tokenPrecisionComplete: boolean;
    };
  };
};
