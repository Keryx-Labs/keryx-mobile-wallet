// ChainProvider — the network abstraction. The wallet talks to the chain ONLY through this
// interface, so the read/broadcast transport can be swapped without touching wallet logic.
//
//   RestGatewayProvider  — DEFAULT. Uses the Keryx REST Gateway (https://keryx-labs.com/api/v1/*).
//                          No node endpoint for the user; balances/utxos/history over HTTPS,
//                          broadcast of a locally-signed tx.
//   DirectNodeProvider   — FUTURE/Advanced. Talks wRPC (Borsh, wss://) directly to a node, for
//                          power users or offline-of-gateway resilience.
//
// SECURITY: a provider only ever receives PUBLIC data — addresses, UTXO queries, and an
// already-signed transaction. Seed, private keys and password never reach any provider.

import type { BroadcastTx } from "./broadcast";

export interface NetworkInfo {
  network: string; // e.g. "keryx-mainnet"
  lastDaaScore: bigint;
  /** Current per-block subsidy in sompi (from /info block_reward_krx). Used to floor mining production. */
  blockRewardSompi?: bigint;
  syncedHint?: boolean;
}

export interface Utxo {
  address: string;
  transactionId: string;
  index: number;
  amountSompi: bigint;
  scriptVersion: number;
  scriptPublicKey: string; // raw script hex (no version prefix)
  blockDaaScore: bigint;
  isCoinbase: boolean;
}

export interface HistoryEntry {
  txId: string;
  amountSompi: bigint; // signed: negative = spend from this address, positive = receive
  isSpend: boolean;
  daaScore: bigint;
  blockHash: string;
}

export interface AddressSummary {
  address: string;
  totalReceivedSompi: bigint;
  totalTxCount: number;
  transactions: HistoryEntry[];
}

export interface TxIo {
  address: string;
  amountSompi: bigint;
  index: number;
}
export interface TxDetail {
  txId: string;
  blockHash: string;
  confirmations: number;
  isAccepted: boolean;
  isCoinbase: boolean;
  inputs: TxIo[];
  outputs: TxIo[];
  totalOutSompi: bigint;
  timestampMs?: number;
}

export interface BroadcastResult {
  ok: boolean;
  transactionId?: string;
  error?: string;
}

/**
 * Rich transaction detail used to reconstruct wallet state from chain (AI history + escrow recovery):
 * the payload, outputs (escrow outputs have an empty `address` — a non-standard CSV script), and each
 * input's previous outpoint (to detect already-reclaimed escrows).
 */
export interface RichTx {
  txId: string;
  isAccepted: boolean;
  blockDaaScore: bigint;
  timestampMs: number;
  payloadHex: string;
  outputs: { index: number; address: string; amountSompi: bigint }[];
  inputs: { prevTxId: string; prevIndex: number; address: string }[];
}

/** A lightweight recent-transaction record from the gateway's `/transactions` feed. */
export interface RecentTx {
  txId: string;
  payloadHex: string;
  outputsCount: number;
  isCoinbase: boolean;
}

/** An AI inference record from the gateway's `/api/v1/infer` feed (request + its answer, if any). */
export interface InferenceRecord {
  txId: string; // the AiRequest tx id
  model: string; // model name, e.g. "dolphin-llama3-8b"
  prompt: string;
  maxTokens: number;
  inferenceRewardSompi: bigint;
  priorityFeeSompi: bigint;
  resultCid: string | null; // IPFS CID of the answer; null until a miner responds
  resultText: string | null; // inline answer text if the gateway provides it
  resultDaaScore: bigint;
}

/** A miner that serves private requests for a model (gateway `/api/v1/ai/providers`). */
export interface AiProvider {
  escrowPubkey: string; // x-only, hex
  modelId: string;
  tier: number;
}

/** Current target cohort and the providers seen over the recent sealing window. */
export interface AiProviders {
  virtualDaaScore: bigint;
  cohort: AiProvider[];
  window: AiProvider[];
}

