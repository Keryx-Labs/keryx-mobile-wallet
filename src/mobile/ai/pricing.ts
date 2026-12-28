// What a request costs and how much a model holds, before and from First Contact.

import { announcedTokens, isH19Active, requestPriceH19 } from "./lineup";
import type { AiModel } from "./models";
import { MIN_AI_REQUEST_PRIORITY_FEE } from "./payload";
import { decodeDecisionRequest } from "./decision";
import { decisionTokenEstimate, tokenEstimate } from "./tokenEstimate";

const NETWORK_ID = "mainnet";
const LEGACY_CONTEXT_TOKENS = 32_768;
const CONTEXT_MARGIN_TOKENS = 512;
const BYTES_PER_TOKEN = 3;

export interface RequestPrice {
  rewardSompi: bigint;
  feeSompi: bigint;
}

export const firstContactAt = (daa: bigint | number | null | undefined) => isH19Active(NETWORK_ID, daa);

const contextFor = (model: AiModel, h19: boolean) => (h19 && model.spec.context ? model.spec.context : LEGACY_CONTEXT_TOKENS);

/** Longest answer a model gives. */
export const answerCapFor = (h19: boolean) => (h19 ? 4_096 : 2_048);

/** Prompt bytes the context takes next to a full-length answer. */
export const promptBudgetFor = (model: AiModel, h19: boolean) =>
  (contextFor(model, h19) - answerCapFor(h19) - CONTEXT_MARGIN_TOKENS) * BYTES_PER_TOKEN;

/** `max_tokens` of a chat request whose prompt takes `promptBytes`. */
export const maxTokensFor = (model: AiModel, h19: boolean, promptBytes: number) =>
  Math.max(256, Math.min(answerCapFor(h19), contextFor(model, h19) - Math.ceil(promptBytes / BYTES_PER_TOKEN) - 128));

/** Largest decision sent in parts: two sealed bytes per token of the context. */
export const splitRoomFor = (model: AiModel) => (model.spec.context ? 2 * model.spec.context - 16 : 0);

/** Tokens a prompt announces to `model`. */
export function promptTokensFor(model: AiModel, prompt: string | Uint8Array, maxTokens: number): number {
  if (typeof prompt === "string") return announcedTokens(model.spec, tokenEstimate(prompt), maxTokens);
  const decision = decodeDecisionRequest(prompt);
  if (!decision) throw new Error("not a decision request");
  return announcedTokens(model.spec, decisionTokenEstimate(decision, model.tierIndex), maxTokens);
}

/** Price until First Contact: fixed per model. */
export const flatPrice = (model: AiModel): RequestPrice => ({ rewardSompi: model.flatRewardSompi, feeSompi: MIN_AI_REQUEST_PRIORITY_FEE });

/** Price from First Contact, at `rate`. */
export function priceAtRate(model: AiModel, promptBytes: number, promptTokens: number, maxTokens: number, rate: number): RequestPrice {
  const { reward, fee } = requestPriceH19(model.spec, promptBytes, promptTokens, maxTokens, rate);
  return { rewardSompi: BigInt(reward), feeSompi: BigInt(fee) };
}

export const totalOf = (p: RequestPrice) => p.rewardSompi + p.feeSompi;
