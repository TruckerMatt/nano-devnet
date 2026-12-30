import { randomUUID } from "node:crypto";
import { block, tools, wallet } from "./nano-web";
import {
  bytesToHex,
  computeStateBlockHash,
  hexToBytes,
  nanoAddressToPublicKey,
  publicKeyToNanoAddress,
} from "./blake2b";
import type {
  AccountState,
  BlockSubtype,
  ChaosConfig,
  DevnetAccount,
  DevnetOptions,
  DifficultyPreset,
  NanoStateBlock,
  ReceivableEntry,
  SerializedLedgerState,
  StoredBlock,
} from "./types";
import {
  DIFFICULTY_THRESHOLDS,
  formatThresholdHex,
  generateWork,
  thresholdForPreset,
  validateWork,
} from "./work";

export const ZERO_HASH = "0".repeat(64);
export const RAW_PER_XNO = 10n ** 30n;
export const TOTAL_SUPPLY_RAW = 133_248_297n * RAW_PER_XNO;
const UINT128_MAX = (1n << 128n) - 1n;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_128_RE = /^[0-9a-fA-F]{128}$/;
const HEX_16_RE = /^[0-9a-fA-F]{16}$/;
const UINT_RE = /^\d+$/;
const XNO_DECIMAL_RE = /^\d{1,12}(?:\.\d{1,30})?$/;
const MAX_SNAPSHOTS = 50;
const BOOTSTRAP_WORK = "0".repeat(16);

/** Standard 24-word BIP39 test vector mnemonic — LOCAL DEVNET ONLY. NEVER USE ON MAINNET. */
export const DEFAULT_DEVNET_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

const GENESIS_LEGACY_SEED =
  "0000000000000000000000000000000000000000000000000000000000000001";