/** One answer to a private request, sealed to the requester. */
export interface SealedResponse {
  responderPubkey: string; // escrow key of the answering miner, hex
  bodyHex: string;
  daaScore: bigint;
}

/** Gateway view of one request (`/api/v1/inference/:txid`). */
export interface InferenceResult {
  txId: string;
  sealed: boolean;
  sealedRecipients: number | null;
  sealedResponses: SealedResponse[];
  resultCid: string | null;
  resultText: string | null;
}

/** Holder-reward status of a payout address, computed by the node (`/addresses/:a/holder-reward`). */
export interface HolderRewardStatus {
  address: string;
  isMiner: boolean;
  balanceSompi: bigint;
  production24hSompi: bigint;
  ratio: number;
  bracketBps: number;
  fullBracketRatio: number;
  fullBracketBalanceSompi: bigint;
  next: { bps: number; needSompi: bigint; targetBalanceSompi: bigint } | null;
  income: {
    baseSompi: bigint;
    paidSompi: bigint;
    burnedSompi: bigint;
    escrowSompi: bigint;
    inferenceSompi: bigint;
    chainBlocks: number;
    windowDaa: number;
    tierBaseSompi: bigint[];
  } | null;
}

/** KRX rate requests are priced at (`/krx-rate`), in 1e-10 USD per KRX. */
export interface KrxRate {
  /** False until the network has a rate. */
  active: boolean;
  rate: number;
}

/** Standing of an address on one tier. */
export interface TierStanding {
  tier: number;
  consecutiveMisses: number;
  suspendedUntilDaaScore: bigint | null;
  lifetimeStrikes: number;
}

/** Service-ledger standing of a payout address (`/addresses/:a/service-strikes`). */
export interface ServiceStanding {
  /** Strikes and new suspensions are kept per tier; the fields below then carry the worst tier. */
  perTier: boolean;
  tiers: TierStanding[];
  consecutiveMisses: number;
  lifetimeStrikes: number;
  lastStrikeDaaScore: bigint | null;
  suspendedUntilDaaScore: bigint | null;
  virtualDaaScore: bigint;
  pendingBurnCount: number;
  pendingBurnSompi: bigint;
}

export interface ChainProvider {
  readonly kind: "rest" | "direct" | "hybrid";
  /** Miners a private request can be sealed to. Gateway only. */
  getAiProviders?(): Promise<AiProviders>;
  getKrxRate?(): Promise<KrxRate>;
  /** One request and its answers. Gateway only. */
  getInferenceResult?(txid: string): Promise<InferenceResult>;
  /** Mining status of a payout address. Gateway only. */
  getHolderReward?(address: string): Promise<HolderRewardStatus>;
  getServiceStanding?(address: string): Promise<ServiceStanding>;
  getInferencesServed?(address: string): Promise<{ served: number; answered: number }>;
  getInfo(): Promise<NetworkInfo>;
  getBalanceSompi(address: string): Promise<bigint>;
  getUtxos(address: string): Promise<Utxo[]>;
  /** UTXOs of many addresses in one node read; throws when no node answers. */
  getUtxosForAddresses?(addresses: string[]): Promise<Utxo[]>;
  getAddress(address: string): Promise<AddressSummary>;
  getTransaction(txid: string): Promise<TxDetail>;
  /** Full transaction detail (payload + outputs + input outpoints) for chain-based recovery. */
  getRichTransaction(txid: string): Promise<RichTx>;
  /** Recent transactions (newest first). */
  listRecentTransactions(limit: number): Promise<RecentTx[]>;
  /** AI inference feed (newest first) — the request + its answer once a miner responds. */
  listInferences(limit: number): Promise<InferenceRecord[]>;
  /** Broadcast a locally-signed transaction. Body is public (signed tx only). */
  broadcast(tx: BroadcastTx): Promise<BroadcastResult>;
}
