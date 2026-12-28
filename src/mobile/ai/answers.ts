// Opening the sealed answers of a private request (requester side), as the website chat does.

import type { SealedResponse } from "../chain";
import { hexToBytes, openResponseInflated } from "./privateInference";
import { decodeDecisionAnswer, formatDecision, type DecisionKind, type DecisionOption } from "./decision";

export interface OpenedAnswer {
  text: string;
  responder: string;
  /** Decision answers: index of the top option. */
  choice?: number;
}

export interface OpenedAnswers {
  opened: OpenedAnswer[];
  /** What a miner returned when it could not open the request (not an envelope), if any. */
  unreadable: string | null;
}

/** Opens every answer with the request secret; bodies that are not envelopes are reported as text. */
export async function openAnswers(
  secret: Uint8Array,
  requestTxId: string,
  responses: SealedResponse[],
  decision?: { kind: DecisionKind; options: DecisionOption[] }
): Promise<OpenedAnswers> {
  const opened: OpenedAnswer[] = [];
  let unreadable: string | null = null;
  for (const r of responses) {
    try {
      const body = await openResponseInflated(secret, requestTxId, r.responderPubkey, hexToBytes(r.bodyHex));
      const decoded = decodeDecisionAnswer(body);
      if (decision) {
        const text = decoded && formatDecision(decision.kind, decision.options, decoded);
        if (!decoded || !text) {
          unreadable = "a decision answer that does not match the request";
          continue;
        }
        opened.push({ text, responder: r.responderPubkey, choice: decoded.scores.indexOf(Math.max(...decoded.scores)) });
      } else if (decoded) {
        unreadable = "a decision whose options are not on this device";
      } else {
        opened.push({ text: new TextDecoder().decode(body), responder: r.responderPubkey });
      }
    } catch {
      try {
        unreadable = new TextDecoder().decode(hexToBytes(r.bodyHex)).slice(0, 300);
      } catch {
        unreadable = "?";
      }
    }
  }
  return { opened, unreadable };
}

/** Groups decisions by the chosen option, since scores differ slightly between GPUs, and chat answers by text. */
export function majorityAnswer(answers: OpenedAnswer[]): OpenedAnswer & { count: number } {
  if (answers.length === 0) throw new Error("no answers");
  const group = (a: OpenedAnswer) => (a.choice === undefined ? `text:${a.text.trim()}` : `choice:${a.choice}`);
  const counts = new Map<string, number>();
  for (const a of answers) counts.set(group(a), (counts.get(group(a)) ?? 0) + 1);
  let best = { ...answers[0], count: 0 };
  for (const a of answers) {
    const count = counts.get(group(a))!;
    if (count > best.count) best = { ...a, count };
  }
  return best;
}
