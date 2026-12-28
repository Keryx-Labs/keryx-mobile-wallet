// Mobile wallet-core (REST-backed). Uses the SDK only for crypto (mnemonic, encryption, key/address
// derivation, signing) and a `ChainProvider` for all networking. No secret is logged; the provider
// only ever receives public addresses and a signed tx.

import * as kaspa from "../../sdk/kaspa.js";
import type { AiProvider, AiProviders, ChainProvider, HistoryEntry, HolderRewardStatus, RichTx, ServiceStanding, Utxo } from "../chain";
import { signSpend, planSpend, signConsolidate, consolidateInfo, COINBASE_MATURITY } from "../chain";
import type { ConsolidateInfo } from "../chain";
export type { ConsolidateInfo } from "../chain";
import type { SecureStore } from "../secureStore";
import { deriveAddresses, deriveKeyMap, firstReceiveAddress } from "./derivation";
import {
  signAiRequest,
  selectRequestInputs,
  requestChangeFits,
  buildEscrowScriptHex,
  buildRequestPart,
  AI_ESCROW_CSV_BLOCKS,
  REWARD_ROUTING_ACTIVATION_DAA,
} from "../ai/tx";
import {
  bytesToHex,
  hexToBytes,
  openOwnPromptBytes,
  cohortSeed,
  compressBytes,
  compressPrompt,
  inflateAnswer,
  deriveRequestSecret,
  maxPrivatePromptLen,
  maxRequestPayloadLen,
  sealRecipients,
  sealRequest,
  sealRequestInParts,
  requestPartPayloadHex,
  type SealRequestArgs,
} from "../ai/privateInference";
import { keySchedule2ActivationDaa } from "../ai/gates";
import { isH19Active, minimumTxFeeSompi } from "../ai/lineup";
import { currentModel, modelById, modelsAt } from "../ai/models";
import { priceAtRate, promptTokensFor, splitRoomFor } from "../ai/pricing";
import { formatKrx } from "../ui/format";
import { MIN_AI_REQUEST_PRIORITY_FEE, aiRequestHashOfPayload } from "../ai/payload";
import { openAnswers, type OpenedAnswer } from "../ai/answers";
import { questionOfPrompt } from "../ai/prompt";
import { decodeDecisionRequest } from "../ai/decision";
import { signEscrowReclaim, type EscrowUtxo } from "../chain";
import {
  listEscrows,
  removeEscrows,
  reconcileEscrows,
  isMatured,
  outpointKey,
  type EscrowRecord,
} from "../ai/escrow";
import { mergeAiHistory, loadAiHistory, updateAiHistory, type AiHistoryEntry } from "../ai/history";
import { parseAiRequestPayload, aiRequestHash } from "../ai/payload";
import {
  loadConsolidateSession,
  saveConsolidateSession,
  clearConsolidateSession,
  hasActiveConsolidation,
  type ConsolidateSession,
} from "./consolidateSession";

// Same key the desktop wallet + seedVault use, so the encrypted blob is shared/mirrorable.
const SEED_KEY = "keryx.wallet.seed.v1";

export interface MobileWalletOptions {
  networkId?: string;
  /** How many receive/change indices to derive+scan. */
  scanWindow?: number;
}

export interface SendResult {
  txId: string;
  feeSompi: bigint;
}

export interface ConsolidateProgress {
  batch: number; // 1-based index of the batch that just confirmed
  remaining: number; // mature UTXOs still needing consolidation
  txid: string;
}

export interface ConsolidateResult {
  txids: string[]; // one per batch
  batches: number;
  remaining: number; // mature UTXOs left after the whole run (0/1 = fully consolidated)
  totalInputs: number; // total coins swept across all batches
  totalFeeSompi: bigint; // total network fee across all batches
}

// Backstop for the auto-loop (each batch nets ≥ −1 UTXO, so a real run terminates well before this).
const MAX_CONSOLIDATE_BATCHES = 200;

export interface AiRequestParams {
  modelId: string;
  /** Chat text, or an encoded decision request (H18 decision tiers). */
  prompt: string | Uint8Array;
  maxTokens: number;
  /** Fixed reward of the model; from First Contact the network's price replaces it. */
  rewardSompi: bigint;
  priorityFeeSompi?: bigint;
  /** Total shown to the user. */
  shownCostSompi?: bigint;
  /** Asked when the request costs more than `shownCostSompi`; false cancels it. */
  confirmCost?: (costSompi: bigint) => boolean;
  /** A shorter prompt when even the compressed one is too large (see `ChatPrompt.shrink`). */
  shrink?: (ratio: number) => string | null;
  /** The request is on the network; the parts of its prompt, if any, follow. */
  onBroadcast?: (r: AiRequestResult) => void;
}

const PART_ATTEMPTS = 3;
const PART_RETRY_MS = 1_000;

export interface AiRequestResult {
  txId: string;
  requestHash: string;
  feeSompi: bigint;
  escrowSompi: bigint; // reward paid into the vault (goes to the answering miner)
  /** Outpoint of the first input (`txid ‖ index LE`), hex: re-derives the request secret. */
  seedHex: string;
  /** Request secret, hex: opens the answers without the password. */
  secretHex: string;
  recipients: number;
  costSompi: bigint;
  /** Why the network will cancel the request: a part of its prompt was refused. */
  error?: string;
}

/** State of a private request's answers. */
export interface AiAnswerState {
  /** No secret stored yet: unlock the history with the password first. */
  locked: boolean;
  recipients: number | null;
  opened: OpenedAnswer[];
  unreadable: string | null;
}

