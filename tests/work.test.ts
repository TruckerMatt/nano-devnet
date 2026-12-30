import { describe, expect, it } from "vitest";
import {
  DIFFICULTY_THRESHOLDS,
  computeWorkDifficulty,
  formatThresholdHex,
  generateWork,
  validateWork,
} from "../src/work";

const SAMPLE_ROOT =
  "991CF190094C00F0B68E2E5F75F6BEE95A2E0BD93CEAA4A6734DB9F19B728948";

describe("PoW work generation & validation", () => {
  it("generates and validates work for none threshold instantly", () => {
    const gen = generateWork(SAMPLE_ROOT, DIFFICULTY_THRESHOLDS.none);
    expect(gen.work).toMatch(/^[0-9a-f]{16}$/);
    const check = validateWork(SAMPLE_ROOT, gen.work, DIFFICULTY_THRESHOLDS.none);
    expect(check.valid).toBe(true);
  });

  it("generates and validates real BLAKE2b-64 PoW for dev threshold", () => {
    const gen = generateWork(SAMPLE_ROOT, DIFFICULTY_THRESHOLDS.dev);
    const diff = computeWorkDifficulty(SAMPLE_ROOT, gen.work);
    expect(diff >= DIFFICULTY_THRESHOLDS.dev).toBe(true);
    expect(validateWork(SAMPLE_ROOT, gen.work, DIFFICULTY_THRESHOLDS.dev).valid).toBe(
      true
    );
    expect(gen.difficulty).toBe(formatThresholdHex(diff));
  });

  it("validates the official Nano genesis PoW vector and rejects invalid nonces", () => {
    const genesisRoot =
      "E89208DD038FBB269987689621D52292AE9C35941A7484756ECCED92A65093BA";
    const ok = validateWork(
      genesisRoot,
      "62f05417dd3fb691",
      DIFFICULTY_THRESHOLDS.mainnetReceive
    );
    expect(ok.valid).toBe(true);
    expect(ok.difficultyHex).toBe("fffffff4000d3dac");

    const bad = validateWork(SAMPLE_ROOT, "0000000000000000", DIFFICULTY_THRESHOLDS.mainnetReceive);
    expect(bad.valid).toBe(false);
    const invalidLen = validateWork(SAMPLE_ROOT, "1234", DIFFICULTY_THRESHOLDS.dev);
    expect(invalidLen.valid).toBe(false);
  });
});
