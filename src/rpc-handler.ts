import { bytesToHex, nanoAddressToPublicKey } from "./blake2b";
import {
  isValidAddress,
  NanoLedger,
  normalizeAddress,
  rawToXno,
  xnoToRaw,
  ZERO_HASH,
} from "./ledger";
import type { DifficultyPreset, StoredBlock } from "./types";
import {
  DIFFICULTY_THRESHOLDS,
  formatThresholdHex,
  generateWork,
  validateWork,
} from "./work";

export interface RpcHandlerResult {
  status: number;
  body: Record<string, unknown>;
}

const HEX_16_RE = /^[0-9a-fA-F]{16}$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

function isTruthyFlag(val: unknown): boolean {
  return val === true || val === "true" || val === 1 || val === "1";
}

/** `include_only_confirmed`: true unless the caller turns it off, as in node V22+. */
function onlyConfirmedParam(req: Record<string, unknown>): boolean {
  return parseOptionalBoolean(req.include_only_confirmed) ?? true;
}

function formatBlockContents(stored: StoredBlock, jsonBlock: boolean) {
  const obj = {
    type: "state",
    account: stored.block.account,
    previous: stored.block.previous,
    representative: stored.block.representative,
    balance: stored.block.balance,
    link: stored.block.link,
    link_as_account: stored.block.link_as_account,
    signature: stored.block.signature,
    work: stored.block.work,
  };
  return jsonBlock ? obj : JSON.stringify(obj);
}

function formatBlockInfo(stored: StoredBlock, jsonBlock: boolean): Record<string, unknown> {
  return {
    block_account: stored.block.account,
    amount: stored.amount,
    balance: stored.block.balance,
    height: String(stored.height),
    local_timestamp: String(stored.localTimestamp),
    successor: stored.successor ?? ZERO_HASH,
    confirmed: stored.confirmed ? "true" : "false",
    contents: formatBlockContents(stored, jsonBlock),
    subtype: stored.subtype,
    ...(stored.sourceAccount ? { source_account: stored.sourceAccount } : {}),
  };
}

function parseOptionalBoolean(val: unknown): boolean | null {
  if (val === true || val === "true" || val === 1 || val === "1") return true;
  if (val === false || val === "false" || val === 0 || val === "0") return false;
  return null;
}

function parseDifficultyParam(
  ledger: NanoLedger,
  rawDiff: unknown
): { ok: true; threshold: bigint } | { ok: false; error: string } {
  if (rawDiff === undefined || rawDiff === "") {
    return { ok: true, threshold: ledger.getThreshold(false) };
  }
  if (typeof rawDiff === "string" && HEX_16_RE.test(rawDiff)) {
    return { ok: true, threshold: BigInt(`0x${rawDiff}`) };
  }
  return { ok: false, error: "Invalid difficulty (expected 16-char hex string)" };
}

function parseAmountParams(req: Record<string, unknown>, defaultXno: string): { ok: true; amountRaw: bigint } | { ok: false; error: string } {
  if (req.amountRaw !== undefined) {
    if (typeof req.amountRaw !== "string" || !/^\d{1,39}$/.test(req.amountRaw)) {
      return { ok: false, error: "Invalid amountRaw (expected positive integer string)" };
    }
    const raw = BigInt(req.amountRaw);
    if (raw <= 0n) return { ok: false, error: "amountRaw must be greater than zero" };
    return { ok: true, amountRaw: raw };
  }
  if (req.amountXno !== undefined) {
    if (typeof req.amountXno !== "string") {
      return { ok: false, error: "amountXno must be a decimal string" };
    }
    try {
      const raw = xnoToRaw(req.amountXno);
      if (raw <= 0n) return { ok: false, error: "amountXno must be greater than zero" };
      return { ok: true, amountRaw: raw };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid amountXno" };
    }
  }
  return { ok: true, amountRaw: xnoToRaw(defaultXno) };
}

