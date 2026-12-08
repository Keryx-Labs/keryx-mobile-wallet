// @vitest-environment node
//
// The model registry must mirror the node's tables: a wrong model_id or reward gets the request
// rejected by consensus.

import { describe, it, expect } from "vitest";
import { AI_MODELS, modelById, modelsAt } from "../src/mobile/ai/models";

// keryx-node params.rs: H18 model ids and INFERENCE_REWARD_MINIMUMS_H18.
const H18 = [
  ["d32575e61af49d71fa6c310f6d6befe1fe4ba9e384bc03a16181940e5ceb5251", 50_000_000n, true],
  ["d5a0880f9f329233f2e21dcf1dc9cc4381048003200961bb9c47cd67995f7181", 100_000_000n, true],
  ["01e32fef397f94ef3e0472720fad5a56dc3959529d104a354aaeb39b84e0b5f0", 150_000_000n, false],
  ["2a75de62c385b4e13408077f387d1c096188f64829e3cec431a928be5445ad8a", 200_000_000n, false],
  ["7b14b0b4aac301692a393d5c0746a8b73cc550d1fb5fde4aa99fe945bb267c15", 250_000_000n, false],
  ["750e12bed07fd6c4975f67067a8dfd3cc356b42a4ea70a7c3618f1baa9f82931", 275_000_000n, false],
  ["3660760659df7f1726c047de0b305462dcd4b22911622c03beee10cd29469967", 300_000_000n, false],
  ["5b58145dacfc8565254f256ba00e9ee991d99958aeb133876768b13776ccbd75", 400_000_000n, false],
] as const;

const H18_DAA = 171_205_000;

describe("AI model registry", () => {
  it("serves the node's H18 lineup from the gate on", () => {
    const models = modelsAt(H18_DAA);
    expect(models.map((m) => [m.id, m.flatRewardSompi, m.decision])).toEqual(H18.map((r) => [...r]));
    expect(models.map((m) => m.tierIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(modelsAt(BigInt(H18_DAA + 1))).toEqual(models);
  });

  it("serves the previous lineup before the gate", () => {
    const models = modelsAt(H18_DAA - 1);
    expect(models).toHaveLength(5);
    expect(models[0].id).toBe("bd34568cd89f5f19c6c3a6e1a61b929bc868709409eaad8e672d85f3c1eb5710");
    expect(models.every((m) => !m.decision)).toBe(true);
  });

  it("defaults to the H18 lineup while the DAA is unknown", () => {
    expect(AI_MODELS).toEqual(modelsAt(H18_DAA));
    expect(modelsAt(null)).toEqual(AI_MODELS);
  });

  it("modelById names models of every era, case-insensitively", () => {
    expect(modelById(H18[0][0].toUpperCase())?.name).toBe("Kev-4B");
    expect(modelById("bd34568cd89f5f19c6c3a6e1a61b929bc868709409eaad8e672d85f3c1eb5710")?.name).toBe("Qwen3.5-9B");
    expect(modelById("00".repeat(32))).toBeUndefined();
  });
});
