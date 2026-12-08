// Keryx AI model registry, built from the tier lineup the node enforces at the current DAA.

import { ALL_MODELS, lineupAt, type TierModel } from "./lineup";

const NETWORK_ID = "mainnet";

export interface AiModel {
  id: string; // 32-byte model_id, hex
  name: string;
  tierIndex: number;
  /** Fixed inference_reward of the tier. */
  flatRewardSompi: bigint;
  /** Answers decision requests only (max_tokens 0). */
  decision: boolean;
}

const toAiModel = (m: TierModel): AiModel => ({
  id: m.id,
  name: m.model,
  tierIndex: m.tier,
  flatRewardSompi: BigInt(Math.round(m.minKrx * 1e8)),
  decision: m.decision,
});

/** The lineup served at `daa` (the H18 lineup when the DAA is not known yet). */
export function modelsAt(daa: bigint | number | null | undefined): AiModel[] {
  const at = daa == null ? Number.MAX_SAFE_INTEGER : Number(daa);
  return lineupAt(NETWORK_ID, at).map(toAiModel);
}

export const AI_MODELS: AiModel[] = modelsAt(null);

/** Any model of any lineup, for naming older requests. */
export function modelById(id: string): AiModel | undefined {
  const m = ALL_MODELS.find((k) => k.id === id.toLowerCase());
  return m ? toAiModel(m) : undefined;
}