export async function handleRpcRequest(
  ledger: NanoLedger,
  rawBody: unknown
): Promise<RpcHandlerResult> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { status: 400, body: { error: "Unable to parse JSON" } };
  }

  const req = rawBody as Record<string, unknown>;
  const action = typeof req.action === "string" ? req.action : "";
  if (!action) {
    return { status: 400, body: { error: "Action field is required" } };
  }

  const isAdmin = action.startsWith("devnet_");

  // Chaos injection (bypassed for devnet_* admin actions so chaos can always be turned off).
  if (!isAdmin) {
    if (ledger.chaos.latencyMs > 0) {
      await new Promise((r) =>
        setTimeout(r, Math.min(10_000, ledger.chaos.latencyMs))
      );
    }
    if (ledger.chaos.failNextRpc > 0) {
      ledger.chaos.failNextRpc--;
      return {
        status: ledger.chaos.failStatus,
        body: { error: ledger.chaos.failMessage },
      };
    }
  }

  try {
    switch (action) {
      case "version":
        return {
          status: 200,
          body: {
            rpc_version: "1",
            store_version: "24",
            protocol_version: "20",
            node_vendor: "NanoDevnet 0.1.0",
            store_vendor: "InMemory",
            network: "dev",
            network_identifier: "nano-devnet",
          },
        };

      case "telemetry": {
        const counts = ledger.getBlockCount();
        return {
          status: 200,
          body: {
            block_count: String(counts.count),
            cemented_count: String(counts.cemented),
            unchecked_count: "0",
            account_count: String(ledger.getAccountCount()),
            bandwidth_cap: "0",
            uptime: "1",
            peer_count: "0",
            protocol_version: "20",
            timestamp: String(ledger.nowMillis()),
          },
        };
      }

      case "block_count": {
        const counts = ledger.getBlockCount();
        return {
          status: 200,
          body: {
            count: String(counts.count),
            unchecked: String(counts.unchecked),
            cemented: String(counts.cemented),
          },
        };
      }

      case "active_difficulty": {
        const netCur = formatThresholdHex(ledger.getThreshold(false));
        const recCur = formatThresholdHex(ledger.getThreshold(true));
        const presetMinSend =
          ledger.difficulty === "none"
            ? DIFFICULTY_THRESHOLDS.none
            : ledger.difficulty === "mainnet"
              ? DIFFICULTY_THRESHOLDS.mainnetSend
              : DIFFICULTY_THRESHOLDS.dev;
        const presetMinRec =
          ledger.difficulty === "none"
            ? DIFFICULTY_THRESHOLDS.none
            : ledger.difficulty === "mainnet"
              ? DIFFICULTY_THRESHOLDS.mainnetReceive
              : DIFFICULTY_THRESHOLDS.dev;
        return {
          status: 200,
          body: {
            deprecated: "1",
            network_minimum: formatThresholdHex(presetMinSend),
            network_receive_minimum: formatThresholdHex(presetMinRec),
            network_current: netCur,
            network_receive_current: recCur,
            multiplier: "1.0",
          },
        };
      }

      case "confirmation_quorum":
        return {
          status: 200,
          body: {
            quorum_delta: "1000000000000000000000000000000",
            online_weight_quorum_percent: "67",
            online_weight_minimum: "0",
            online_stake_total: "133248297000000000000000000000000000000",
            peers_stake_total: "133248297000000000000000000000000000000",
            trended_stake_total: "133248297000000000000000000000000000000",
          },
        };

      case "confirmation_active":
        return { status: 200, body: { confirmations: [], unconfirmed: "0", confirmed: "0" } };

      case "account_info": {
        const rawAcc = typeof req.account === "string" ? req.account : "";
        if (!isValidAddress(rawAcc)) {
          return { status: 200, body: { error: "Bad account number" } };
        }
        const acc = ledger.getAccount(rawAcc);
        if (!acc) {
          return { status: 200, body: { error: "Account not found" } };
        }
        const out: Record<string, unknown> = {
          frontier: acc.frontier,
          open_block: acc.openBlock,
          representative_block: acc.representativeBlock,
          balance: acc.balance,
          modified_timestamp: String(acc.modifiedTimestamp),
          block_count: String(acc.blockCount),
          account_version: "2",
          confirmation_height: String(acc.confirmationHeight),
          confirmation_height_frontier: acc.confirmationHeightFrontier,
        };
        if (isTruthyFlag(req.representative)) {
          out.representative = acc.representative;
        }
        if (isTruthyFlag(req.pending) || isTruthyFlag(req.receivable)) {
          const bal = ledger.getAccountBalance(rawAcc);
          out.pending = bal.pending;
          out.receivable = bal.receivable;
        }
        if (isTruthyFlag(req.weight)) {
          out.weight = ledger.getAccountWeight(rawAcc);
        }
        return { status: 200, body: out };
      }

      case "account_balance": {
        const rawAcc = typeof req.account === "string" ? req.account : "";
        if (!isValidAddress(rawAcc)) {
          return { status: 200, body: { error: "Bad account number" } };
        }
        return {
          status: 200,
          body: ledger.getAccountBalance(rawAcc, onlyConfirmedParam(req)),
        };
      }

      case "accounts_balances": {
        const list = Array.isArray(req.accounts) ? req.accounts : [];
        const balances: Record<string, Record<string, string>> = {};
        for (const rawAcc of list) {
          if (typeof rawAcc !== "string" || !isValidAddress(rawAcc)) {
            return { status: 200, body: { error: "Bad account number" } };
          }
          balances[rawAcc] = ledger.getAccountBalance(rawAcc, onlyConfirmedParam(req));
        }
        return { status: 200, body: { balances } };
      }

      case "accounts_frontiers": {
        const list = Array.isArray(req.accounts) ? req.accounts : [];
        const frontiers: Record<string, string> = {};
        for (const rawAcc of list) {
          if (typeof rawAcc !== "string" || !isValidAddress(rawAcc)) {
            return { status: 200, body: { error: "Bad account number" } };
          }
          const acc = ledger.getAccount(rawAcc);
          if (acc) frontiers[rawAcc] = acc.frontier;
        }
        return { status: 200, body: { frontiers } };
      }

      case "account_history": {
        const rawAcc = typeof req.account === "string" ? req.account : "";
        if (!isValidAddress(rawAcc)) {
          return { status: 200, body: { error: "Bad account number" } };
        }
        const countRaw = Number(req.count ?? 10);
        // -1 lists the whole chain back to the open block.
        const count =
          countRaw === -1
            ? Number.POSITIVE_INFINITY
            : Number.isFinite(countRaw) && countRaw > 0
              ? Math.floor(countRaw)
              : 10;
        const head = typeof req.head === "string" && HEX_64_RE.test(req.head) ? req.head : undefined;
        const rawMode = isTruthyFlag(req.raw);
        const items = ledger.getAccountHistory(rawAcc, count, head);
        const last = items[items.length - 1];
        // Change blocks count towards `count` but only the raw view shows them.
        const shown = rawMode ? items : items.filter((b) => b.subtype !== "change");
        const history = shown.map((b) => {
          if (rawMode) {
            return {
              type: "state",
              subtype: b.subtype,
              account:
                b.subtype === "send"
                  ? b.block.link_as_account
                  : b.subtype === "receive"
                    ? b.sourceAccount ?? b.block.account
                    : b.block.account,
              amount: b.amount,
              balance: b.block.balance,
              previous: b.block.previous,
              representative: b.block.representative,
              link: b.block.link,
              signature: b.block.signature,
              work: b.block.work,
              local_timestamp: String(b.localTimestamp),
              height: String(b.height),
              hash: b.hash,
              confirmed: b.confirmed ? "true" : "false",
            };
          }
          return {
            type: b.subtype,
            account:
              b.subtype === "send"
                ? b.block.link_as_account
                : b.subtype === "receive"
                  ? b.sourceAccount ?? b.block.account
                  : b.block.account,
            amount: b.amount,
            local_timestamp: String(b.localTimestamp),
            height: String(b.height),
            hash: b.hash,
            confirmed: b.confirmed ? "true" : "false",
          };
        });
        return {
          status: 200,
          body: {
            account: normalizeAddress(rawAcc),
            history,
            // Present only when `count` stopped before the open block.
            ...(last && last.block.previous !== ZERO_HASH
              ? { previous: last.block.previous }
              : {}),
          },
        };
      }

      case "receivable":
      case "pending": {
        const rawAcc = typeof req.account === "string" ? req.account : "";
        if (!isValidAddress(rawAcc)) {
          return { status: 200, body: { error: "Bad account number" } };
        }
        const countRaw = Number(req.count ?? 50);
        const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.min(500, Math.floor(countRaw)) : 50;
        const source = isTruthyFlag(req.source);
        let thresholdRaw = 0n;
        if (req.threshold !== undefined && req.threshold !== "") {
          if (typeof req.threshold !== "string" || !/^\d{1,39}$/.test(req.threshold)) {
            return { status: 200, body: { error: "Bad threshold number" } };
          }
          thresholdRaw = BigInt(req.threshold);
        }
        const onlyConfirmed = onlyConfirmedParam(req);
        const entries = ledger
          .getReceivables(rawAcc)
          .filter((e) => BigInt(e.amount) >= thresholdRaw)
          .filter((e) => !onlyConfirmed || e.confirmed)
          .slice(0, count);

        if (source) {
          const blocks: Record<string, { amount: string; source: string }> = {};
          for (const e of entries) {
            blocks[e.hash] = { amount: e.amount, source: e.source };
          }
          return { status: 200, body: { blocks } };
        }
        if (thresholdRaw > 0n) {
          const blocks: Record<string, string> = {};
          for (const e of entries) {
            blocks[e.hash] = e.amount;
          }
          return { status: 200, body: { blocks } };
        }
        return { status: 200, body: { blocks: entries.map((e) => e.hash) } };
      }

      case "accounts_receivable":
      case "accounts_pending": {
        const list = Array.isArray(req.accounts) ? req.accounts : [];
        const source = isTruthyFlag(req.source);
        const countRaw = Number(req.count ?? 50);
        const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.min(500, Math.floor(countRaw)) : 50;
        let thresholdRaw = 0n;
        if (req.threshold !== undefined && req.threshold !== "") {
          if (typeof req.threshold !== "string" || !/^\d{1,39}$/.test(req.threshold)) {
            return { status: 200, body: { error: "Bad threshold number" } };
          }
          thresholdRaw = BigInt(req.threshold);
        }
        const onlyConfirmed = onlyConfirmedParam(req);
        const blocks: Record<string, unknown> = {};
        for (const rawAcc of list) {
          if (typeof rawAcc !== "string" || !isValidAddress(rawAcc)) {
            return { status: 200, body: { error: "Bad account number" } };
          }
          const entries = ledger
            .getReceivables(rawAcc)
            .filter((e) => BigInt(e.amount) >= thresholdRaw)
            .filter((e) => !onlyConfirmed || e.confirmed)
            .slice(0, count);
          if (source) {
            const inner: Record<string, { amount: string; source: string }> = {};
            for (const e of entries) {
              inner[e.hash] = { amount: e.amount, source: e.source };
            }
            blocks[rawAcc] = inner;
          } else if (thresholdRaw > 0n) {
            const inner: Record<string, string> = {};
            for (const e of entries) {
              inner[e.hash] = e.amount;
            }
            blocks[rawAcc] = inner;
          } else {
            blocks[rawAcc] = entries.map((e) => e.hash);
          }
        }
        return { status: 200, body: { blocks } };
      }

      case "block_info": {
        const hash = typeof req.hash === "string" ? req.hash.toUpperCase() : "";
        if (!HEX_64_RE.test(hash)) {
          return { status: 200, body: { error: "Bad hash number" } };
        }
        const stored = ledger.getBlock(hash);
        if (!stored) {
          return { status: 200, body: { error: "Block not found" } };
        }
        return {
          status: 200,
          body: formatBlockInfo(stored, isTruthyFlag(req.json_block)),
        };
      }

      case "blocks_info": {
        const hashes = Array.isArray(req.hashes) ? req.hashes : [];
        const jsonBlock = isTruthyFlag(req.json_block);
        const includePending = isTruthyFlag(req.pending);
        const includeSource = isTruthyFlag(req.source);
        const blocks: Record<string, Record<string, unknown>> = {};
        for (const h of hashes) {
          if (typeof h !== "string" || !HEX_64_RE.test(h)) {
            return { status: 200, body: { error: "Bad hash number" } };
          }
          const stored = ledger.getBlock(h);
          if (!stored) {
            return { status: 200, body: { error: "Block not found" } };
          }
          const info = formatBlockInfo(stored, jsonBlock);
          if (includePending) {
            const isPending =
              stored.subtype === "send" &&
              ledger
                .getReceivables(stored.block.link_as_account)
                .some((r) => r.hash === stored.hash);
            info.pending = isPending ? "1" : "0";
          }
          if (!includeSource) {
            delete info.source_account;
          }
          blocks[stored.hash] = info;
        }
        return { status: 200, body: { blocks } };
      }

      case "process": {
        // A real node reads `block` as a JSON string unless json_block is true.
        const jsonBlock = isTruthyFlag(req.json_block);
        let blockObj: unknown = req.block;
        if (jsonBlock !== (typeof blockObj === "object" && blockObj !== null)) {
          return {
            status: 200,
            body: {
              error: "Block is invalid",
              devnet_hint: jsonBlock
                ? "json_block is true, so block must be a JSON object"
                : "block must be a JSON string, or pass json_block: \"true\" to send an object",
            },
          };
        }
        if (typeof blockObj === "string") {
          try {
            blockObj = JSON.parse(blockObj);
          } catch {
            return { status: 200, body: { error: "Block is invalid" } };
          }
        }
        const expectedSubtype =
          typeof req.subtype === "string" && req.subtype.length > 0
            ? req.subtype
            : undefined;
        const res = ledger.processBlock(blockObj, { expectedSubtype });
        if (!res.ok) {
          return { status: 200, body: { error: res.error } };
        }
        return { status: 200, body: { hash: res.hash } };
      }

      case "work_generate": {
        const hash = typeof req.hash === "string" ? req.hash : "";
        if (!HEX_64_RE.test(hash)) {
          return { status: 200, body: { error: "Bad hash number" } };
        }
        const diffParsed = parseDifficultyParam(ledger, req.difficulty);
        if (!diffParsed.ok) {
          return { status: 200, body: { error: diffParsed.error } };
        }
        const threshold = diffParsed.threshold;
        if (threshold > DIFFICULTY_THRESHOLDS.dev) {
          return {
            status: 200,
            body: {
              error:
                "Requested difficulty exceeds synchronous JS devnet cap (use client-side GPU/WASM PoW or lower difficulty)",
            },
          };
        }
        const generated = generateWork(hash, threshold, 200_000);
        return {
          status: 200,
          body: {
            work: generated.work,
            difficulty: generated.difficulty,
            multiplier: String(generated.multiplier),
            hash: hash.toUpperCase(),
          },
        };
      }

      case "work_validate": {
        const hash = typeof req.hash === "string" ? req.hash : "";
        const work = typeof req.work === "string" ? req.work : "";
        if (!HEX_64_RE.test(hash) || !HEX_16_RE.test(work)) {
          return { status: 200, body: { error: "Bad work or hash" } };
        }
        const hasExplicitDiff = req.difficulty !== undefined && req.difficulty !== "";
        if (hasExplicitDiff) {
          const diffParsed = parseDifficultyParam(ledger, req.difficulty);
          if (!diffParsed.ok) {
            return { status: 200, body: { error: diffParsed.error } };
          }
          const res = validateWork(hash, work, diffParsed.threshold);
          return {
            status: 200,
            body: {
              valid: res.valid ? "1" : "0",
              valid_all: res.valid ? "1" : "0",
              valid_receive: res.valid ? "1" : "0",
              difficulty: res.difficultyHex,
              multiplier: String(res.multiplier),
            },
          };
        }
        const sendRes = validateWork(hash, work, ledger.getThreshold(false));
        const recRes = validateWork(hash, work, ledger.getThreshold(true));
        return {
          status: 200,
          body: {
            valid: sendRes.valid ? "1" : "0",
            valid_all: sendRes.valid ? "1" : "0",
            valid_receive: recRes.valid ? "1" : "0",
            difficulty: sendRes.difficultyHex,
            multiplier: String(sendRes.multiplier),
          },
        };
      }

      case "account_key": {
        const rawAcc = typeof req.account === "string" ? req.account : "";
        const pub = nanoAddressToPublicKey(rawAcc);
        if (!pub) {
          return { status: 200, body: { error: "Bad account number" } };
        }
        return { status: 200, body: { key: bytesToHex(pub, true) } };
      }

      case "key_expand":
        return {
          status: 200,
          body: {
            error:
              "key_expand is not supported in nano-devnet (use devnet_accounts or account_key)",
          },
        };

      case "validate_account_number": {
        const rawAcc = typeof req.account === "string" ? req.account : "";
        return {
          status: 200,
          body: { valid: isValidAddress(rawAcc) ? "1" : "0" },
        };
      }

      // ---------------------------------------------------------------------
      // Devnet Admin / Testing Helpers
      // ---------------------------------------------------------------------

      case "devnet_info":
        return {
          status: 200,
          body: {
            service: "nano-devnet",
            warning: "LOCAL DEVNET ONLY — DO NOT SEND MAINNET XNO",
            genesis: ledger.genesis.address,
            mnemonic: ledger.mnemonic ?? null,
            blockCount: ledger.getBlockCount(),
            difficulty: ledger.difficulty,
            thresholdHex: ledger.getThresholdHex(false),
            virtualTimeSeconds: ledger.nowSeconds(),
            timeOffsetSeconds: ledger.timeOffsetSeconds,
            chaos: { ...ledger.chaos },
          },
        };

      case "devnet_accounts":
        return {
          status: 200,
          body: {
            genesis: {
              ...ledger.genesis,
              ...ledger.getAccountBalance(ledger.genesis.address),
            },
            accounts: ledger.knownAccounts.map((a) => {
              const bal = ledger.getAccountBalance(a.address);
              return {
                ...a,
                balance: bal.balance,
                balanceXno: rawToXno(bal.balance),
                receivable: bal.receivable,
                receivableXno: rawToXno(bal.receivable),
              };
            }),
          },
        };

      case "devnet_recent_blocks": {
        const limitRaw = Number(req.count ?? 40);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 40;
        const blocks = ledger.getRecentBlocks(limit).map((b) => ({
          hash: b.hash,
          subtype: b.subtype,
          isOpen: b.isOpen,
          account: b.block.account,
          linkAsAccount: b.block.link_as_account,
          amount: b.amount,
          amountXno: rawToXno(b.amount),
          confirmed: b.confirmed,
          localTimestamp: b.localTimestamp,
          block: b.block,
        }));
        return { status: 200, body: { blocks } };
      }

      case "devnet_faucet": {
        const to = typeof req.account === "string" ? req.account : "";
        const amtParsed = parseAmountParams(req, "10");
        if (!amtParsed.ok) return { status: 400, body: { error: amtParsed.error } };
        const autoRecParsed =
          req.autoReceive === undefined ? true : parseOptionalBoolean(req.autoReceive);
        if (autoRecParsed === null) {
          return { status: 400, body: { error: "autoReceive must be a boolean" } };
        }
        const res = ledger.faucet(to, amtParsed.amountRaw, autoRecParsed);
        if (!res.ok) return { status: 400, body: { error: res.error } };
        return {
          status: 200,
          body: {
            hash: res.sendHash,
            receiveHash: res.receiveHash ?? null,
            amountRaw: amtParsed.amountRaw.toString(),
            amountXno: rawToXno(amtParsed.amountRaw),
          },
        };
      }

      case "devnet_send": {
        const from = typeof req.from === "string" ? req.from : "";
        const to = typeof req.to === "string" ? req.to : "";
        const amtParsed = parseAmountParams(req, "1");
        if (!amtParsed.ok) return { status: 400, body: { error: amtParsed.error } };
        const autoRecParsed =
          req.autoReceive === undefined ? false : parseOptionalBoolean(req.autoReceive);
        if (autoRecParsed === null) {
          return { status: 400, body: { error: "autoReceive must be a boolean" } };
        }
        const res = ledger.sendFromKnownAccount(from, to, amtParsed.amountRaw, autoRecParsed);
        if (!res.ok) return { status: 400, body: { error: res.error } };
        return {
          status: 200,
          body: {
            hash: res.sendHash,
            receiveHash: res.receiveHash ?? null,
          },
        };
      }

      case "devnet_receive_all": {
        if (req.account !== undefined && req.account !== "") {
          if (typeof req.account !== "string" || !isValidAddress(req.account)) {
            return { status: 400, body: { error: "Invalid account address" } };
          }
          if (!ledger.getKnownAccount(req.account)) {
            return { status: 400, body: { error: "Account is not a known devnet account" } };
          }
          return { status: 200, body: ledger.receiveAll(req.account) };
        }
        return { status: 200, body: ledger.receiveAll() };
      }

      case "devnet_confirm_block": {
        const hash = typeof req.hash === "string" ? req.hash : "";
        if (!HEX_64_RE.test(hash)) {
          return { status: 400, body: { error: "Bad hash number" } };
        }
        const ok = ledger.confirmBlock(hash);
        if (!ok) return { status: 404, body: { error: "Block not found" } };
        return { status: 200, body: { confirmed: true, hash: hash.toUpperCase() } };
      }

      case "devnet_snapshot":
        return { status: 200, body: { id: ledger.snapshot() } };

      case "devnet_revert": {
        const id = typeof req.id === "string" ? req.id : "";
        const ok = ledger.revert(id);
        if (!ok) return { status: 404, body: { error: "Snapshot not found" } };
        return { status: 200, body: { reverted: true, id } };
      }

      case "devnet_advance_time": {
        if (typeof req.seconds !== "number" || !Number.isFinite(req.seconds)) {
          return { status: 400, body: { error: "seconds must be a finite number" } };
        }
        const now = ledger.advanceTime(req.seconds);
        return { status: 200, body: { virtualTimeSeconds: now, timeOffsetSeconds: ledger.timeOffsetSeconds } };
      }

      case "devnet_set_time": {
        if (typeof req.timestamp !== "number" || !Number.isFinite(req.timestamp) || req.timestamp < 0) {
          return { status: 400, body: { error: "timestamp must be a non-negative finite number" } };
        }
        const now = ledger.setTime(req.timestamp);
        return { status: 200, body: { virtualTimeSeconds: now, timeOffsetSeconds: ledger.timeOffsetSeconds } };
      }

      case "devnet_set_chaos": {
        if (req.latencyMs !== undefined) {
          if (typeof req.latencyMs !== "number" || !Number.isFinite(req.latencyMs) || req.latencyMs < 0) {
            return { status: 400, body: { error: "latencyMs must be a non-negative finite number" } };
          }
          ledger.chaos.latencyMs = Math.min(10_000, Math.floor(req.latencyMs));
        }
        if (req.failNextRpc !== undefined) {
          if (typeof req.failNextRpc !== "number" || !Number.isFinite(req.failNextRpc) || req.failNextRpc < 0) {
            return { status: 400, body: { error: "failNextRpc must be a non-negative finite number" } };
          }
          ledger.chaos.failNextRpc = Math.floor(req.failNextRpc);
        }
        if (req.failStatus !== undefined) {
          if (typeof req.failStatus !== "number" || !Number.isInteger(req.failStatus) || req.failStatus < 400 || req.failStatus > 599) {
            return { status: 400, body: { error: "failStatus must be an HTTP integer 400..599" } };
          }
          ledger.chaos.failStatus = req.failStatus;
        }
        if (req.failMessage !== undefined) {
          if (typeof req.failMessage !== "string" || req.failMessage.length === 0) {
            return { status: 400, body: { error: "failMessage must be a non-empty string" } };
          }
          ledger.chaos.failMessage = req.failMessage.slice(0, 200);
        }
        if (req.autoConfirm !== undefined) {
          if (typeof req.autoConfirm !== "boolean") {
            return { status: 400, body: { error: "autoConfirm must be a boolean" } };
          }
          ledger.chaos.autoConfirm = req.autoConfirm;
        }
        if (req.confirmDelayMs !== undefined) {
          if (typeof req.confirmDelayMs !== "number" || !Number.isFinite(req.confirmDelayMs) || req.confirmDelayMs < 0) {
            return { status: 400, body: { error: "confirmDelayMs must be a non-negative finite number" } };
          }
          ledger.chaos.confirmDelayMs = Math.min(60_000, Math.floor(req.confirmDelayMs));
        }
        if (req.difficulty !== undefined) {
          if (req.difficulty !== "dev" && req.difficulty !== "none" && req.difficulty !== "mainnet") {
            return { status: 400, body: { error: "difficulty must be dev, none, or mainnet" } };
          }
          ledger.difficulty = req.difficulty as DifficultyPreset;
          ledger.customThresholdHex = undefined;
        }
        return {
          status: 200,
          body: {
            chaos: { ...ledger.chaos },
            difficulty: ledger.difficulty,
            thresholdHex: ledger.getThresholdHex(false),
          },
        };
      }

      case "devnet_reset":
        ledger.reset();
        return { status: 200, body: { reset: true, blockCount: ledger.getBlockCount() } };

      default:
        return { status: 200, body: { error: `Unknown command: ${action}` } };
    }
  } catch (err) {
    return {
      status: 400,
      body: { error: err instanceof Error ? err.message : "RPC execution error" },
    };
  }
}