export interface AiResponseFound {
  requestTxId: string;
  model: string;
  cid: string | null; // IPFS CID of the answer (may be null if only inline text is provided)
  resultText: string | null; // inline answer text if the gateway already has it
}

/** Concurrency-limited parallel map that preserves input order. */
async function pmap<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker)
  );
  return results;
}

export class MobileWallet {
  private networkId: string;
  private scanWindow: number;
  // Recovery phrase of the unlocked wallet, in memory only; cleared by lock() (manual or auto-lock).
  private sessionPhrase: string | null = null;
  private addresses: { receive: string[]; change: string[] } | null = null;

  constructor(
    private chain: ChainProvider,
    private store: SecureStore,
    opts: MobileWalletOptions = {}
  ) {
    this.networkId = opts.networkId ?? "mainnet";
    this.scanWindow = opts.scanWindow ?? 12;
  }

  get isUnlocked(): boolean {
    return this.addresses !== null;
  }
  get receiveAddress(): string | null {
    return this.addresses?.receive[0] ?? null;
  }
  get allAddresses(): string[] {
    return this.addresses ? [...this.addresses.receive, ...this.addresses.change] : [];
  }

  exists(): boolean {
    try {
      return !!localStorage.getItem(SEED_KEY);
    } catch {
      return false;
    }
  }

  newMnemonic(): string {
    return kaspa.Mnemonic.random(24).phrase;
  }

  validateMnemonic(phrase: string): boolean {
    return kaspa.Mnemonic.validate(phrase.trim().replace(/\s+/g, " "));
  }

  async createOrImport(password: string, phrase: string): Promise<void> {
    const clean = phrase.trim().replace(/\s+/g, " ");
    if (!kaspa.Mnemonic.validate(clean)) throw new Error("Invalid recovery phrase.");
    if (!password) throw new Error("A password is required.");
    const blob = kaspa.encryptXChaCha20Poly1305(clean, password);
    this.setBlob(blob);
    try {
      await this.store.set("seed.blob.v1", blob);
    } catch {
      /* non-fatal */
    }
    this.addresses = deriveAddresses(clean, this.networkId, this.scanWindow);
    this.sessionPhrase = clean;
  }

  unlock(password: string): void {
    const phrase = this.revealMnemonic(password);
    this.addresses = deriveAddresses(phrase, this.networkId, this.scanWindow);
    this.sessionPhrase = phrase;
  }

  lock(): void {
    this.addresses = null;
    this.sessionPhrase = null;
    this.miningAddress = null;
  }

  /** Phrase for signing: from `password` when one is given, else the unlocked session's. */
  private signingPhrase(password?: string): string {
    if (password) return this.revealMnemonic(password);
    if (!this.addresses || !this.sessionPhrase) throw new Error("Wallet is locked.");
    return this.sessionPhrase;
  }

  revealMnemonic(password: string): string {
    const blob = this.getBlob();
    if (!blob) throw new Error("No wallet on this device.");
    let phrase: string;
    try {
      phrase = kaspa.decryptXChaCha20Poly1305(blob, password);
    } catch {
      throw new Error("Wrong password.");
    }
    if (!phrase || !kaspa.Mnemonic.validate(phrase.trim())) {
      throw new Error("Stored recovery phrase is invalid or corrupted.");
    }
    return phrase;
  }

  validateAddress(str: string): boolean {
    try {
      if (!kaspa.Address.validate(str)) return false;
      return str.split(":")[0] === "keryx";
    } catch {
      return false;
    }
  }

  /** Balance from the UTXOs of every derived address, history from the gateway. */
  async overview(historyLimit = 50): Promise<{ balanceSompi: bigint; history: HistoryEntry[] }> {
    const addrs = this.allAddresses;
    const summaries = await pmap(addrs, 10, (a) => this.chain.getAddress(a).catch(() => null));

    const seen = new Map<string, HistoryEntry>();
    summaries.forEach((s) => {
      if (!s) return;
      for (const t of s.transactions) {
        const prev = seen.get(t.txId);
        if (prev) prev.amountSompi += t.amountSompi;
        else seen.set(t.txId, { ...t });
      }
    });

    const utxos = await this.gatherUtxos();
    let balanceSompi = 0n;
    for (const u of utxos) balanceSompi += u.amountSompi;

    const history = [...seen.values()]
      .sort((a, b) => (a.daaScore < b.daaScore ? 1 : a.daaScore > b.daaScore ? -1 : 0))
      .slice(0, historyLimit);
    return { balanceSompi, history };
  }

  async getBalanceSompi(): Promise<bigint> {
    return (await this.overview(0)).balanceSompi;
  }

  async history(limit = 50): Promise<HistoryEntry[]> {
    return (await this.overview(limit)).history;
  }

  async send(
    password: string,
    destAddress: string,
    amountSompi: bigint,
    extraFeeSompi = 0n,
    maxFeeSompi?: bigint
  ): Promise<SendResult> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    if (!this.validateAddress(destAddress)) throw new Error("Invalid destination address.");
    if (amountSompi <= 0n) throw new Error("Amount must be greater than zero.");

    const phrase = this.signingPhrase(password);
    const keyMap = deriveKeyMap(phrase, this.networkId, this.scanWindow);

    const { spendable, daa } = await this.spendableUtxos();

