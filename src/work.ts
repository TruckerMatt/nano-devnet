import { randomBytes } from "node:crypto";
import { blake2b, bytesToHex, hexToBytes } from "./blake2b";
import type { DifficultyPreset } from "./types";

const HEX_16_RE = /^[0-9a-fA-F]{16}$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const MAX_UINT64 = 0xffffffffffffffffn;

export const DIFFICULTY_THRESHOLDS = {
  none: 0n,
  dev: 0xfff0000000000000n,
  mainnetSend: 0xfffffff800000000n,
  mainnetReceive: 0xfffffe0000000000n,
} as const;

export function thresholdForPreset(
  preset: DifficultyPreset,
  isReceive = false,
  customThresholdHex?: string
): bigint {
  if (customThresholdHex && HEX_16_RE.test(customThresholdHex)) {
    return BigInt(`0x${customThresholdHex}`);
  }
  if (preset === "none") return DIFFICULTY_THRESHOLDS.none;
  if (preset === "mainnet") {
    return isReceive
      ? DIFFICULTY_THRESHOLDS.mainnetReceive
      : DIFFICULTY_THRESHOLDS.mainnetSend;
  }
  return DIFFICULTY_THRESHOLDS.dev;
}

export function formatThresholdHex(threshold: bigint): string {
  return threshold.toString(16).padStart(16, "0").toLowerCase();
}

export function computeMultiplier(threshold: bigint, baseThreshold: bigint): number {
  if (threshold <= 0n || baseThreshold <= 0n) return 1;
  const num = Number(MAX_UINT64 - baseThreshold);
  const den = Number(MAX_UINT64 - threshold);
  if (den <= 0) return 0;
  return Math.round((num / den) * 1000) / 1000;
}

function bytesToLeUint64(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 7; i >= 0; i--) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

/**
 * Computes Nano's BLAKE2b-64 PoW difficulty value:
 *   difficulty = uint64_le(blake2b_8(reverse(work_8B) || root_32B))
 */
export function computeWorkDifficulty(rootHex: string, workHex: string): bigint {
  if (!HEX_64_RE.test(rootHex)) {
    throw new Error("Invalid root hash (expected 64 hex chars)");
  }
  if (!HEX_16_RE.test(workHex)) {
    throw new Error("Invalid work nonce (expected 16 hex chars)");
  }
  const input = new Uint8Array(40);
  const workBytes = hexToBytes(workHex);
  for (let i = 0; i < 8; i++) {
    input[i] = workBytes[7 - i];
  }
  input.set(hexToBytes(rootHex), 8);
  const digest = blake2b(input, 8);
  return bytesToLeUint64(digest);
}

export function validateWork(
  rootHex: string,
  workHex: string,
  threshold: bigint
): { valid: boolean; difficultyHex: string; multiplier: number } {
  if (!HEX_64_RE.test(rootHex) || !HEX_16_RE.test(workHex)) {
    return { valid: false, difficultyHex: "0000000000000000", multiplier: 0 };
  }
  if (threshold <= 0n) {
    const diff = computeWorkDifficulty(rootHex, workHex);
    return {
      valid: true,
      difficultyHex: formatThresholdHex(diff),
      multiplier: 1,
    };
  }
  const diff = computeWorkDifficulty(rootHex, workHex);
  return {
    valid: diff >= threshold,
    difficultyHex: formatThresholdHex(diff),
    multiplier: computeMultiplier(diff, threshold),
  };
}

/**
 * Fast pure-JS BLAKE2b-64 PoW generator for local devnet use.
 * For `dev` threshold (0xfff0000000000000), averages ~4,096 hashes (~20-50ms).
 */
export function generateWork(
  rootHex: string,
  threshold: bigint,
  maxIterations = 5_000_000
): { work: string; difficulty: string; multiplier: number } {
  if (!HEX_64_RE.test(rootHex)) {
    throw new Error("Invalid root hash (expected 64 hex chars)");
  }

  const input = new Uint8Array(40);
  const start = randomBytes(8);
  input.set(start, 0);
  input.set(hexToBytes(rootHex), 8);

  if (threshold <= 0n) {
    const workBytes = new Uint8Array(8);
    for (let i = 0; i < 8; i++) workBytes[i] = input[7 - i];
    const diff = bytesToLeUint64(blake2b(input, 8));
    return {
      work: bytesToHex(workBytes, false),
      difficulty: formatThresholdHex(diff),
      multiplier: 1,
    };
  }

  for (let iter = 0; iter < maxIterations; iter++) {
    const digest = blake2b(input, 8);
    // Fast-path check on MSB bytes before assembling BigInt.
    const diff = bytesToLeUint64(digest);
    if (diff >= threshold) {
      const workBytes = new Uint8Array(8);
      for (let i = 0; i < 8; i++) workBytes[i] = input[7 - i];
      return {
        work: bytesToHex(workBytes, false),
        difficulty: formatThresholdHex(diff),
        multiplier: computeMultiplier(diff, threshold),
      };
    }
    // Increment 8-byte little-endian nonce in place.
    for (let i = 0; i < 8; i++) {
      input[i] = (input[i] + 1) & 0xff;
      if (input[i] !== 0) break;
    }
  }

  throw new Error(
    `Failed to find work meeting threshold 0x${formatThresholdHex(threshold)} within ${maxIterations} iterations`
  );
}
