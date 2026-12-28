// @vitest-environment node
//
// The model registry must mirror the node's tables: a wrong model_id or reward gets the request
// rejected by consensus.

import { describe, it, expect } from "vitest";
import { AI_MODELS, currentModel, modelById, modelsAt } from "../src/mobile/ai/models";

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

// keryx-node params.rs: INFERENCE_PRICES_H19 (1e-8 USD per 1 000 prompt tokens) and DECISION_MODELS_H19.
const H19 = [
  ["d32575e61af49d71fa6c310f6d6befe1fe4ba9e384bc03a16181940e5ceb5251", 500, true],
  ["d5a0880f9f329233f2e21dcf1dc9cc4381048003200961bb9c47cd67995f7181", 800, true],
  ["6cff8b8ada1290d69d8ca16402acde294ac456aa9cff9f92cf6102484c6aeaaa", 1_000, false],
  ["f55836732daa1f6ae8306806219c87ff05ee276315a06b25f3e89804425c612a", 1_300, true],
  ["0e30982fcbbdca3b388296e912fac562add3ea484aa2e5d29628f65fe014bdf2", 1_600, false],
  ["24b29f5768b34e653c2293c92f985334ba004ac50942451f1963c394896def2d", 1_700, false],
  ["750e12bed07fd6c4975f67067a8dfd3cc356b42a4ea70a7c3618f1baa9f82931", 1_900, false],
  ["3660760659df7f1726c047de0b305462dcd4b22911622c03beee10cd29469967", 2_200, false],
  ["e85304ced8a86a049989922ad49b0ad2ddd552291660af6735c02be373201d67", 2_500, false],
] as const;
const FIRST_CONTACT_DAA = 189_350_000;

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

  it("serves the nine First Contact models from its gate on", () => {
    expect(modelsAt(FIRST_CONTACT_DAA - 1).map((m) => m.id)).toEqual(H18.map((r) => r[0]));
    const models = modelsAt(FIRST_CONTACT_DAA);
    expect(models.map((m) => [m.id, m.spec.usdPerKtok, m.decision])).toEqual(H19.map((r) => [...r]));
    expect(models.map((m) => m.tierIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(models.map((m) => m.spec.reward)).toEqual([25, 40, 55, 60, 95, 200, 350, 400, 1_200]);
    expect(models.every((m) => m.spec.context === 65_536)).toBe(true);
  });

  it("follows a model into the lineup that requantized or renamed it", () => {
    const models = modelsAt(FIRST_CONTACT_DAA);
    expect(currentModel(models, H18[2][0])?.id).toBe(H19[2][0]);
    expect(currentModel(models, H18[3][0])?.id).toBe(H19[4][0]);
    expect(currentModel(models, H18[7][0])?.id).toBe(H19[8][0]);
    expect(currentModel(models, H18[4][0])).toBeUndefined();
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