    const keys = Array.from(keyMap.values());
    const changeAddress = this.addresses.receive[0];
    const signed = signSpend({
      utxos: spendable,
      keys,
      destinationAddress: destAddress,
      amountSompi,
      changeAddress,
      networkId: this.networkId,
      extraFeeSompi,
      currentDaaScore: daa,
      maxFeeSompi,
    });

    const res = await this.chain.broadcast(signed.broadcastBody);
    if (!res.ok) throw new Error(res.error ?? "Broadcast failed.");
    return { txId: res.transactionId || signed.txId, feeSompi: signed.feeSompi };
  }

  /** Lowest network fee of a transaction right now. */
  async minimumFee(): Promise<bigint> {
    return minimumTxFeeSompi(this.networkId, (await this.chain.getInfo()).lastDaaScore);
  }

  /** Network fee `send` takes for this amount right now. */
  async quoteSendFee(destAddress: string, amountSompi: bigint): Promise<bigint> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    const { spendable, daa } = await this.spendableUtxos();
    return planSpend({
      utxos: spendable,
      destinationAddress: destAddress,
      amountSompi,
      changeAddress: this.addresses.receive[0],
      networkId: this.networkId,
      currentDaaScore: daa,
    }).feeSompi;
  }

  private async spendableUtxos(): Promise<{ spendable: Utxo[]; daa: bigint }> {
    const [utxos, info] = await Promise.all([this.gatherUtxos(), this.chain.getInfo()]);
    const spendable = this.matureUtxos(utxos, info.lastDaaScore);
    if (spendable.length === 0) {
      throw new Error(
        utxos.length > 0
          ? "Your coins are still maturing — freshly mined rewards are spendable after ~1000 blocks. Try again shortly."
          : "No spendable UTXOs found."
      );
    }
    return { spendable, daa: info.lastDaaScore };
  }

  /** Read-only consolidate sizing for the confirm screen (no keys, no broadcast). */
  async consolidatePreview(): Promise<ConsolidateInfo> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    const [utxos, info] = await Promise.all([this.gatherUtxos(), this.chain.getInfo()]);
    return consolidateInfo(utxos, info.lastDaaScore);
  }

  /** True if a consolidation was started but never reached completion (offer Resume on wallet load). */
  hasResumableConsolidation(): boolean {
    return this.addresses ? hasActiveConsolidation(this.addresses.receive[0]) : false;
  }

  /**
   * Consolidate the WHOLE eligible set in ONE action — the official desktop auto-loop, made DURABLE
   * and RESUMABLE so it doesn't depend on the app staying foregrounded. A single authorization derives
   * the keys once; then it submits batch after batch (largest ≤80 mature UTXOs swept into one self-
   * output), WAITING for each batch's inputs to be consumed before reading the next set, until ≤1 UTXO
   * remains. Progress is persisted to a durable session and driven by REAL chain/UTXO state, never a
   * stored "done" flag — so after app suspension / process death / reboot the same call resumes: it
   * waits for the in-flight batch to confirm (idempotent — consolidation is a self-send, so a re-picked
   * batch can't lose funds), then continues. Coinbase maturity is honored per batch; the batch cap
   * bounds it so new mining rewards can't create an endless loop. `onProgress` fires per confirmed batch.
   */
  async consolidate(
    password: string,
    onProgress?: (p: ConsolidateProgress) => void
  ): Promise<ConsolidateResult> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    const phrase = this.signingPhrase(password);
    const keys = Array.from(deriveKeyMap(phrase, this.networkId, this.scanWindow).values());
    const changeAddress = this.addresses.receive[0];
    const owner = changeAddress;

    const matureOf = (utxos: Utxo[], daa: bigint) =>
      utxos.filter((u) => !u.isCoinbase || daa - u.blockDaaScore >= COINBASE_MATURITY);

    // Load or start a durable session so the run survives suspension / process death / reboot.
    const session: ConsolidateSession = loadConsolidateSession(owner) ?? {
      owner,
      active: true,
      txids: [],
      totalInputs: 0,
      totalFeeSompi: "0",
      pending: null,
    };
    session.active = true;
    await saveConsolidateSession(session);

    let totalFee = BigInt(session.totalFeeSompi);
    let remaining = 0;
    let didWork = session.txids.length > 0;

    let info = await this.chain.getInfo();
    let utxos = await this.gatherUtxos();

    // Resume: finish waiting for a previously-broadcast batch (idempotent — it's a self-send). We do
    // NOT re-broadcast blindly: if the batch landed we detect its inputs gone; if it never landed the
    // loop below re-picks those same UTXOs safely.
    if (session.pending) {
      try {
        utxos = await this.waitForBatchConfirmed(new Set(session.pending.spent));
        if (!session.txids.includes(session.pending.txid)) {
          session.txids.push(session.pending.txid);
          session.totalInputs += session.pending.spent.length;
        }
      } catch {
        /* didn't confirm in time — leave the UTXOs; the loop re-picks them */
      }
      session.pending = null;
      await saveConsolidateSession(session);
      didWork = session.txids.length > 0;
      info = await this.chain.getInfo();
      utxos = await this.gatherUtxos();
    }

    const result = (): ConsolidateResult => ({
      txids: session.txids,
      batches: session.txids.length,
      remaining,
      totalInputs: session.totalInputs,
      totalFeeSompi: totalFee,
    });

    for (let batch = 0; batch < MAX_CONSOLIDATE_BATCHES; batch++) {
      const mature = matureOf(utxos, info.lastDaaScore);
      if (mature.length < 2) {
        if (!didWork) {
          await clearConsolidateSession();
          throw new Error("Need at least 2 spendable coins (UTXOs) to consolidate.");
        }
        remaining = mature.length; // done — nothing left to compound
        break;
      }

      const signed = signConsolidate({
        utxos,
        keys,
        changeAddress,
        networkId: this.networkId,
        currentDaaScore: info.lastDaaScore,
      });
      const spentArr = signed.broadcastBody.inputs.map((in_) => `${in_.transaction_id}:${in_.index}`);
      // Persist the intended batch BEFORE broadcasting, so a lost response / kill resumes idempotently.
      session.pending = { spent: spentArr, txid: signed.txId };
      await saveConsolidateSession(session);

      const res = await this.chain.broadcast(signed.broadcastBody);
      if (!res.ok) {
        session.pending = null;
        await saveConsolidateSession(session);
        if (!didWork) {
          await clearConsolidateSession();
          throw new Error(res.error ?? "Broadcast failed.");
        }
        break; // mid-run failure: keep the batches already done
      }
      const txid = res.transactionId || signed.txId;

      try {
        utxos = await this.waitForBatchConfirmed(new Set(spentArr));
      } catch {
        // Timed out waiting — the batch is real (self-send). Record it and leave the session ACTIVE
        // with the pending batch so a later Resume waits for it. Stop this run.
        session.txids.push(txid);
        session.totalInputs += signed.inputCount;
        totalFee += signed.feeSompi;
        session.totalFeeSompi = totalFee.toString();
        session.pending = { spent: spentArr, txid };
        await saveConsolidateSession(session);
        remaining = Math.max(0, mature.length - signed.inputCount + 1);
        onProgress?.({ batch: session.txids.length, remaining, txid });
        return result();
      }

      session.txids.push(txid);
      session.totalInputs += signed.inputCount;
      totalFee += signed.feeSompi;
      session.totalFeeSompi = totalFee.toString();
      session.pending = null;
      await saveConsolidateSession(session);
      didWork = true;

      info = await this.chain.getInfo();
      remaining = matureOf(utxos, info.lastDaaScore).length;
      onProgress?.({ batch: session.txids.length, remaining, txid });
      if (remaining < 2) break;
    }

    await clearConsolidateSession();
    return result();
  }

  /**
   * Poll the gateway UTXO set until NONE of the given input outpoints remain — i.e. the batch tx was
   * accepted into the DAG and its inputs consumed (the new compound output is then present too).
   * Returns the fresh UTXO set. Time-boxed so a tx that never confirms surfaces as an error.
   */
  private async waitForBatchConfirmed(
    spent: Set<string>,
    timeoutMs = 120_000,
    pollMs = 4_000
  ): Promise<Utxo[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { utxos, complete } = await this.gatherUtxosDetailed();
      // Only trust a COMPLETE read. A partial/failed fetch right after broadcast would show the spent
      // outpoints "gone" merely because some addresses failed to load — which previously made the
      // auto-loop stop after a single batch. Require a full read before declaring the batch done.
      if (complete && !utxos.some((u) => spent.has(`${u.transactionId}:${u.index}`))) return utxos;
      if (Date.now() > deadline) throw new Error("Consolidation batch did not confirm in time.");
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Gather spendable UTXOs from active addresses (fast summary pass, then parallel UTXO pulls).
   * `complete` is false if ANY address query failed — callers that must not mistake a partial or
   * failed read for an empty wallet (e.g. the consolidate confirmation wait) check this flag.
   */
  // Every derived address is read, whatever its history says: the gateway only keeps recent history,
  // so an address untouched for months still holds coins.
  private async gatherUtxosDetailed(): Promise<{ utxos: Utxo[]; complete: boolean }> {
    if (this.chain.getUtxosForAddresses) {
      try {
        return { utxos: await this.chain.getUtxosForAddresses(this.allAddresses), complete: true };
      } catch {
        /* no node: read each address from the gateway */
      }
    }
    let complete = true;
    const lists = await pmap(this.allAddresses, 8, async (a) => {
      try {
        return await this.chain.getUtxos(a);
      } catch {
        complete = false;
        return [] as Utxo[];
      }
    });
    return { utxos: lists.flat(), complete };
  }

  /** Best-effort UTXO gather (partial reads tolerated) — used for balance / send / AI. */
  private async gatherUtxos(): Promise<Utxo[]> {
    return (await this.gatherUtxosDetailed()).utxos;
  }

  /**
   * Drop immature coinbase (mining-reward) UTXOs from a set: a freshly-mined reward can't be spent
   * until COINBASE_MATURITY DAA have passed, and the node rejects a tx that includes one. Mirrors the
   * desktop wallet's coin selection (and the consolidate path). Non-coinbase UTXOs are always kept.
   */
  private matureUtxos(utxos: Utxo[], currentDaaScore: bigint): Utxo[] {
    return utxos.filter(
      (u) => !u.isCoinbase || currentDaaScore - u.blockDaaScore >= COINBASE_MATURITY
    );
  }

  /**
   * Build, sign and broadcast a Keryx AI inference request (a special-subnetwork tx whose fee is the
   * miner's payment). Requires the password (verified by revealing the mnemonic). Returns the request
   * tx id + request_hash used later to find the answer. Never logs the prompt or any secret.
   */
  async submitAiRequest(password: string, params: AiRequestParams): Promise<AiRequestResult> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    if (typeof params.prompt === "string" ? !params.prompt.trim() : params.prompt.length === 0) throw new Error("Enter a prompt.");
    if (params.rewardSompi <= 0n) throw new Error("Set an inference reward.");

    const phrase = this.signingPhrase(password);
    const keyMap = deriveKeyMap(phrase, this.networkId, this.scanWindow);

    const [utxos, info] = await Promise.all([this.gatherUtxos(), this.chain.getInfo()]);
    const spendable = this.matureUtxos(utxos, info.lastDaaScore);
    if (spendable.length === 0) {
      throw new Error(
        utxos.length > 0
          ? "Your coins are still maturing — freshly mined rewards are spendable after ~1000 blocks. Try again shortly."
          : "No spendable KRX found to pay for the request."
      );
    }

    if (!this.chain.getAiProviders) throw new Error("This network connection cannot list AI miners.");
    const providers = await this.chain.getAiProviders();
    const daa = info.lastDaaScore > providers.virtualDaaScore ? info.lastDaaScore : providers.virtualDaaScore;
    const h19 = isH19Active(this.networkId, daa);
    const spec = h19 ? currentModel(modelsAt(daa), params.modelId) : undefined;
    if (h19 && !spec) {
      throw new Error(`${modelById(params.modelId)?.name ?? "This model"} is no longer served by the network. Pick another model. Nothing has been sent.`);
    }
    const model = (spec?.id ?? params.modelId).toLowerCase();
    let prompt: string | Uint8Array = params.prompt;
    const sizeOf = (p: string | Uint8Array) => (typeof p === "string" ? new TextEncoder().encode(p).length : p.length);
    let promptTokens = spec ? promptTokensFor(spec, prompt, params.maxTokens) : 0;
    let rate = 0;
    if (h19) {
      const network = await this.chain.getKrxRate?.();
      if (!network?.active) throw new Error("The network has no KRX rate yet. Try again in a moment. Nothing has been sent.");
      rate = network.rate;
    }
    const priceOf = (bytes: number) =>
      spec
        ? priceAtRate(spec, bytes, promptTokens, params.maxTokens, rate)
        : { rewardSompi: params.rewardSompi, feeSompi: params.priorityFeeSompi ?? MIN_AI_REQUEST_PRIORITY_FEE };

    // Compressing or cutting the prompt only lowers this price.
    const most = priceOf(sizeOf(prompt));
    const inputs = selectRequestInputs(spendable, most.feeSompi, most.rewardSompi, h19);
    const totalIn = inputs.reduce((n, u) => n + u.amountSompi, 0n);
    if (!requestChangeFits(totalIn - most.feeSompi - most.rewardSompi, most.rewardSompi, h19)) {
      throw new Error(
        h19
          ? `Not enough spendable KRX: this request costs ${formatKrx(most.feeSompi + most.rewardSompi)} KRX plus a little change. Nothing has been sent.`
          : "Not enough spendable KRX for this request plus a little change. Nothing has been sent."
      );
    }

    const keysOf = (list: AiProvider[]) => list.filter((p) => p.modelId === model).map((p) => p.escrowPubkey);
    const cohort = keysOf(providers.cohort);
    if (cohort.length === 0) throw new Error("No miner is serving this model right now. Nothing has been sent.");

    const seed = cohortSeed(inputs[0].transactionId, inputs[0].index);
    const recipients = sealRecipients(seed, cohort, keysOf(providers.window));
    const room = maxPrivatePromptLen(recipients.length, maxRequestPayloadLen(inputs.length, h19), h19);
    if (typeof params.prompt !== "string") {
      if (h19 && params.prompt.length > room) {
        const packed = await compressBytes(params.prompt);
        if (packed.length < params.prompt.length) prompt = packed;
      }
      if (prompt.length > Math.max(room, spec ? splitRoomFor(spec) : 0)) throw new Error("This decision request is too long. Nothing has been sent.");
    } else {
      let text = params.prompt;
      while (sizeOf(text) > room) {
        const packed = await compressPrompt(text);
        prompt = packed;
        if (packed.length <= room) break;
        const shorter = h19 ? params.shrink?.(Math.min(0.9, room / packed.length)) : null;
        if (!shorter) throw new Error("This message is too long, even compressed. Nothing has been sent.");
        prompt = text = shorter;
      }
      if (spec) promptTokens = promptTokensFor(spec, text, params.maxTokens);
    }
    const { rewardSompi: reward, feeSompi: priorityFee } = priceOf(sizeOf(prompt));
    const costSompi = reward + priorityFee;
    if (params.shownCostSompi !== undefined && costSompi > params.shownCostSompi && !params.confirmCost?.(costSompi)) {
      throw new Error("Nothing has been sent.");
    }

    const owner = this.addresses.receive[0];
    const ownerKey = keyMap.get(owner);
    if (!ownerKey) throw new Error("Wallet key unavailable.");
    const secret = deriveRequestSecret(ownerKey.toString(), seed);
    const sealArgs: SealRequestArgs = {
      modelIdHex: model,
      maxTokens: params.maxTokens,
      inferenceRewardSompi: Number(reward),
      priorityFeeSompi: Number(priorityFee),
      prompt,
      recipientsHex: recipients,
      secret,
      schedule: daa >= keySchedule2ActivationDaa(this.networkId) ? 2 : 1,
      promptTokens: h19 ? promptTokens : undefined,
    };
    const { payloadHex, parts } =
      h19 && sizeOf(prompt) > room
        ? sealRequestInParts({ ...sealArgs, promptTokens })
        : { payloadHex: sealRequest(sealArgs), parts: [] as Uint8Array[] };

    const signed = signAiRequest({
      inputs,
      keys: Array.from(keyMap.values()),
      changeAddress: owner,
      networkId: this.networkId,
      payloadHex,
      rewardSompi: reward,
      priorityFeeSompi: priorityFee,
      h19,
    });

    const res = await this.chain.broadcast(signed.broadcastBody);
    if (!res.ok) throw new Error(res.error ?? "Broadcast failed.");
    const result: AiRequestResult = {
      txId: res.transactionId || signed.txId,
      requestHash: signed.requestHash,
      feeSompi: signed.feeSompi,
      escrowSompi: signed.escrowSompi,
      seedHex: bytesToHex(seed),
      secretHex: bytesToHex(secret),
      recipients: recipients.length,
      costSompi: signed.feeSompi + signed.escrowSompi,
    };
    params.onBroadcast?.(result);
    result.error = await this.sendParts(result.txId, parts);

    // Since the H8 reward-routing fork the escrow is the keyless vault (reward is paid to the answering
    // miner, NOT reclaimable), so new requests are not tracked for reclaim. We still opportunistically
    // sweep any LEGACY (pre-H8) CSV escrows a user may still hold while we have the mnemonic.
    try {
      await this.reclaimMatured(phrase, info);
    } catch {
      /* best-effort sweep — a manual reclaim / next request retries */
    }

    return result;
  }

  /** Sends the parts of a request; the reason when one is refused, since the network then cancels it. */
  private async sendParts(txId: string, parts: Uint8Array[]): Promise<string | undefined> {
    for (const [index, data] of parts.entries()) {
      const part = buildRequestPart(requestPartPayloadHex(txId, index, data));
      for (let attempt = 1; ; attempt++) {
        const r = await this.chain.broadcast(part).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
        if (r.ok) break;
        if (attempt >= PART_ATTEMPTS) {
          return (
            `Part ${index + 1} of ${parts.length} of this request was refused: ${r.error ?? "broadcast failed"}. ` +
            "Without it the network cancels the request within a minute."
          );
        }
        await new Promise((resolve) => setTimeout(resolve, PART_RETRY_MS));
      }
    }
    return undefined;
  }

  /**
   * Reconstruct AI request history + escrow records from the wallet's OWN on-chain transactions, so a
   * reinstall / fresh restore (which wipes local storage) doesn't lose track of unspent escrow rewards
   * or the request list. Read-only + idempotent: it identifies our AiRequests (subnetwork-0300 shape:
   * change output[0] back to us, empty-address CSV escrow at output[1], real inputs, parsable payload),
   * detects already-reclaimed escrows (their outpoint appears as an input of one of our later txs), and
   * reconciles the local caches (no duplicates; reclaimed escrows are dropped). Never throws.
   */
  async recoverFromChain(maxTxs = 150): Promise<{ escrowsRecovered: number; historyRecovered: number }> {
    if (!this.addresses) return { escrowsRecovered: 0, historyRecovered: 0 };
    const owner = this.addresses.receive[0];
    try {
      // 1) our recent tx ids (from address history across all derived addresses)
      const summaries = await pmap(this.allAddresses, 10, (a) => this.chain.getAddress(a).catch(() => null));
      const txids = new Set<string>();
      for (const s of summaries) if (s) for (const t of s.transactions) txids.add(t.txId);
      const ids = [...txids].slice(0, maxTxs);
      if (ids.length === 0) return { escrowsRecovered: 0, historyRecovered: 0 };

      // 2) rich detail for each
      const rich = await pmap(ids, 6, (id) => this.chain.getRichTransaction(id).catch(() => null));

      // 3) every outpoint our txs have spent (to detect reclaimed escrows)
      const spent = new Set<string>();
      for (const r of rich)
        if (r) for (const inp of r.inputs) if (inp.prevTxId) spent.add(`${inp.prevTxId}:${inp.prevIndex}`);

      // 4) our AiRequests + their escrow output[1]
      const escrowScript = buildEscrowScriptHex(owner); // deterministic for our own escrows
      const foundEscrows: EscrowRecord[] = [];
      const history: AiHistoryEntry[] = [];
      for (const r of rich) {
        if (!r || !r.isAccepted) continue;
        const hasRealInputs = r.inputs.length > 0 && r.inputs.every((i) => /^[0-9a-f]{64}$/i.test(i.prevTxId));
        if (!hasRealInputs) continue; // exclude coinbase / malformed
        const out0 = r.outputs.find((o) => o.index === 0);
        const out1 = r.outputs.find((o) => o.index === 1);
        if (!out0 || out0.address !== owner) continue; // change must come back to us
        if (!out1 || out1.address !== "") continue; // output[1] must be the non-standard (CSV) escrow
        const sealed = sealedRequestOf(r);
        if (sealed) {
          history.push({ ...sealed, ts: r.timestampMs || Date.now() });
          continue;
        }
        const req = parseAiRequestPayload(r.payloadHex);
        if (!req) continue;
        const hash = aiRequestHash(req);
        history.push({
          txId: r.txId,
          requestHash: hash,
          modelId: req.modelId,
          prompt: req.prompt,
          ts: r.timestampMs || Date.now(),
          feeSompi: req.priorityFee.toString(),
        });
        // Only PRE-H8 escrows are the requester's reclaimable CSV-p2pk. From the reward-routing fork
        // on, output[1] is the keyless vault (paid to the miner) — not ours — so we don't track it.
        if (r.blockDaaScore < REWARD_ROUTING_ACTIVATION_DAA) {
          foundEscrows.push({
            txid: r.txId,
            index: 1,
            amountSompi: out1.amountSompi.toString(),
            scriptHex: escrowScript,
            sequence: AI_ESCROW_CSV_BLOCKS.toString(),
            createdDaa: r.blockDaaScore.toString(),
            requestHash: hash,
          });
        }
      }

      // 5) reconcile caches with real chain state (dedupe; drop reclaimed)
      await reconcileEscrows(owner, foundEscrows, spent);
      mergeAiHistory(owner, history);
      const stillUnspent = foundEscrows.filter((e) => !spent.has(`${e.txid}:1`)).length;
      return { escrowsRecovered: stillUnspent, historyRecovered: history.length };
    } catch {
      return { escrowsRecovered: 0, historyRecovered: 0 };
    }
  }

  /** Total escrowed reward held on this wallet, and how much is reclaimable now (read-only). */
  async escrowSummary(): Promise<{
    totalSompi: bigint;
    maturedSompi: bigint;
    count: number;
    maturedCount: number;
  }> {
    const empty = { totalSompi: 0n, maturedSompi: 0n, count: 0, maturedCount: 0 };
    if (!this.addresses) return empty;
    const all = listEscrows(this.addresses.receive[0]);
    if (all.length === 0) return empty;
    const info = await this.chain.getInfo();
    let totalSompi = 0n;
    let maturedSompi = 0n;
    let maturedCount = 0;
    for (const e of all) {
      const amt = BigInt(e.amountSompi);
      totalSompi += amt;
      if (isMatured(e, info.lastDaaScore)) {
        maturedSompi += amt;
        maturedCount++;
      }
    }
    return { totalSompi, maturedSompi, count: all.length, maturedCount };
  }

  /** Reclaim all matured AiRequest escrows back to the wallet. Requires the password (derives keys). */
  async reclaimEscrows(
    password: string
  ): Promise<{ reclaimedSompi: bigint; txId: string | null; count: number; remaining: number }> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    const phrase = this.signingPhrase(password);
    const info = await this.chain.getInfo();
    const r = await this.reclaimMatured(phrase, info);
    const remaining = listEscrows(this.addresses.receive[0]).length;
    if (!r) return { reclaimedSompi: 0n, txId: null, count: 0, remaining };
    return { ...r, remaining };
  }

  /** Build + broadcast a single tx reclaiming every matured escrow. Returns null if none/failed. */
  private async reclaimMatured(
    phrase: string,
    info: { lastDaaScore: bigint }
  ): Promise<{ reclaimedSompi: bigint; txId: string; count: number } | null> {
    const owner = this.addresses!.receive[0];
    const matured = listEscrows(owner).filter((e) => isMatured(e, info.lastDaaScore));
    if (matured.length === 0) return null;

    const key = deriveKeyMap(phrase, this.networkId, this.scanWindow).get(owner);
    if (!key) return null;

    const escrows: EscrowUtxo[] = matured.map((e) => ({
      transactionId: e.txid,
      index: e.index,
      amountSompi: BigInt(e.amountSompi),
      scriptPublicKey: e.scriptHex,
      sequence: BigInt(e.sequence),
      blockDaaScore: BigInt(e.createdDaa),
    }));
    const signed = signEscrowReclaim({
      escrows,
      key,
      destinationAddress: owner,
      networkId: this.networkId,
      currentDaaScore: info.lastDaaScore,
    });
    const res = await this.chain.broadcast(signed.broadcastBody);
    if (!res.ok) return null; // e.g. CSV lock not yet met on-chain — keep records, retry later

    await removeEscrows(owner, matured.map((e) => outpointKey(e.txid, e.index)));
    const escrowed = escrows.reduce((s, e) => s + e.amountSompi, 0n);
    return { reclaimedSompi: escrowed - signed.feeSompi, txId: res.transactionId || signed.txId, count: matured.length };
  }

  /**
   * Look for the answer to a given AiRequest by its tx id, using the gateway's `/api/v1/infer` feed
   * (the same source the web wallet uses). Returns null while the request is unanswered (no result
   * CID / text yet) or not yet indexed. Never logs the prompt or result.
   */
  /**
   * Derives the secret of every private request in the history that has none (entries rebuilt from
   * the chain) and reopens their prompts. Needs the password. Returns how many were unlocked.
   */
  async unlockAiHistory(password: string): Promise<number> {
    if (!this.addresses) throw new Error("Wallet is locked.");
    const owner = this.addresses.receive[0];
    const locked = loadAiHistory(owner).filter((e) => e.seedHex && !e.secretHex);
    if (locked.length === 0) return 0;
    const phrase = this.signingPhrase(password);
    const ownerKey = deriveKeyMap(phrase, this.networkId, this.scanWindow).get(owner);
    if (!ownerKey) throw new Error("Wallet key unavailable.");
    let n = 0;
    for (const e of locked) {
      const secret = deriveRequestSecret(ownerKey.toString(), hexToBytes(e.seedHex!));
      let prompt = e.prompt;
      let decision = e.decision;
      if (!prompt) {
        try {
          const tx = await this.chain.getRichTransaction(e.txId);
          const bytes = await inflateAnswer(openOwnPromptBytes(secret, hexToBytes(tx.payloadHex)));
          const asked = decodeDecisionRequest(bytes);
          if (asked) {
            prompt = asked.instructions;
            decision = { kind: asked.kind, options: asked.options };
          } else {
            prompt = questionOfPrompt(new TextDecoder().decode(bytes));
          }
        } catch {
          /* keep the entry; the answer can still be opened */
        }
      }
      updateAiHistory(owner, e.txId, { secretHex: bytesToHex(secret), prompt, decision });
      n++;
    }
    return n;
  }

  private miningAddress: string | null = null;

  /**
   * The wallet address the node currently credits with production (primary receive first), or null.
   * Remembered so later polls are a single read.
   */
  async findMiningAddress(): Promise<string | null> {
    if (!this.addresses || !this.chain.getHolderReward) return null;
    const read = (a: string) => this.chain.getHolderReward!(a).catch(() => null);
    if (this.miningAddress) {
      const r = await read(this.miningAddress);
      if (r && r.isMiner && r.production24hSompi > 0n) return this.miningAddress;
      this.miningAddress = null;
    }
    const all = this.allAddresses;
    const found = await pmap(all, 6, read);
    const i = found.findIndex((r) => !!r && r.isMiner && r.production24hSompi > 0n);
    this.miningAddress = i >= 0 ? all[i] : null;
    return this.miningAddress;
  }

  /** Holder reward, service standing and inferences served of a mining address (node figures). */
  async minerStatus(address: string): Promise<{
    holder: HolderRewardStatus;
    standing: ServiceStanding | null;
    served: { served: number; answered: number } | null;
  }> {
    if (!this.chain.getHolderReward) throw new Error("This network connection cannot read mining status.");
    const [holder, standing, served] = await Promise.all([
      this.chain.getHolderReward(address),
      this.chain.getServiceStanding ? this.chain.getServiceStanding(address).catch(() => null) : Promise.resolve(null),
      this.chain.getInferencesServed ? this.chain.getInferencesServed(address).catch(() => null) : Promise.resolve(null),
    ]);
    return { holder, standing, served };
  }

  /** KRX rate requests are priced at, or null while the network has none. */
  async krxRate(): Promise<number | null> {
    const r = await this.chain.getKrxRate?.();
    return r?.active ? r.rate : null;
  }

  /** Miners currently serving private requests, per model. */
  async aiProviders(): Promise<AiProviders> {
    if (!this.chain.getAiProviders) throw new Error("This network connection cannot list AI miners.");
    return this.chain.getAiProviders();
  }

  /** Reads and opens the answers of a private request from the gateway. */
  async readAiAnswers(entry: AiHistoryEntry): Promise<AiAnswerState> {
    if (!entry.secretHex) return { locked: true, recipients: entry.recipients ?? null, opened: [], unreadable: null };
    if (!this.chain.getInferenceResult) throw new Error("This network connection cannot read AI answers.");
    const result = await this.chain.getInferenceResult(entry.txId);
    const { opened, unreadable } = await openAnswers(hexToBytes(entry.secretHex), entry.txId, result.sealedResponses, entry.decision);
    return { locked: false, recipients: result.sealedRecipients ?? entry.recipients ?? null, opened, unreadable };
  }

  async findAiResponse(requestTxId: string, scanLimit = 50): Promise<AiResponseFound | null> {
    const id = requestTxId.toLowerCase();
    const feed = await this.chain.listInferences(scanLimit).catch(() => []);
    const hit = feed.find((r) => r.txId.toLowerCase() === id);
    if (!hit) return null;
    if (!hit.resultCid && !hit.resultText) return null; // request seen, but no answer yet
    return {
      requestTxId: hit.txId,
      model: hit.model,
      cid: hit.resultCid,
      resultText: hit.resultText,
    };
  }

  async wipe(): Promise<void> {
    this.lock();
    try {
      localStorage.removeItem(SEED_KEY);
    } catch {
      /* ignore */
    }
    try {
      await this.store.remove("seed.blob.v1");
    } catch {
      /* ignore */
    }
  }

  primaryAddressFor(phrase: string): string {
    return firstReceiveAddress(phrase, this.networkId);
  }

  private getBlob(): string | null {
    try {
      return localStorage.getItem(SEED_KEY);
    } catch {
      return null;
    }
  }
  private setBlob(blob: string): void {
    try {
      localStorage.setItem(SEED_KEY, blob);
    } catch {
      /* non-fatal */
    }
  }
}
// end of mobileWallet.ts

const PRIVATE_ENVELOPE_MAGIC_HEX = "004b5850";

/** A sealed AiRequest rebuilt from its own transaction (prompt left empty until unlocked). */
function sealedRequestOf(r: RichTx): Omit<AiHistoryEntry, "ts"> | null {
  const hex = r.payloadHex.toLowerCase();
  if (hex.length < 112 || hex.slice(104, 112) !== PRIVATE_ENVELOPE_MAGIC_HEX) return null;
  const first = r.inputs[0];
  if (!first || !/^[0-9a-f]{64}$/i.test(first.prevTxId)) return null;
  const header = hexToBytes(hex.slice(0, 104));
  const priorityFee = new DataView(header.buffer, header.byteOffset, header.byteLength).getBigUint64(44, true);
  return {
    txId: r.txId,
    requestHash: aiRequestHashOfPayload(hexToBytes(hex)),
    modelId: hex.slice(0, 64),
    prompt: "",
    feeSompi: priorityFee.toString(),
    seedHex: bytesToHex(cohortSeed(first.prevTxId, first.prevIndex)),
  };
}
