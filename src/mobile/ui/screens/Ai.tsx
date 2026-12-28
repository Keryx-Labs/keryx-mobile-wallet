import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../WalletProvider";
import { Markdown } from "../Markdown";
import { Button, Card, Toast, copy } from "../kit";
import { AI_MODELS, currentModel, modelById, modelsAt, type AiModel } from "../../ai/models";
import { EscrowBanner } from "./EscrowBanner";
import {
  answerCapFor,
  firstContactAt,
  flatPrice,
  maxTokensFor,
  priceAtRate,
  promptBudgetFor,
  promptTokensFor,
  totalOf,
  type RequestPrice,
} from "../../ai/pricing";
import { announcedTokens } from "../../ai/lineup";
import { formatKrx, krxNumber } from "../format";
import { ensureNotifPermission, notifyAiAnswer } from "../../notifications";
import { loadAiHistory, clearAiHistory, updateAiHistory, type AiHistoryEntry } from "../../ai/history";
import { majorityAnswer } from "../../ai/answers";
import type { AiProviders } from "../../chain";
import { buildChatPrompt, looksTruncated, quoteChatPrompt, normalizeTicker, type Exchange } from "../../ai/prompt";
import { gatewayFactsApi, toFactsProviders } from "../../ai/factsApi";
import { admitsNoKnowledge, loadWebMode, saveWebMode, type WebMode } from "../../ai/webSearch";
import { encodeDecisionRequest, MAX_DECISION_OPTIONS, parseOptions, type DecisionKind } from "../../ai/decision";
import { BLOCKED_MINOR_MESSAGE, isBlockedMinorSexual } from "../../ai/contentGuard";

type Stage = "compose" | "submitted" | "answered";

// The open conversation, kept across tab switches (the screen unmounts) for this app session.
let openTx: string | null = null;

const POLL_MS = 4_000;
const PROVIDERS_REFRESH_MS = 60_000;
// After the first answer opens, how long the other miners get before the majority is picked.
const MAJORITY_WAIT_MS = 5_000;
const PENDING_TIMEOUT_MS = 15 * 60 * 1000;
// Legacy public requests: answers are looked up in the gateway feed, then on IPFS.
const LEGACY_POLL_MS = 12_000;
const LEGACY_MAX_POLLS = 30;

const byteLength = (s: string) => new TextEncoder().encode(s).length;
const questionMaxFor = (model: AiModel, h19: boolean) => promptBudgetFor(model, h19) - 1_024;
/** A price, never shown below what is paid. */
const formatPrice = (sompi: bigint) => formatKrx(((sompi + 9_999n) / 10_000n) * 10_000n);

/** Earlier exchanges a message carries. */
const historyOf = (thread: AiHistoryEntry[]): Exchange[] =>
  thread.filter((e) => e.answer && !isLocked(e) && !e.decision).map((e) => ({ question: e.prompt, answer: e.answer as string }));