export function xnoToRaw(xno: string): bigint {
  const trimmed = xno.trim();
  if (!XNO_DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid XNO decimal amount: "${xno}"`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  return BigInt(whole) * RAW_PER_XNO + BigInt(frac.padEnd(30, "0"));
}

export function rawToXno(raw: bigint | string): string {
  const val = typeof raw === "bigint" ? raw : BigInt(raw);
  if (val < 0n) return `-${rawToXno(-val)}`;
  const whole = val / RAW_PER_XNO;
  const frac = (val % RAW_PER_XNO).toString().padStart(30, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
}

export function normalizeAddress(address: string): string {
  if (address.startsWith("xrb_")) {
    return `nano_${address.slice(4)}`;
  }
  return address;
}

export function isValidAddress(address: string): boolean {
  return typeof address === "string" && tools.validateAddress(address);
}

export interface ProcessBlockOptions {
  expectedSubtype?: string;
  skipWorkValidation?: boolean;
}

export type ProcessBlockResult =
  | { ok: true; hash: string; block: StoredBlock }
  | { ok: false; error: string };

interface InternalSnapshot {
  blocks: Array<[string, StoredBlock]>;
  accounts: Array<[string, AccountState]>;
  receivables: Array<[string, Array<[string, ReceivableEntry]>]>;
  timeOffsetSeconds: number;
  chaos: ChaosConfig;
  difficulty: DifficultyPreset;
  customThresholdHex?: string;
  /** Hashes whose delayed auto-confirmation had not fired yet. */
  pendingConfirmations: string[];
}

export class NanoLedger {
  public readonly mnemonic?: string;
  public readonly seed: string;
  public readonly genesis: DevnetAccount;
  public readonly knownAccounts: DevnetAccount[] = [];
  private readonly knownByAddress = new Map<string, DevnetAccount>();

  public difficulty: DifficultyPreset;
  public customThresholdHex?: string;
  public timeOffsetSeconds = 0;
  public chaos: ChaosConfig;

  private readonly defaultDifficulty: DifficultyPreset;
  private readonly defaultCustomThresholdHex?: string;
  private readonly defaultAutoConfirm: boolean;
  private readonly defaultConfirmDelayMs: number;
  private readonly accountCount: number;
  private readonly initialBalanceRaw: bigint;
  private readonly onBlockConfirmed?: (block: StoredBlock) => void;

  private blocks = new Map<string, StoredBlock>();
  private accounts = new Map<string, AccountState>();
  private receivables = new Map<string, Map<string, ReceivableEntry>>();
  private snapshots = new Map<string, InternalSnapshot>();
  /** Delayed auto-confirmations that have not fired yet, keyed by block hash. */
  private pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    options: DevnetOptions & {
      onBlockConfirmed?: (block: StoredBlock) => void;
    } = {}
  ) {
    this.defaultDifficulty = options.difficulty ?? "dev";
    this.defaultCustomThresholdHex =
      options.customThresholdHex && HEX_16_RE.test(options.customThresholdHex)
        ? options.customThresholdHex.toLowerCase()
        : undefined;
    if (options.customThresholdHex !== undefined && !this.defaultCustomThresholdHex) {
      throw new Error("customThresholdHex must be a 16-character hex string");
    }
    this.defaultAutoConfirm = options.autoConfirm ?? true;
    this.defaultConfirmDelayMs = Math.max(0, options.confirmDelayMs ?? 0);

    this.difficulty = this.defaultDifficulty;
    this.customThresholdHex = this.defaultCustomThresholdHex;
    this.accountCount = Math.max(1, Math.min(50, options.accountCount ?? 10));
    this.initialBalanceRaw = xnoToRaw(options.initialBalanceXno ?? "1000");
    this.onBlockConfirmed = options.onBlockConfirmed;

    this.chaos = {
      latencyMs: 0,
      failNextRpc: 0,
      failStatus: 429,
      failMessage: "Rate limit exceeded (simulated devnet chaos)",
      autoConfirm: this.defaultAutoConfirm,
      confirmDelayMs: this.defaultConfirmDelayMs,
    };

    // Derive deterministic Genesis account from dedicated legacy seed.
    const genesisWallet = wallet.fromLegacySeed(GENESIS_LEGACY_SEED);
    const genesisAcc = genesisWallet.accounts[0];
    this.genesis = {
      index: -1,
      label: "Genesis / Faucet",
      address: normalizeAddress(genesisAcc.address),
      publicKey: genesisAcc.publicKey.toUpperCase(),
      privateKey: genesisAcc.privateKey.toUpperCase(),
    };
    this.knownByAddress.set(this.genesis.address, this.genesis);

    // Derive deterministic test accounts.
    if (options.seed) {
      if (!HEX_128_RE.test(options.seed)) {
        throw new Error("seed must be a 128-character hex string (64 bytes)");
      }
      this.seed = options.seed.toUpperCase();
      this.mnemonic = undefined;
    } else {
      const m = options.mnemonic ?? DEFAULT_DEVNET_MNEMONIC;
      const derived = wallet.fromMnemonic(m);
      this.mnemonic = m;
      this.seed = derived.seed.toUpperCase();
    }

    const derivedAccounts = wallet.accounts(this.seed, 0, this.accountCount - 1);
    for (let i = 0; i < derivedAccounts.length; i++) {
      const acc = derivedAccounts[i];
      const devAcc: DevnetAccount = {
        index: i,
        label: `Account #${i}`,
        address: normalizeAddress(acc.address),
        publicKey: acc.publicKey.toUpperCase(),
        privateKey: acc.privateKey.toUpperCase(),
      };
      this.knownAccounts.push(devAcc);
      this.knownByAddress.set(devAcc.address, devAcc);
    }

    this.bootstrapGenesisAndAccounts();
  }

  public nowSeconds(): number {
    return Math.floor(Date.now() / 1000) + this.timeOffsetSeconds;
  }

  public nowMillis(): number {
    return Date.now() + this.timeOffsetSeconds * 1000;
  }

  public advanceTime(seconds: number): number {
    if (!Number.isFinite(seconds)) {
      throw new Error("seconds must be finite");
    }
    this.timeOffsetSeconds += Math.floor(seconds);
    return this.nowSeconds();
  }

  public setTime(unixSeconds: number): number {
    if (!Number.isFinite(unixSeconds) || unixSeconds < 0) {
      throw new Error("unixSeconds must be a non-negative finite number");
    }
    const realNow = Math.floor(Date.now() / 1000);
    this.timeOffsetSeconds = Math.floor(unixSeconds) - realNow;
    return this.nowSeconds();
  }

  public getThreshold(isReceive = false): bigint {
    return thresholdForPreset(
      this.difficulty,
      isReceive,
      this.customThresholdHex
    );
  }

  public getThresholdHex(isReceive = false): string {
    return formatThresholdHex(this.getThreshold(isReceive));
  }

  public getBlockCount(): { count: number; unchecked: number; cemented: number } {
    let cemented = 0;
    for (const b of this.blocks.values()) {
      if (b.confirmed) cemented++;
    }
    return {
      count: this.blocks.size,
      unchecked: 0,
      cemented,
    };
  }

  public getAccountCount(): number {
    return this.accounts.size;
  }

  public getAccount(address: string): AccountState | undefined {
    return this.accounts.get(normalizeAddress(address));
  }

  public getKnownAccount(address: string): DevnetAccount | undefined {
    return this.knownByAddress.get(normalizeAddress(address));
  }

  public getBlock(hash: string): StoredBlock | undefined {
    return this.blocks.get(hash.toUpperCase());
  }

  public getReceivables(address: string): ReceivableEntry[] {
    const map = this.receivables.get(normalizeAddress(address));
    if (!map) return [];
    return Array.from(map.values());
  }

  /**
   * With `onlyConfirmed`, the balance is the one at the account's confirmation
   * height and unconfirmed incoming sends are left out (the RPC default).
   */
  public getAccountBalance(address: string, onlyConfirmed = false): {
    balance: string;
    pending: string;
    receivable: string;
  } {
    const norm = normalizeAddress(address);
    const acc = this.accounts.get(norm);
    let balance = acc ? acc.balance : "0";
    if (acc && onlyConfirmed) {
      balance =
        this.blocks.get(acc.confirmationHeightFrontier)?.block.balance ?? "0";
    }
    let pendingBig = 0n;
    const map = this.receivables.get(norm);
    if (map) {
      for (const entry of map.values()) {
        if (onlyConfirmed && !entry.confirmed) continue;
        pendingBig += BigInt(entry.amount);
      }
    }
    const pending = pendingBig.toString();
    return { balance, pending, receivable: pending };
  }

  /** Voting weight: total balance of all accounts that delegate to `address`. */
  public getAccountWeight(address: string): string {
    const norm = normalizeAddress(address);
    let weight = 0n;
    for (const acc of this.accounts.values()) {
      if (acc.representative === norm) weight += BigInt(acc.balance);
    }
    return weight.toString();
  }

  public getAccountHistory(
    address: string,
    count = 10,
    head?: string
  ): StoredBlock[] {
    return this.getAccountHistoryPage(address, count, head, true).blocks;
  }

  /**
   * Like getAccountHistory, but can leave change blocks out. Those do not use up `count`.
   * `previous` is where the walk stopped, or undefined once the open block was reached.
   */
  public getAccountHistoryPage(
    address: string,
    count: number,
    head: string | undefined,
    includeChanges: boolean
  ): { blocks: StoredBlock[]; previous?: string } {
    const norm = normalizeAddress(address);
    const acc = this.accounts.get(norm);
    if (!acc) return { blocks: [] };
    const startHash = head ? head.toUpperCase() : acc.frontier;
    const results: StoredBlock[] = [];
    let currentHash = startHash;
    while (currentHash !== ZERO_HASH && results.length < count) {
      const b = this.blocks.get(currentHash);
      if (!b || b.block.account !== norm) break;
      if (includeChanges || b.subtype !== "change") results.push(b);
      currentHash = b.block.previous;
    }
    return {
      blocks: results,
      previous: this.blocks.has(currentHash) ? currentHash : undefined,
    };
  }

  public getRecentBlocks(limit = 50): StoredBlock[] {
    const all = Array.from(this.blocks.values());
    return all.slice(Math.max(0, all.length - limit)).reverse();
  }

  private getOrCreateReceivableMap(address: string): Map<string, ReceivableEntry> {
    let map = this.receivables.get(address);
    if (!map) {
      map = new Map();
      this.receivables.set(address, map);
    }
    return map;
  }

  private bootstrapGenesisAndAccounts(): void {
    this.clearPendingTimers();
    this.blocks.clear();
    this.accounts.clear();
    this.receivables.clear();

    // Real signed Genesis open block holding TOTAL_SUPPLY_RAW.
    const genesisOpenSigned = block.receive(
      {
        walletBalanceRaw: "0",
        toAddress: this.genesis.address,
        representativeAddress: this.genesis.address,
        frontier: ZERO_HASH,
        transactionHash: this.genesis.publicKey,
        amountRaw: TOTAL_SUPPLY_RAW.toString(),
        work: generateWork(this.genesis.publicKey, 0n).work,
      },
      this.genesis.privateKey
    );

    const genesisHash = computeStateBlockHash({
      account: this.genesis.address,
      previous: ZERO_HASH,
      representative: this.genesis.address,
      balance: TOTAL_SUPPLY_RAW.toString(),
      link: this.genesis.publicKey,
    })!;

    const nowSec = this.nowSeconds();
    const genesisBlock: StoredBlock = {
      hash: genesisHash,
      block: {
        type: "state",
        account: this.genesis.address,
        previous: ZERO_HASH,
        representative: this.genesis.address,
        balance: TOTAL_SUPPLY_RAW.toString(),
        link: this.genesis.publicKey,
        signature: genesisOpenSigned.signature.toUpperCase(),
        work: genesisOpenSigned.work,
        link_as_account: publicKeyToNanoAddress(hexToBytes(this.genesis.publicKey)),
      },
      subtype: "receive",
      isOpen: true,
      amount: TOTAL_SUPPLY_RAW.toString(),
      height: 1,
      localTimestamp: nowSec,
      confirmed: true,
    };

    this.blocks.set(genesisHash, genesisBlock);
    this.accounts.set(this.genesis.address, {
      account: this.genesis.address,
      publicKey: this.genesis.publicKey,
      frontier: genesisHash,
      openBlock: genesisHash,
      representative: this.genesis.address,
      representativeBlock: genesisHash,
      balance: TOTAL_SUPPLY_RAW.toString(),
      modifiedTimestamp: nowSec,
      blockCount: 1,
      confirmationHeight: 1,
      confirmationHeightFrontier: genesisHash,
    });

    // Fund each deterministic devnet account with real signed send + receive blocks.
    if (this.initialBalanceRaw > 0n) {
      for (const acc of this.knownAccounts) {
        const res = this.faucet(acc.address, this.initialBalanceRaw, true, true);
        if (!res.ok) {
          throw new Error(`Failed to bootstrap account ${acc.address}: ${res.error}`);
        }
        // Like genesis, the starting funds are settled whatever the confirmation settings say.
        this.confirmBlock(res.receiveHash ?? res.sendHash);
      }
      this.clearPendingTimers();
    }
  }

  /**
   * Confirms the starting funds in a 0.1.0 file, which left them unconfirmed when
   * auto-confirmation was off or delayed. They are the first blocks after genesis: one send
   * without work to each known account in order, all of one amount, each opening its account.
   * If the chain does not look exactly like that, nothing is confirmed.
   */
  private confirmBootstrapBlocks(fundedAddresses: string[]): void {
    let hash = this.accounts.get(this.genesis.address)?.openBlock;
    let amount: string | undefined;
    const receives: string[] = [];
    for (const address of fundedAddresses) {
      const next = hash ? this.blocks.get(hash)?.successor : undefined;
      const send = next ? this.blocks.get(next) : undefined;
      const account = this.accounts.get(address);
      const open = account ? this.blocks.get(account.openBlock) : undefined;
      amount ??= send?.amount;
      if (
        !send ||
        send.subtype !== "send" ||
        send.block.link_as_account !== address ||
        send.block.work !== BOOTSTRAP_WORK ||
        send.amount !== amount ||
        !open ||
        open.block.link !== send.hash ||
        open.block.work !== BOOTSTRAP_WORK
      ) {
        return;
      }
      receives.push(open.hash);
      hash = send.hash;
    }
    for (const receive of receives) this.confirmBlock(receive);
  }

  public clearPendingTimers(): void {
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }

  public close(): void {
    this.clearPendingTimers();
  }

  private scheduleConfirmation(stored: StoredBlock): void {
    if (!this.chaos.autoConfirm) return;
    if (this.chaos.confirmDelayMs <= 0) {
      // Never mark the block alone: confirming a block confirms its ancestors.
      this.confirmBlock(stored.hash);
      return;
    }
    this.startConfirmationTimer(stored.hash);
  }

  private startConfirmationTimer(hash: string): void {
    const timer = setTimeout(() => {
      this.pendingTimers.delete(hash);
      this.confirmBlock(hash);
    }, this.chaos.confirmDelayMs);
    this.pendingTimers.set(hash, timer);
  }

  private markConfirmed(stored: StoredBlock): void {
    if (stored.confirmed) return;
    stored.confirmed = true;
    const acc = this.accounts.get(stored.block.account);
    if (acc && stored.height > acc.confirmationHeight) {
      acc.confirmationHeight = stored.height;
      acc.confirmationHeightFrontier = stored.hash;
    }
    if (stored.subtype === "send") {
      const recMap = this.receivables.get(stored.block.link_as_account);
      const entry = recMap?.get(stored.hash);
      if (entry) entry.confirmed = true;
    }
    this.onBlockConfirmed?.(stored);
  }

  public confirmBlock(hash: string): boolean {
    const start = this.blocks.get(hash.toUpperCase());
    if (!start) return false;
    if (start.confirmed) return true;
    for (const blk of this.collectUnconfirmed([start])) {
      this.markConfirmed(blk);
    }
    return true;
  }

  /**
   * Unconfirmed blocks among `starts` and their ancestors, ancestors first.
   * With `throughConfirmed`, also looks behind blocks that are already confirmed.
   */
  private collectUnconfirmed(
    starts: StoredBlock[],
    throughConfirmed = false
  ): StoredBlock[] {
    // Post-order DFS across both previous-chain and causal source send blocks.
    const order: StoredBlock[] = [];
    const visited = new Set<string>();
    const stack: Array<{ block: StoredBlock; expanded: boolean }> = starts.map(
      (block) => ({ block, expanded: false })
    );

    while (stack.length > 0) {
      const frame = stack.pop()!;
      const cur = frame.block;
      if (cur.confirmed && !throughConfirmed) continue;
      if (frame.expanded) {
        if (!cur.confirmed) order.push(cur);
        continue;
      }
      if (visited.has(cur.hash)) continue;
      visited.add(cur.hash);
      stack.push({ block: cur, expanded: true });

      if (cur.block.previous !== ZERO_HASH) {
        const prev = this.blocks.get(cur.block.previous);
        if (prev && !visited.has(prev.hash)) {
          stack.push({ block: prev, expanded: false });
        }
      }
      if (cur.subtype === "receive") {
        const src = this.blocks.get(cur.block.link);
        if (src && !visited.has(src.hash)) {
          stack.push({ block: src, expanded: false });
        }
      }
    }

    return order;
  }

  /** A real node tells an unknown source apart from one that is not receivable. */
  private missingSourceError(link: string): string {
    return this.blocks.has(link) ? "Unreceivable" : "Gap source block";
  }

  /**
   * Blocks made by the devnet_* helpers carry no real work when the threshold is
   * above what plain JS can reach: solving it would block the server for minutes.
   */
  private helperWorkIsImpractical(isReceive: boolean): boolean {
    return this.getThreshold(isReceive) > DIFFICULTY_THRESHOLDS.dev;
  }

  public processBlock(
    rawInput: unknown,
    options: ProcessBlockOptions = {}
  ): ProcessBlockResult {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      return { ok: false, error: "Block must be an object" };
    }
    const b = rawInput as Partial<NanoStateBlock>;
    if (b.type !== "state") {
      return { ok: false, error: "Only state blocks are supported" };
    }
    if (typeof b.account !== "string" || !isValidAddress(b.account)) {
      return { ok: false, error: "Invalid account address" };
    }
    if (typeof b.representative !== "string" || !isValidAddress(b.representative)) {
      return { ok: false, error: "Invalid representative address" };
    }
    if (typeof b.previous !== "string" || !HEX_64_RE.test(b.previous)) {
      return { ok: false, error: "Invalid previous hash" };
    }
    if (typeof b.balance !== "string" || !UINT_RE.test(b.balance)) {
      return { ok: false, error: "Invalid balance" };
    }
    const nextBalance = BigInt(b.balance);
    if (nextBalance < 0n || nextBalance > UINT128_MAX || b.balance !== nextBalance.toString()) {
      return { ok: false, error: "Invalid balance format" };
    }
    if (typeof b.link !== "string") {
      return { ok: false, error: "Invalid link" };
    }
    let normalizedLink: string;
    if (HEX_64_RE.test(b.link)) {
      normalizedLink = b.link.toUpperCase();
    } else if (isValidAddress(b.link)) {
      const pk = nanoAddressToPublicKey(b.link);
      if (!pk) return { ok: false, error: "Invalid link address" };
      normalizedLink = bytesToHex(pk, true);
    } else {
      return { ok: false, error: "Invalid link (expected 64-hex or Nano address)" };
    }
    if (typeof b.signature !== "string" || !HEX_128_RE.test(b.signature)) {
      return { ok: false, error: "Invalid signature format" };
    }
    if (typeof b.work !== "string" || !HEX_16_RE.test(b.work)) {
      return { ok: false, error: "Invalid work format" };
    }

    const account = normalizeAddress(b.account);
    const representative = normalizeAddress(b.representative);
    const previous = b.previous.toUpperCase();
    const signature = b.signature.toUpperCase();
    const work = b.work.toLowerCase();

    const hash = computeStateBlockHash({
      account,
      previous,
      representative,
      balance: nextBalance.toString(),
      link: normalizedLink,
    });
    if (!hash) {
      return { ok: false, error: "Failed to compute state block hash" };
    }

    if (this.blocks.has(hash)) {
      return { ok: false, error: "Old block" };
    }

    const accountPubKeyBytes = nanoAddressToPublicKey(account)!;
    const accountPubKeyHex = bytesToHex(accountPubKeyBytes, true);
    const linkAsAccount = publicKeyToNanoAddress(hexToBytes(normalizedLink));

    const canonicalBlock = {
      type: "state" as const,
      account,
      previous,
      representative,
      balance: nextBalance.toString(),
      link: normalizedLink,
      signature,
      work,
      link_as_account: linkAsAccount,
    };

    // Real Ed25519-BLAKE2b signature verification.
    let sigValid = false;
    try {
      sigValid = tools.verifyBlock(accountPubKeyHex, canonicalBlock);
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      return { ok: false, error: "Bad signature" };
    }

    const existingAccount = this.accounts.get(account);
    let subtype: BlockSubtype;
    let isOpen = false;
    let amount = 0n;
    let sourceAccount: string | undefined;
    let height = 1;
    let openBlock = hash;
    let representativeBlock = hash;

    if (previous === ZERO_HASH) {
      if (existingAccount) {
        return { ok: false, error: "Fork" };
      }
      const recMap = this.receivables.get(account);
      const pending = recMap?.get(normalizedLink);
      if (!pending) {
        return { ok: false, error: this.missingSourceError(normalizedLink) };
      }
      if (BigInt(pending.amount) !== nextBalance) {
        return { ok: false, error: "Balance and amount delta do not match" };
      }
      subtype = "receive";
      isOpen = true;
      amount = nextBalance;
      sourceAccount = pending.source;
      height = 1;
    } else {
      if (!existingAccount) {
        return { ok: false, error: "Gap previous block" };
      }
      if (existingAccount.frontier !== previous) {
        const prevBlock = this.blocks.get(previous);
        if (prevBlock && prevBlock.block.account === account) {
          return { ok: false, error: "Fork" };
        }
        return { ok: false, error: "Gap previous block" };
      }
      const prevBalance = BigInt(existingAccount.balance);
      height = existingAccount.blockCount + 1;
      openBlock = existingAccount.openBlock;
      representativeBlock =
        representative !== existingAccount.representative
          ? hash
          : existingAccount.representativeBlock;

      if (nextBalance < prevBalance) {
        subtype = "send";
        amount = prevBalance - nextBalance;
      } else if (nextBalance > prevBalance) {
        const expectedReceive = nextBalance - prevBalance;
        const recMap = this.receivables.get(account);
        const pending = recMap?.get(normalizedLink);
        if (!pending) {
          return { ok: false, error: this.missingSourceError(normalizedLink) };
        }
        if (BigInt(pending.amount) !== expectedReceive) {
          return { ok: false, error: "Balance and amount delta do not match" };
        }
        subtype = "receive";
        amount = expectedReceive;
        sourceAccount = pending.source;
      } else {
        if (normalizedLink !== ZERO_HASH) {
          return { ok: false, error: "Invalid link for change block" };
        }
        subtype = "change";
        amount = 0n;
      }
    }

    if (
      options.expectedSubtype &&
      options.expectedSubtype !== subtype &&
      !(options.expectedSubtype === "open" && isOpen)
    ) {
      return { ok: false, error: "Invalid block subtype" };
    }

    if (!options.skipWorkValidation) {
      const workRoot = previous === ZERO_HASH ? accountPubKeyHex : previous;
      const threshold = this.getThreshold(subtype === "receive");
      const workRes = validateWork(workRoot, work, threshold);
      if (!workRes.valid) {
        return { ok: false, error: "Block work is less than threshold" };
      }
    }

    const nowSec = this.nowSeconds();
    const stored: StoredBlock = {
      hash,
      block: canonicalBlock,
      subtype,
      isOpen,
      amount: amount.toString(),
      height,
      localTimestamp: nowSec,
      confirmed: false,
      sourceAccount,
    };

    // Mutate state atomically.
    this.blocks.set(hash, stored);
    if (previous !== ZERO_HASH) {
      const prevStored = this.blocks.get(previous);
      if (prevStored) prevStored.successor = hash;
    }

    this.accounts.set(account, {
      account,
      publicKey: accountPubKeyHex,
      frontier: hash,
      openBlock,
      representative,
      representativeBlock,
      balance: nextBalance.toString(),
      modifiedTimestamp: nowSec,
      blockCount: height,
      confirmationHeight: existingAccount?.confirmationHeight ?? 0,
      confirmationHeightFrontier:
        existingAccount?.confirmationHeightFrontier ?? ZERO_HASH,
    });

    if (subtype === "send") {
      const recMap = this.getOrCreateReceivableMap(linkAsAccount);
      recMap.set(hash, {
        hash,
        source: account,
        amount: amount.toString(),
        confirmed: false,
        timestamp: nowSec,
      });
    } else if (subtype === "receive") {
      this.receivables.get(account)?.delete(normalizedLink);
    }

    this.scheduleConfirmation(stored);
    return { ok: true, hash, block: stored };
  }

  private signAndProcessSend(
    from: DevnetAccount,
    toAddress: string,
    amountRaw: bigint,
    autoReceive: boolean,
    skipWork: boolean
  ): {
    ok: true;
    sendHash: string;
    receiveHash?: string;
    sendBlock: StoredBlock;
  } | { ok: false; error: string } {
    const normTo = normalizeAddress(toAddress);
    if (!isValidAddress(normTo)) {
      return { ok: false, error: "Invalid destination address" };
    }
    if (amountRaw <= 0n) {
      return { ok: false, error: "Amount must be greater than zero" };
    }
    const fromState = this.accounts.get(from.address);
    if (!fromState) {
      return { ok: false, error: "Source account is unopened" };
    }
    if (BigInt(fromState.balance) < amountRaw) {
      return { ok: false, error: "Insufficient balance" };
    }

    const noWork = skipWork || this.helperWorkIsImpractical(false);
    const work = noWork
      ? "0000000000000000"
      : generateWork(fromState.frontier, this.getThreshold(false)).work;
    const signed = block.send(
      {
        walletBalanceRaw: fromState.balance,
        fromAddress: from.address,
        toAddress: normTo,
        representativeAddress: fromState.representative,
        frontier: fromState.frontier,
        amountRaw: amountRaw.toString(),
        work,
      },
      from.privateKey
    );

    const sendRes = this.processBlock(signed, {
      expectedSubtype: "send",
      skipWorkValidation: noWork,
    });
    if (!sendRes.ok) return sendRes;

    let receiveHash: string | undefined;
    if (autoReceive) {
      const destKnown = this.knownByAddress.get(normTo);
      if (destKnown) {
        const recRes = this.signAndProcessReceive(
          destKnown,
          sendRes.hash,
          amountRaw,
          skipWork
        );
        if (recRes.ok) receiveHash = recRes.hash;
      }
    }

    return {
      ok: true,
      sendHash: sendRes.hash,
      receiveHash,
      sendBlock: sendRes.block,
    };
  }

  private signAndProcessReceive(
    receiver: DevnetAccount,
    linkHash: string,
    amountRaw: bigint,
    skipWork: boolean
  ): ProcessBlockResult {
    const state = this.accounts.get(receiver.address);
    const frontier = state ? state.frontier : ZERO_HASH;
    const walletBalanceRaw = state ? state.balance : "0";
    const rep = state ? state.representative : receiver.address;
    const workRoot = frontier === ZERO_HASH ? receiver.publicKey : frontier;
    const noWork = skipWork || this.helperWorkIsImpractical(true);
    const work = noWork
      ? "0000000000000000"
      : generateWork(workRoot, this.getThreshold(true)).work;

    const signed = block.receive(
      {
        walletBalanceRaw,
        toAddress: receiver.address,
        representativeAddress: rep,
        frontier,
        transactionHash: linkHash.toUpperCase(),
        amountRaw: amountRaw.toString(),
        work,
      },
      receiver.privateKey
    );

    return this.processBlock(signed, {
      expectedSubtype: "receive",
      skipWorkValidation: noWork,
    });
  }

  public faucet(
    toAddress: string,
    amountRaw: bigint,
    autoReceive = false,
    skipWork = false
  ) {
    return this.signAndProcessSend(
      this.genesis,
      toAddress,
      amountRaw,
      autoReceive,
      skipWork
    );
  }

  public sendFromKnownAccount(
    fromAddress: string,
    toAddress: string,
    amountRaw: bigint,
    autoReceive = false
  ) {
    const from = this.knownByAddress.get(normalizeAddress(fromAddress));
    if (!from) {
      return { ok: false as const, error: "Source account is not a known devnet account" };
    }
    return this.signAndProcessSend(from, toAddress, amountRaw, autoReceive, false);
  }

  public receiveAll(accountAddress?: string): { received: string[]; errors: string[] } {
    const targets = accountAddress
      ? [this.knownByAddress.get(normalizeAddress(accountAddress))].filter(
          (a): a is DevnetAccount => Boolean(a)
        )
      : this.knownAccounts;

    const received: string[] = [];
    const errors: string[] = [];

    for (const acc of targets) {
      const pending = this.getReceivables(acc.address);
      for (const entry of pending) {
        const res = this.signAndProcessReceive(
          acc,
          entry.hash,
          BigInt(entry.amount),
          false
        );
        if (res.ok) {
          received.push(res.hash);
        } else {
          errors.push(res.error);
        }
      }
    }

    return { received, errors };
  }

  public snapshot(): string {
    const id = `snap_${randomUUID()}`;
    if (this.snapshots.size >= MAX_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest) this.snapshots.delete(oldest);
    }
    this.snapshots.set(id, {
      blocks: Array.from(this.blocks.entries()).map(([k, v]) => [
        k,
        { ...v, block: { ...v.block } },
      ]),
      accounts: Array.from(this.accounts.entries()).map(([k, v]) => [k, { ...v }]),
      receivables: Array.from(this.receivables.entries()).map(([k, m]) => [
        k,
        Array.from(m.entries()).map(([h, r]) => [h, { ...r }]),
      ]),
      timeOffsetSeconds: this.timeOffsetSeconds,
      chaos: { ...this.chaos },
      difficulty: this.difficulty,
      customThresholdHex: this.customThresholdHex,
      pendingConfirmations: Array.from(this.pendingTimers.keys()),
    });
    return id;
  }

  public revert(snapshotId: string): boolean {
    const snap = this.snapshots.get(snapshotId);
    if (!snap) return false;
    this.clearPendingTimers();
    this.blocks = new Map(
      snap.blocks.map(([k, v]) => [k, { ...v, block: { ...v.block } }])
    );
    this.accounts = new Map(snap.accounts.map(([k, v]) => [k, { ...v }]));
    this.receivables = new Map(
      snap.receivables.map(([k, entries]) => [
        k,
        new Map(entries.map(([h, r]) => [h, { ...r }])),
      ])
    );
    this.timeOffsetSeconds = snap.timeOffsetSeconds;
    this.chaos = { ...snap.chaos };
    this.difficulty = snap.difficulty;
    this.customThresholdHex = snap.customThresholdHex;
    this.resumeConfirmations(snap.pendingConfirmations);
    return true;
  }

  private resumeConfirmations(hashes: string[]): void {
    for (const hash of hashes) {
      const stored = this.blocks.get(hash);
      if (stored && !stored.confirmed) this.startConfirmationTimer(hash);
    }
  }

  public reset(): void {
    this.timeOffsetSeconds = 0;
    this.difficulty = this.defaultDifficulty;
    this.customThresholdHex = this.defaultCustomThresholdHex;
    this.chaos = {
      latencyMs: 0,
      failNextRpc: 0,
      failStatus: 429,
      failMessage: "Rate limit exceeded (simulated devnet chaos)",
      autoConfirm: this.defaultAutoConfirm,
      confirmDelayMs: this.defaultConfirmDelayMs,
    };
    this.snapshots.clear();
    this.bootstrapGenesisAndAccounts();
  }

  public exportState(): SerializedLedgerState {
    return {
      version: 1,
      mnemonic: this.mnemonic,
      seed: this.seed,
      genesis: { ...this.genesis },
      knownAccounts: this.knownAccounts.map((a) => ({ ...a })),
      difficulty: this.difficulty,
      customThresholdHex: this.customThresholdHex,
      timeOffsetSeconds: this.timeOffsetSeconds,
      chaos: { ...this.chaos },
      blocks: Array.from(this.blocks.entries()),
      accounts: Array.from(this.accounts.entries()),
      receivables: Array.from(this.receivables.entries()).map(([k, m]) => [
        k,
        Array.from(m.entries()),
      ]),
      accountHistories: [],
      pendingConfirmations: Array.from(this.pendingTimers.keys()),
    };
  }

  public importState(state: SerializedLedgerState): void {
    if (!state || state.version !== 1) {
      throw new Error("Unsupported serialized devnet state version");
    }
    if (
      !Array.isArray(state.blocks) ||
      !Array.isArray(state.accounts) ||
      !Array.isArray(state.receivables) ||
      typeof state.seed !== "string" ||
      !state.genesis ||
      typeof state.genesis.address !== "string"
    ) {
      throw new Error("Invalid serialized devnet state schema");
    }
    if (
      state.seed.toUpperCase() !== this.seed ||
      normalizeAddress(state.genesis.address) !== this.genesis.address
    ) {
      throw new Error(
        "State file seed/genesis does not match configured devnet mnemonic/seed"
      );
    }
    // Validate inner tuple shapes before mutating any live state.
    const nextBlocks = new Map<string, StoredBlock>();
    for (const entry of state.blocks) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") {
        throw new Error("Invalid serialized blocks entry");
      }
      nextBlocks.set(entry[0], entry[1]);
    }
    const nextAccounts = new Map<string, AccountState>();
    for (const entry of state.accounts) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") {
        throw new Error("Invalid serialized accounts entry");
      }
      nextAccounts.set(entry[0], entry[1]);
    }
    const nextReceivables = new Map<string, Map<string, ReceivableEntry>>();
    for (const entry of state.receivables) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !Array.isArray(entry[1])) {
        throw new Error("Invalid serialized receivables entry");
      }
      const inner = new Map<string, ReceivableEntry>();
      for (const rec of entry[1]) {
        if (!Array.isArray(rec) || rec.length !== 2 || typeof rec[0] !== "string" || !rec[1] || typeof rec[1] !== "object") {
          throw new Error("Invalid serialized receivable tuple");
        }
        inner.set(rec[0], rec[1]);
      }
      nextReceivables.set(entry[0], inner);
    }

    this.clearPendingTimers();
    if (
      state.difficulty === "dev" ||
      state.difficulty === "none" ||
      state.difficulty === "mainnet"
    ) {
      this.difficulty = state.difficulty;
    }
    this.customThresholdHex =
      state.customThresholdHex && HEX_16_RE.test(state.customThresholdHex)
        ? state.customThresholdHex.toLowerCase()
        : undefined;
    this.timeOffsetSeconds = Number.isFinite(state.timeOffsetSeconds)
      ? Math.floor(state.timeOffsetSeconds)
      : 0;
    if (state.chaos && typeof state.chaos === "object") {
      this.chaos = {
        latencyMs: Number.isFinite(state.chaos.latencyMs) ? Math.max(0, state.chaos.latencyMs) : 0,
        failNextRpc: Number.isFinite(state.chaos.failNextRpc) ? Math.max(0, state.chaos.failNextRpc) : 0,
        failStatus: Number.isFinite(state.chaos.failStatus) ? state.chaos.failStatus : 429,
        failMessage: typeof state.chaos.failMessage === "string" ? state.chaos.failMessage : "Chaos error",
        autoConfirm: typeof state.chaos.autoConfirm === "boolean" ? state.chaos.autoConfirm : this.defaultAutoConfirm,
        confirmDelayMs: Number.isFinite(state.chaos.confirmDelayMs) ? Math.max(0, state.chaos.confirmDelayMs) : 0,
      };
    }
    this.blocks = nextBlocks;
    this.accounts = nextAccounts;
    this.receivables = nextReceivables;

    // Files written by 0.1.0 can hold confirmed blocks with unconfirmed ancestors.
    const confirmed = Array.from(nextBlocks.values()).filter((b) => b.confirmed);
    for (const blk of this.collectUnconfirmed(confirmed, true)) {
      this.markConfirmed(blk);
    }
    if (!Array.isArray(state.pendingConfirmations) && Array.isArray(state.knownAccounts)) {
      this.confirmBootstrapBlocks(state.knownAccounts.map((a) => String(a?.address)));
    }
    // They also do not say which blocks were waiting; with a delay set, all were.
    const waiting = Array.isArray(state.pendingConfirmations)
      ? state.pendingConfirmations.filter((h) => typeof h === "string")
      : this.chaos.autoConfirm && this.chaos.confirmDelayMs > 0
        ? Array.from(nextBlocks.keys())
        : [];
    this.resumeConfirmations(waiting);
  }
}
