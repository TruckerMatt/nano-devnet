export type BlockSubtype = "send" | "receive" | "change";

export type DifficultyPreset = "dev" | "none" | "mainnet";

export interface NanoStateBlock {
  type: "state";
  account: string;
  previous: string;
  representative: string;
  balance: string;
  link: string;
  signature: string;
  work: string;
  link_as_account?: string;
}

export interface StoredBlock {
  hash: string;
  block: {
    type: "state";
    account: string;
    previous: string;
    representative: string;
    balance: string;
    link: string;
    signature: string;
    work: string;
    link_as_account: string;
  };
  subtype: BlockSubtype;
  /** True for the first block of an account chain (still reported as subtype "receive" in Nano RPC). */
  isOpen: boolean;
  amount: string;
  height: number;
  localTimestamp: number;
  confirmed: boolean;
  sourceAccount?: string;
  successor?: string;
}

export interface AccountState {
  account: string;
  publicKey: string;
  frontier: string;
  openBlock: string;
  representative: string;
  representativeBlock: string;
  balance: string;
  modifiedTimestamp: number;
  blockCount: number;
  confirmationHeight: number;
  confirmationHeightFrontier: string;
}

export interface ReceivableEntry {
  hash: string;
  source: string;
  amount: string;
  confirmed: boolean;
  timestamp: number;
}

export interface DevnetAccount {
  index: number;
  label: string;
  address: string;
  publicKey: string;
  privateKey: string;
}

export interface ChaosConfig {
  /** Artificial latency added to every RPC response in ms. */
  latencyMs: number;
  /** Number of upcoming standard RPC requests to fail (devnet_* bypasses this). */
  failNextRpc: number;
  /** HTTP status code returned when failNextRpc triggers (e.g. 429 or 503). */
  failStatus: number;
  /** Error message returned when failNextRpc triggers. */
  failMessage: string;
  /** When true, newly processed blocks auto-confirm (immediately or after confirmDelayMs). */
  autoConfirm: boolean;
  /** Delay before auto-confirmation in ms (0 = synchronous confirmation). */
  confirmDelayMs: number;
}

export interface DevnetOptions {
  host?: string;
  port?: number;
  wsPort?: number;
  mnemonic?: string;
  seed?: string;
  accountCount?: number;
  initialBalanceXno?: string;
  difficulty?: DifficultyPreset;
  /** Optional custom 16-hex minimum PoW threshold (overrides difficulty preset). */
  customThresholdHex?: string;
  autoConfirm?: boolean;
  confirmDelayMs?: number;
  corsOrigin?: string;
  stateFile?: string;
  quiet?: boolean;
}

export interface SerializedLedgerState {
  version: 1;
  mnemonic?: string;
  seed: string;
  genesis: DevnetAccount;
  knownAccounts: DevnetAccount[];
  difficulty: DifficultyPreset;
  customThresholdHex?: string;
  timeOffsetSeconds: number;
  chaos: ChaosConfig;
  blocks: Array<[string, StoredBlock]>;
  accounts: Array<[string, AccountState]>;
  receivables: Array<[string, Array<[string, ReceivableEntry]>]>;
  accountHistories: Array<[string, string[]]>;
  /** Hashes still waiting for delayed auto-confirmation (absent in 0.1.0 files). */
  pendingConfirmations?: string[];
}