function timeAgo(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function minersFor(providers: AiProviders | null, modelId: string): number | null {
  if (!providers) return null;
  const id = modelId.toLowerCase();
  return new Set(providers.cohort.filter((p) => p.modelId === id).map((p) => p.escrowPubkey)).size;
}

const isLocked = (h: AiHistoryEntry) => !!h.seedHex && !h.secretHex;
const threadOf = (h: AiHistoryEntry) => h.conversationId ?? h.txId;

/** Messages of one conversation, oldest first. */
function threadMessages(all: AiHistoryEntry[], conversationId: string): AiHistoryEntry[] {
  return all.filter((e) => threadOf(e) === conversationId).sort((a, b) => a.ts - b.ts);
}

/** One row per conversation for the history list: its latest message. */
function latestPerThread(all: AiHistoryEntry[]): AiHistoryEntry[] {
  const seen = new Set<string>();
  return [...all]
    .sort((a, b) => b.ts - a.ts)
    .filter((e) => (seen.has(threadOf(e)) ? false : (seen.add(threadOf(e)), true)));
}

export function Ai() {
  const app = useApp();
  const [modelId, setModelId] = useState(AI_MODELS[1].id);
  const modelChosen = useRef(false);
  const [prompt, setPrompt] = useState("");
  const [followUp, setFollowUp] = useState("");
  const [webMode, setWebModeState] = useState<WebMode>(() => loadWebMode());
  const setWebMode = (m: WebMode) => {
    setWebModeState(m);
    saveWebMode(m);
  };
  const facts = useRef(gatewayFactsApi(app.runtime?.native ?? false));

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [stage, setStage] = useState<Stage>("compose");
  const [active, setActive] = useState<AiHistoryEntry | null>(null);
  const [status, setStatus] = useState<string>("");
  const [answer, setAnswer] = useState<string | null>(null);
  const firstAnswerAt = useRef<number | null>(null);
  const legacyAttempts = useRef(0);

  const [history, setHistory] = useState<AiHistoryEntry[]>([]);
  const reloadHistory = useCallback(() => setHistory(loadAiHistory(app.receiveAddress)), [app.receiveAddress]);
  useEffect(() => {
    reloadHistory();
  }, [reloadHistory]);
  const lockedCount = history.filter(isLocked).length;

  const [providers, setProviders] = useState<AiProviders | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      app
        .aiProviders()
        .then((p) => alive && setProviders(p))
        .catch(() => {
          /* keep the last read */
        });
    void load();
    const id = setInterval(load, PROVIDERS_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [app.aiProviders]);

  // The lineup and the price the node enforces at the current DAA.
  const daa = providers?.virtualDaaScore;
  const h19 = firstContactAt(daa);
  const [rate, setRate] = useState<number | null>(null);
  useEffect(() => {
    if (!h19) return;
    let alive = true;
    const load = () =>
      app
        .krxRate()
        .then((v) => alive && setRate(v))
        .catch(() => {});
    void load();
    const id = setInterval(load, PROVIDERS_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [h19, app.krxRate]);
  const models = useMemo(() => modelsAt(daa), [daa]);

  // Until the user picks one, follow the largest model that has miners.
  useEffect(() => {
    if (modelChosen.current || !providers) return;
    const served = [...models].reverse().find((m) => (minersFor(providers, m.id) ?? 0) > 0);
    if (served) setModelId(served.id);
  }, [providers, models]);

  const [decisionKind, setDecisionKind] = useState<DecisionKind>("yesno");
  const [decisionState, setDecisionState] = useState("");
  const [decisionOptions, setDecisionOptions] = useState("");

  const model = currentModel(models, modelId) ?? models[0];
  const miners = minersFor(providers, model.id);
  const promptBytes = byteLength(prompt);
  const questionMax = questionMaxFor(model, h19);
  const tooLong = promptBytes > questionMax;
  const options = parseOptions(decisionKind, decisionOptions);
  const optionsReady = !model.decision || decisionKind === "yesno" || options.length >= 2;

  /** Price of a chat message, with the facts and web blocks at their largest; null while it is unknown. */
  const chatPrice = (m: AiModel, draft: string, thread: AiHistoryEntry[] = [], opts: { continuing?: boolean; retryWeb?: boolean } = {}): RequestPrice | null => {
    if (!h19) return flatPrice(m);
    if (rate === null || m.spec.usdPerKtok === undefined) return null;
    const { bytes, tokens } = quoteChatPrompt({
      draft,
      history: historyOf(opts.retryWeb ? thread.slice(0, -1) : thread),
      budgetBytes: promptBudgetFor(m, true),
      webMode,
      ...opts,
    });
    return priceAtRate(m, bytes, announcedTokens(m.spec, tokens, answerCapFor(true)), answerCapFor(true), rate);
  };
  const encodeDecision = (question: string) =>
    encodeDecisionRequest({
      kind: decisionKind,
      state: decisionState.trim(),
      instructions: question.trim(),
      // Options still to be typed count as one blank.
      options: options.length > 0 ? options.slice(0, MAX_DECISION_OPTIONS) : [{ key: "", description: "" }],
    });
  const decisionPrice = (m: AiModel, question: string): RequestPrice | null => {
    if (!h19) return flatPrice(m);
    if (rate === null || m.spec.usdPerKtok === undefined) return null;
    const encoded = encodeDecision(question);
    return priceAtRate(m, encoded.length, promptTokensFor(m, encoded, 0), 0, rate);
  };
  const price = useMemo(
    () => (model.decision ? decisionPrice(model, prompt) : chatPrice(model, prompt)),
    [model, prompt, webMode, h19, rate, decisionKind, decisionState, decisionOptions]
  );
  const total = price && totalOf(price);
  const totalUsd = total !== null ? app.usd(krxNumber(total)) : null;
  const upTo = h19 && !model.decision ? "up to " : "";
  const thread = active ? threadMessages(history, threadOf(active)) : [];
  const threadModel = active ? currentModel(models, active.modelId) : undefined;
  const threadPrice = (draft: string, opts: { continuing?: boolean; retryWeb?: boolean } = {}) => {
    const p = threadModel && !threadModel.decision ? chatPrice(threadModel, draft, thread, opts) : null;
    return p ? `${h19 ? "up to " : ""}${formatPrice(totalOf(p))} KRX` : "…";
  };
  const followUpPrice = useMemo(() => threadPrice(followUp), [active, history, followUp, webMode, h19, rate, models]);

  const [showWarn, setShowWarn] = useState<boolean>(() => {
    try {
      return localStorage.getItem("keryx.ai.warn.hidden.v2") !== "1";
    } catch {
      return true;
    }
  });
  const hideWarn = () => {
    setShowWarn(false);
    try {
      localStorage.setItem("keryx.ai.warn.hidden.v2", "1");
    } catch {
      /* ignore */
    }
  };
  const flash = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(null), 1400);
  };

  const onPickModel = (id: string) => {
    modelChosen.current = true;
    setModelId(id);
  };

  /** Sends `draft` as a new conversation, a follow-up in `thread`, or the Continue of its last answer. */
  const sendMessage = async (opts: {
    draft: string;
    thread?: AiHistoryEntry[];
    continuing?: boolean;
    retryWeb?: boolean;
    onSent?: () => void;
  }) => {
    setErr(null);
    // Asking again with the web replaces the last exchange: it stays out of the context.
    const thread = opts.retryWeb ? (opts.thread ?? []).slice(0, -1) : opts.thread ?? [];
    const last = opts.retryWeb ? opts.thread?.[opts.thread.length - 1] : thread[thread.length - 1];
    const msgModel = last ? currentModel(models, last.modelId) ?? modelById(last.modelId) ?? model : model;
    const text = opts.draft.trim();
    if (!opts.continuing && !text) return setErr("Enter a prompt.");
    const decision = msgModel.decision && !opts.continuing ? { kind: decisionKind, options } : undefined;
    if (decision && options.length > MAX_DECISION_OPTIONS) return setErr(`A decision takes at most ${MAX_DECISION_OPTIONS} options.`);
    const guarded = decision ? [text, decisionState, ...decision.options.flatMap((o) => [o.key, o.description])].join("\n") : text;
    if (isBlockedMinorSexual(guarded, thread.slice(-3).map((e) => e.prompt))) return setErr(BLOCKED_MINOR_MESSAGE);
    const max = questionMaxFor(msgModel, h19);
    if (byteLength(text) > max) return setErr(`This message is too long for ${msgModel.name}: ${byteLength(text)} bytes, about ${max} fit.`);
    if (minersFor(providers, msgModel.id) === 0) return setErr(`No miner is serving ${msgModel.name} right now. Nothing has been sent.`);
    const shown = decision ? decisionPrice(msgModel, text) : chatPrice(msgModel, text, opts.thread, { continuing: opts.continuing, retryWeb: opts.retryWeb });
    if (!shown) return setErr("The network has no KRX rate yet. Try again in a moment. Nothing has been sent.");
    const shownCostSompi = totalOf(shown);
    setBusy(true);
    try {
      // A decision carries its encoded request alone: no history, no facts, no web.
      const built = decision
        ? { question: text, prompt: "", sources: undefined, webError: undefined, shrink: undefined }
        : await (async () => {
            const previous = thread.filter((e) => !e.decision).slice(-1)[0];
            setStatus(webMode !== "off" || opts.retryWeb ? "Preparing the request…" : "");
            return buildChatPrompt({
              draft: text,
              history: historyOf(thread),
              continuing: opts.continuing,
              retryWeb: opts.retryWeb,
              budgetBytes: promptBudgetFor(msgModel, h19),
              webMode,
              lastQuestion: previous?.prompt,
              facts: facts.current,
              providers: toFactsProviders(providers),
            });
          })();
      if (built.webError) setErr(`Web search skipped: ${built.webError}`);
      const maxTokens = decision ? 0 : maxTokensFor(msgModel, h19, byteLength(built.prompt));
      const meta = { prompt: built.question, conversationId: last ? threadOf(last) : undefined, sources: built.sources, decision };
      const r = await app.submitAi(
        "",
        {
          modelId: msgModel.id,
          prompt: decision ? encodeDecision(text) : built.prompt,
          maxTokens,
          rewardSompi: msgModel.flatRewardSompi,
          shownCostSompi,
          confirmCost: (cost) =>
            window.confirm(`This request costs ${formatPrice(cost)} KRX, more than the ${formatPrice(shownCostSompi)} KRX shown. Send it?`),
          shrink: built.shrink,
        },
        meta
      );
      const entry: AiHistoryEntry = {
        ...meta,
        txId: r.txId,
        requestHash: r.requestHash,
        modelId: msgModel.id,
        ts: Date.now(),
        feeSompi: r.feeSompi.toString(),
        seedHex: r.seedHex,
        secretHex: r.secretHex,
        recipients: r.recipients,
        conversationId: meta.conversationId ?? r.txId,
        maxTokens,
        error: r.error,
      };
      setActive(entry);
      firstAnswerAt.current = null;
      setAnswer(null);
      setStatus(r.error ?? `Request sealed to ${r.recipients} miner${r.recipients === 1 ? "" : "s"} and sent. Waiting for an answer…`);
      setStage("submitted");
      opts.onSent?.();
      void ensureNotifPermission(app.runtime?.native ?? false);
      reloadHistory();
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("[AI_SUBMIT_ERROR]", e);
      setStatus("");
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => sendMessage({ draft: prompt, onSent: () => setPrompt("") });

  const finish = useCallback(
    (entry: AiHistoryEntry, text: string, patch: Partial<AiHistoryEntry>) => {
      setAnswer(text);
      setStage("answered");
      updateAiHistory(app.receiveAddress, entry.txId, { answer: text, ...patch });
      reloadHistory();
      void notifyAiAnswer(app.runtime?.native ?? false, { model: modelById(entry.modelId)?.name ?? "" });
    },
    [app.receiveAddress, app.runtime, reloadHistory]
  );

  // Sealed requests: open every answer, give the other miners a moment, keep the majority.
  const checkSealed = useCallback(
    async (entry: AiHistoryEntry) => {
      const state = await app.readAiAnswers(entry);
      if (state.locked) return;
      if (state.opened.length > 0) {
        const firstAt = firstAnswerAt.current ?? Date.now();
        firstAnswerAt.current = firstAt;
        const expected = state.recipients ?? entry.recipients ?? 1;
        if (state.opened.length < expected && Date.now() - firstAt < MAJORITY_WAIT_MS) {
          setStatus(`${state.opened.length} answer${state.opened.length === 1 ? "" : "s"} opened, waiting for the others…`);
          return;
        }
        const best = majorityAnswer(state.opened);
        setStatus(
          state.opened.length > 1 ? `${best.count} / ${state.opened.length} miners agree` : ""
        );
        finish(entry, best.text, { responder: best.responder, answersOpened: state.opened.length, answersAgreeing: best.count });
        return;
      }
      if (Date.now() - entry.ts > PENDING_TIMEOUT_MS) {
        setStatus(
          state.unreadable
            ? `No answer could be opened. A miner replied: ${state.unreadable}`
            : "No miner answered in time."
        );
      }
    },
    [app, finish]
  );

  const checkLegacy = useCallback(
    async (entry: AiHistoryEntry) => {
      const found = await app.findAiResponse(entry.txId);
      if (!found) return;
      if (found.resultText) return finish(entry, found.resultText, {});
      if (found.cid) {
        setStatus("Answer found on-chain. Fetching result…");
        finish(entry, await app.fetchAiResult(found.cid), {});
      }
    },
    [app, finish]
  );

  const checkOnce = useCallback(async () => {
    if (!active) return;
    try {
      if (active.secretHex) await checkSealed(active);
      else if (!active.seedHex) await checkLegacy(active);
    } catch {
      /* keep polling; transient gateway errors are expected */
    }
  }, [active, checkSealed, checkLegacy]);

  useEffect(() => {
    if (stage !== "submitted" || !active || isLocked(active) || active.error) return;
    let alive = true;
    const sealed = !!active.secretHex;
    const tick = async () => {
      if (!alive) return;
      legacyAttempts.current += 1;
      await checkOnce();
      if (alive && !sealed && legacyAttempts.current >= LEGACY_MAX_POLLS) {
        setStatus("No answer yet. Miners may be busy — check again later.");
      }
    };
    void tick();
    const id = setInterval(tick, sealed ? POLL_MS : LEGACY_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [stage, active, checkOnce]);

  const openHistory = (h: AiHistoryEntry) => {
    setErr(null);
    setModelId(h.modelId);
    setActive(h);
    firstAnswerAt.current = null;
    legacyAttempts.current = 0;
    if (h.answer != null) {
      setAnswer(h.answer);
      setStatus(h.answersOpened && h.answersOpened > 1 ? `${h.answersAgreeing} / ${h.answersOpened} miners agree` : "");
      setStage("answered");
      return;
    }
    setAnswer(null);
    setStatus(isLocked(h) ? "Restored from the chain. Unlock your requests to read it." : h.error ?? "Loading result…");
    setStage("submitted");
  };

  const reopen = useRef(openTx);
  useEffect(() => {
    openTx = stage !== "compose" && active ? active.txId : null;
  }, [stage, active]);

  useEffect(() => {
    if (!reopen.current || history.length === 0) return;
    const h = history.find((e) => e.txId === reopen.current);
    reopen.current = null;
    if (h) openHistory(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history]);

  const unlock = async () => {
    setErr(null);
    setBusy(true);
    try {
      const n = await app.unlockAiHistory("");
      reloadHistory();
      const fresh = active ? loadAiHistory(app.receiveAddress).find((e) => e.txId === active.txId) : undefined;
      if (fresh) setActive(fresh);
      flash(`${n} request${n === 1 ? "" : "s"} unlocked`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setStage("compose");
    setActive(null);
    setAnswer(null);
    setStatus("");
    setErr(null);
    firstAnswerAt.current = null;
    legacyAttempts.current = 0;
    reloadHistory();
  };

  const inputClass =
    "border border-keryx-border w-full rounded bg-keryx-green/[0.03] px-4 py-3 text-keryx-ink outline-none ring-keryx-green/60 focus:ring-2";

  const unlockCard = (
    <Card>
      <div className="mb-1 font-semibold text-keryx-ink">Locked requests</div>
      <div className="text-sm text-keryx-dim">
        {lockedCount} request{lockedCount === 1 ? " was" : "s were"} restored from the chain. Unlock to read the prompts and
        answers on this device.
      </div>
      <div className="mt-3">
        <Button onClick={unlock} disabled={busy}>
          {busy ? "Unlocking…" : "Unlock"}
        </Button>
      </div>
    </Card>
  );

  return (
    <div className="mx-auto flex max-w-lg flex-col gap-4 px-4 py-5 pb-28">
      <div className="glow text-lg font-semibold text-keryx-bright">AI Inference</div>

      {showWarn && (
        <div className="relative rounded bg-keryx-warn/10 px-4 py-3 pr-9 text-sm text-keryx-warn">
          Your request is sealed end to end: only the miners serving the model can read it, and the answer comes back
          sealed to you. Each request pays real KRX:{" "}
          {h19
            ? "its price follows the model and the length of the request, 90 % goes to the miner that answers and 10 % is burned."
            : `the fixed price of the model goes to the miner that answers, and a ${formatKrx(flatPrice(model).feeSompi)} KRX priority fee is burned.`}{" "}
          Neither is refundable.
          <button
            aria-label="Dismiss notice"
            onClick={hideWarn}
            className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full text-keryx-warn hover:bg-keryx-warn/20"
          >
            {"✕"}
          </button>
        </div>
      )}

      <EscrowBanner />

      {stage === "compose" && (
        <>
          <Card>
            <div className="mb-2 font-semibold text-keryx-ink">Model</div>
            <div className="flex flex-col gap-2">
              {models.map((m) => {
                const on = m.id === model.id;
                const n = minersFor(providers, m.id);
                return (
                  <button
                    key={m.id}
                    onClick={() => onPickModel(m.id)}
                    className={`flex items-center justify-between rounded px-4 py-3 text-left ${
                      on ? "bg-keryx-green/15 ring-1 ring-keryx-green/60" : "bg-keryx-green/[0.03]"
                    }`}
                  >
                    <div>
                      <div className="font-medium text-keryx-ink">
                        {m.name}
                        {m.decision && <span className="ml-1 text-xs font-normal text-keryx-dim">decisions</span>}
                      </div>
                      <div className={`text-xs ${n === 0 ? "text-keryx-error" : "text-keryx-dim"}`}>
                        {n === null ? "…" : n === 0 ? "no miner right now" : `${n} miner${n === 1 ? "" : "s"}`}
                      </div>
                    </div>
                    <div className="text-right text-xs text-keryx-dim">
                      {h19 ? (rate === null ? "…" : `from ${formatPrice(totalOf(priceAtRate(m, 0, 0, m.decision ? 0 : answerCapFor(true), rate)))} KRX`) : `${formatKrx(m.flatRewardSompi)} KRX`}
                    </div>
                  </button>
                );
              })}
            </div>
          </Card>

          <Card>
            {model.decision && (
              <div className="mb-3 flex flex-col gap-2">
                <span className="text-sm text-keryx-dim">Answer</span>
                <div className="flex gap-2">
                  {(
                    [
                      ["yesno", "Yes / no"],
                      ["choice", "Options"],
                      ["score", "Score"],
                    ] as [DecisionKind, string][]
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      onClick={() => setDecisionKind(k)}
                      className={`flex-1 rounded px-3 py-2 text-sm ${
                        decisionKind === k ? "bg-keryx-green/15 text-keryx-ink ring-1 ring-keryx-green/60" : "bg-keryx-green/[0.03] text-keryx-dim"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className="block">
              <span className="mb-1.5 block text-sm text-keryx-dim">{model.decision ? "Question" : "Prompt"}</span>
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={model.decision ? 3 : 5}
                placeholder={model.decision ? "What should be decided…" : "Ask the model anything…"}
                className={`${inputClass} resize-y`}
              />
            </label>
            {model.decision && (
              <>
                <textarea
                  value={decisionState}
                  onChange={(e) => setDecisionState(e.target.value)}
                  rows={3}
                  placeholder="Context the decision is based on (optional): data, situation, constraints…"
                  className={`${inputClass} mt-3 resize-y`}
                />
                {decisionKind !== "yesno" && (
                  <textarea
                    value={decisionOptions}
                    onChange={(e) => setDecisionOptions(e.target.value)}
                    rows={4}
                    placeholder={
                      decisionKind === "choice" ? 'One option per line, optionally "key: description" (at least 2)' : "One level per line, lowest first (at least 2)"
                    }
                    className={`${inputClass} mt-3 resize-y`}
                  />
                )}
              </>
            )}
            {tooLong && (
              <div className="mt-2 text-xs text-keryx-error">
                {promptBytes} bytes: too long for this model (about {questionMax} fit).
              </div>
            )}
          </Card>

          {!model.decision && (
          <Card>
            <div className="mb-2 text-sm text-keryx-dim">Web search</div>
            <div className="flex gap-2">
              {(["auto", "on", "off"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setWebMode(m)}
                  className={`flex-1 rounded px-3 py-2 text-sm ${
                    webMode === m ? "bg-keryx-green/15 text-keryx-ink ring-1 ring-keryx-green/60" : "bg-keryx-green/[0.03] text-keryx-dim"
                  }`}
                >
                  {m === "auto" ? "Auto" : m === "on" ? "Always" : "Off"}
                </button>
              ))}
            </div>
            <div className="mt-2 text-xs text-keryx-dim">
              Searches the web for every message except small talk, writing tasks, calculations and pasted text. The
              search query goes to the Keryx relay in clear; the request itself stays sealed.
            </div>
          </Card>
          )}

          <Card>
            <div className="flex items-center justify-between">
              <span className="text-keryx-dim">Total cost</span>
              <span className="font-semibold text-keryx-ink">
                {total === null ? "…" : `${upTo}${formatPrice(total)} KRX`}{totalUsd ? ` · ${totalUsd}` : ""}
              </span>
            </div>
            <div className="mt-1 text-xs text-keryx-dim">
              {price ? `${formatPrice(price.rewardSompi)} KRX to the miner + ${formatPrice(price.feeSompi)} KRX ${h19 ? "burned" : "priority fee"}` : "Waiting for the network's KRX rate."}
            </div>
            <div className="mt-3">
              <Button
                onClick={submit}
                disabled={busy || !prompt.trim() || tooLong || miners === 0 || !optionsReady || !price}
              >
                {busy ? "Sealing and sending…" : "Send request"}
              </Button>
            </div>
            {err && <div className="mt-3 rounded-sm bg-keryx-error/10 px-3 py-2 text-sm text-keryx-error">{err}</div>}
          </Card>

          {lockedCount > 0 && unlockCard}

          {history.length > 0 && (
            <Card>
              <div className="mb-2 flex items-center justify-between">
                <span className="font-semibold text-keryx-ink">Recent requests</span>
                <button
                  className="text-xs text-keryx-dim hover:text-keryx-text"
                  onClick={() => {
                    clearAiHistory();
                    reloadHistory();
                  }}
                >
                  Clear
                </button>
              </div>
              <div className="flex flex-col gap-2">
                {latestPerThread(history).map((h) => (
                  <button
                    key={h.txId}
                    onClick={() => openHistory(h)}
                    className="border border-keryx-border rounded bg-keryx-green/[0.03] px-4 py-3 text-left hover:border-keryx-borderHi"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate text-sm font-medium text-keryx-green">
                        {modelById(h.modelId)?.name ?? "AI request"}
                      </span>
                      <span className="shrink-0 text-xs text-keryx-dim">{timeAgo(h.ts)}</span>
                    </div>
                    <div className="mt-0.5 truncate text-sm text-keryx-dim">
                      {isLocked(h) ? "Locked request" : h.prompt}
                    </div>
                  </button>
                ))}
              </div>
            </Card>
          )}
        </>
      )}

      {stage !== "compose" && active && (
        <>
          {thread
            .filter((e) => e.txId !== active.txId && e.ts < active.ts)
            .map((e) => (
              <Card key={e.txId}>
                <div className="whitespace-pre-wrap break-words text-sm text-keryx-text">{isLocked(e) ? "Locked request" : e.prompt}</div>
                {e.answer && (
                  <div className="mt-2 border-t border-keryx-border pt-2">
                    <Markdown text={normalizeTicker(e.answer)} />
                  </div>
                )}
              </Card>
            ))}
          <Card>
            <div className="mb-1 font-semibold text-keryx-ink">{modelById(active.modelId)?.name ?? model.name}</div>
            {active.prompt && (
              <div className="mb-2 whitespace-pre-wrap break-words text-sm text-keryx-text">{active.prompt}</div>
            )}
            {status && <div className="text-sm text-keryx-dim">{status}</div>}
            {stage === "submitted" && !isLocked(active) && !active.error && (
              <div className="mt-3 flex items-center gap-2 text-sm text-keryx-green">
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-keryx-cta" />
                Listening for the answer…
              </div>
            )}
            <button
              className="mt-3 w-full text-left font-mono text-xs text-keryx-dim"
              onClick={() => {
                copy(active.txId);
                flash("Request tx id copied");
              }}
            >
              request tx: {active.txId.slice(0, 20)}… — tap to copy
            </button>
          </Card>

          {isLocked(active) && unlockCard}

          {answer != null && (
            <Card>
              <div className="mb-2 font-semibold text-keryx-ink">Answer</div>
              <Markdown text={normalizeTicker(answer)} />
              {active.sources && active.sources.length > 0 && (
                <div className="mt-3 flex flex-col gap-1 text-xs text-keryx-dim">
                  <span>Sources</span>
                  {active.sources.map((src, i) => (
                    <button key={src.url} className="truncate text-left text-keryx-green" onClick={() => app.openLink(src.url)}>
                      [{i + 1}] {src.title}
                    </button>
                  ))}
                </div>
              )}
              <div className="mt-3 flex gap-4">
                <button
                  className="text-sm text-keryx-green"
                  onClick={() => {
                    copy(normalizeTicker(answer));
                    flash("Answer copied");
                  }}
                >
                  Copy answer
                </button>
                {!active.decision && !active.sources?.length && admitsNoKnowledge(answer) && (
                  <button
                    className="text-sm text-keryx-green"
                    disabled={busy}
                    onClick={() =>
                      sendMessage({ draft: active.prompt, thread, retryWeb: true })
                    }
                  >
                    Search the web and ask again{h19 && ` · ${threadPrice(active.prompt, { retryWeb: true })}`}
                  </button>
                )}
                {!active.decision && looksTruncated(answer, active.maxTokens ?? 2_048) && (
                  <button
                    className="text-sm text-keryx-green"
                    disabled={busy}
                    onClick={() => sendMessage({ draft: "", thread, continuing: true })}
                  >
                    Continue{h19 && ` · ${threadPrice("", { continuing: true })}`}
                  </button>
                )}
              </div>
            </Card>
          )}

          {stage === "answered" && !active.decision && (
            <Card>
              <label className="block">
                <span className="mb-1.5 block text-sm text-keryx-dim">Follow up</span>
                <textarea
                  value={followUp}
                  onChange={(e) => setFollowUp(e.target.value)}
                  rows={3}
                  placeholder="Ask a follow-up question…"
                  className={`${inputClass} resize-y`}
                />
              </label>
              <div className="mt-1 text-xs text-keryx-dim">
                Earlier messages of this conversation are sent along, sealed. Cost: {followUpPrice}.
              </div>
              <div className="mt-3">
                <Button
                  onClick={() =>
                    sendMessage({ draft: followUp, thread, onSent: () => setFollowUp("") })
                  }
                  disabled={busy || !followUp.trim()}
                >
                  {busy ? "Sealing and sending…" : "Send"}
                </Button>
              </div>
            </Card>
          )}

          {err && (
            <div className="rounded-sm bg-keryx-error/10 px-3 py-2 text-sm text-keryx-error">{err}</div>
          )}

          <div className="flex flex-col gap-2">
            {stage === "submitted" && !isLocked(active) && !active.error && (
              <Button variant="ghost" onClick={() => checkOnce()}>
                Check now
              </Button>
            )}
            <Button variant="ghost" onClick={reset}>
              New request
            </Button>
          </div>
        </>
      )}

      <Toast msg={toast} />
    </div>
  );
}
