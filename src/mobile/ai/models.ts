// Keryx AI model registry, built from the tier lineup the node enforces at the current DAA.

import { ALL_MODELS, lineupAt, type TierModel } from "./lineup";

const NETWORK_ID = "mainnet";

export interface AiModel {
  id: string; // 32-byte model_id, hex
  name: string;
  tierIndex: number;
  /** Fixed inference_reward of the tier until First Contact. */
  flatRewardSompi: bigint;
  /** Answers decision requests only (max_tokens 0). */
  decision: boolean;
  spec: TierModel;
}

const toAiModel = (m: TierModel): AiModel => ({
  id: m.id,
  name: m.model,
  tierIndex: m.tier,
  flatRewardSompi: BigInt(Math.round(m.minKrx * 1e8)),
  decision: m.decision,
  spec: m,
});

/** The lineup served at `daa` (the H18 lineup when the DAA is not known yet). */
export function modelsAt(daa: bigint | number | null | undefined): AiModel[] {
  return lineupAt(NETWORK_ID, daa == null ? null : Number(daa)).map(toAiModel);
}

export const AI_MODELS: AiModel[] = modelsAt(null);

/** Any model of any lineup, for naming older requests. */
export function modelById(id: string): AiModel | undefined {
  const m = ALL_MODELS.find((k) => k.id === id.toLowerCase());
  return m ? toAiModel(m) : undefined;
}

/** `id` in `models`, or the entry that replaced it in a later lineup (same name, or name plus a suffix). */
export function currentModel(models: AiModel[], id: string): AiModel | undefined {
  const same = models.find((m) => m.id === id.toLowerCase());
  if (same) return same;
  const past = modelById(id);
  return past && models.find((m) => m.name === past.name || m.name.startsWith(`${past.name}-`));
}
