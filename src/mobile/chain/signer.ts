// Local transaction signer — builds and signs a spend ENTIRELY ON DEVICE using the audited WASM
// wallet-core, then emits a broadcast body for the REST Gateway. No networking here, no crypto
// re-implementation: it reuses the exact synchronous SDK primitives the desktop wallet proved out
// (`createTransaction` → `calculateTransactionFee` → `signTransaction`). Private keys are used in
// memory only and never leave this function.
//
// This is the security-critical seam of the REST design: the network layer only ever sees the
// resulting signed transaction (public data), never keys or the seed.

import * as kaspa from "../../sdk/kaspa.js";
import type { Utxo } from "./types";
import { isH19Active, transactionFeeSompi } from "../ai/lineup";
import { buildBroadcastBody, BroadcastTx, SerializableTx } from "./broadcast";

// Keryx consensus limits, matched to the desktop wallet (verified against a live node).
export const MAX_TX_INPUTS = 80;
export const KERYX_MIN_FEE = 30_000_000n; // 0.3 KRX minimum relay fee (sompi), until First Contact
// Coinbase (mining-reward) UTXOs cannot be spent until this many DAA have passed since they were
// mined — the node rejects an immature-coinbase spend. Matches the official desktop wallet (1000).
export const COINBASE_MATURITY = 1000n;

export interface SpendRequest {
  utxos: Utxo[];
  /** Private keys (or hex strings) that can sign the chosen inputs. */
  keys: Array<{ toString(): string } | string>;
  destinationAddress: string;
  amountSompi: bigint;
  changeAddress: string;
  networkId: string; // e.g. "mainnet"
  /** Extra priority fee added on top of the enforced minimum. */
  extraFeeSompi?: bigint;
  /** Height the fee rule is read at; unknown = the 0.3 KRX floor. */
  currentDaaScore?: bigint;
  /** Fee shown to the user: a higher one is refused. */
  maxFeeSompi?: bigint;
}

export interface SignedSpend {
  txId: string;
  broadcastBody: BroadcastTx;
  feeSompi: bigint;
  inputCount: number;
}

/** Map a gateway UTXO to the SDK's IUtxoEntry shape (what createTransaction consumes). */
function toEntry(u: Utxo): any {
  return {
    address: u.address,
    outpoint: { transactionId: u.transactionId, index: u.index },
    amount: u.amountSompi,
    scriptPublicKey: { version: u.scriptVersion, script: u.scriptPublicKey },
    blockDaaScore: u.blockDaaScore,
    isCoinbase: u.isCoinbase,
  };
}

/** Mass-based fee of `build()` with the 0.3 KRX floor, or the network's fee from First Contact. */
function networkFee(networkId: string, daa: bigint | undefined, inputs: number, outputs: number, build: () => unknown): bigint {
  if (isH19Active(networkId, daa)) return transactionFeeSompi(networkId, daa, inputs, outputs);
  const massFee = (kaspa.calculateTransactionFee(networkId, build() as any) ?? 0n) as bigint;
  return massFee > KERYX_MIN_FEE ? massFee : KERYX_MIN_FEE;
}

// Smallest change output worth stopping at: below it the storage mass nears the standard limit.
const MIN_CHANGE_SOMPI = 12_500_000n;

/** Inputs and fee of a spend. From First Contact the fee grows with the inputs, so only the needed ones are taken. */
export function planSpend(
  req: Pick<SpendRequest, "utxos" | "amountSompi" | "destinationAddress" | "changeAddress" | "networkId" | "extraFeeSompi" | "currentDaaScore">
): { used: Utxo[]; feeSompi: bigint } {
  const sorted = [...req.utxos].sort((a, b) =>
    a.amountSompi < b.amountSompi ? 1 : a.amountSompi > b.amountSompi ? -1 : 0
  );
  let used = sorted.slice(0, MAX_TX_INPUTS);
  if (used.length === 0) throw new Error("No spendable UTXOs.");
  const sent = req.amountSompi;
  if (sent <= 0n) throw new Error("Amount must be greater than zero.");
  const extra = req.extraFeeSompi ?? 0n;

  if (isH19Active(req.networkId, req.currentDaaScore)) {
    let sum = 0n;
    for (let n = 1; n <= used.length; n++) {
      sum += used[n - 1].amountSompi;
      const change = sum - sent - extra - transactionFeeSompi(req.networkId, req.currentDaaScore, n, 2);
      if (change === 0n || change >= MIN_CHANGE_SOMPI) {
        used = used.slice(0, n);
        break;
      }
    }
  }

  const total = used.reduce((s, e) => s + e.amountSompi, 0n);
  if (sent > total) {
    if (sorted.length > used.length) {
      throw new Error(
        `This amount needs more than ${MAX_TX_INPUTS} UTXOs in one transaction. ` +
          `Consolidate your funds first, then send.`
      );
    }
    throw new Error("Amount exceeds your spendable balance.");
  }
  const fee = networkFee(req.networkId, req.currentDaaScore, used.length, 2, () =>
    kaspa.createTransaction(
      used.map(toEntry) as any,
      [
        { address: req.destinationAddress, amount: sent },
        ...(total > sent ? [{ address: req.changeAddress, amount: total - sent }] : []),
      ] as any,
      0n
    )
  );
  const rest = total - sent - extra;
  // From First Contact a change too small for the node joins the fee.
  if (
    isH19Active(req.networkId, req.currentDaaScore) &&
    rest - fee < MIN_CHANGE_SOMPI &&
    rest >= transactionFeeSompi(req.networkId, req.currentDaaScore, used.length, 1)
  ) {
    return { used, feeSompi: rest + extra };
  }
  return { used, feeSompi: fee + extra };
}

/**
 * Build + sign a spend offline. Mirrors the desktop synchronous path:
 *   1. take the largest-first UTXOs (cap MAX_TX_INPUTS) and their network fee (`planSpend`),
 *   2. build with fee deducted from change, sign locally, serialize to the broadcast body.
 * Throws on insufficient funds or if the chosen inputs can't cover the amount in a single tx.
 */
export function signSpend(req: SpendRequest): SignedSpend {
  const { used, feeSompi: fee } = planSpend(req);
  if (req.maxFeeSompi !== undefined && fee > req.maxFeeSompi) {
    throw new Error("The network fee went up since you reviewed this send. Review it again. Nothing has been sent.");
  }
  const total = used.reduce((s, e) => s + e.amountSompi, 0n);
  const sent = req.amountSompi;

  const entries = used.map(toEntry);
  const build = (changeAmount: bigint) => {
    const outs: Array<{ address: string; amount: bigint }> = [
      { address: req.destinationAddress, amount: sent },
    ];
    if (changeAmount > 0n) outs.push({ address: req.changeAddress, amount: changeAmount });
    // priority_fee 0n: the real fee is inputs−outputs, set explicitly via the change amount below.
    return kaspa.createTransaction(entries as any, outs as any, 0n);
  };

  const change = total - sent - fee;
  if (change < 0n) throw new Error("Amount + network fee exceeds your balance.");

  const tx = build(change);
  // Pass keys as HEX strings: the packaged wasm-bindgen build rejects PrivateKey instances here
  // ("Unable to cast PrivateKey") — same cross-realm quirk noted in the desktop wallet.
  const signers = req.keys.map((k) => (typeof k === "string" ? k : k.toString()));
  const signed = kaspa.signTransaction(tx as any, signers as any, true);

  const obj = signed.serializeToObject() as unknown as SerializableTx & { id?: string };
  const broadcastBody = buildBroadcastBody(obj);
  const txId = obj.id ?? "";
  return { txId, broadcastBody, feeSompi: fee, inputCount: used.length };
}
// ---- Consolidate (compound) ---------------------------------------------------------------------
//
// Reproduces the official Keryx desktop wallet's Consolidate: a SELF-SEND that sweeps the largest
// (up to MAX_TX_INPUTS) SPENDABLE UTXOs into a single change output back to your own address. Only
// the network fee is spent; the balance stays yours. Coinbase (mining) UTXOs are only eligible once
// COINBASE_MATURITY DAA have passed (immature ones are skipped and picked up on a later run). One tx
// caps at MAX_TX_INPUTS inputs — a large set is consolidated one confirmed batch at a time (each an
// explicit, separately-authorized broadcast), mirroring the desktop's "run again if UTXOs remain".

function isSpendable(u: Utxo, currentDaaScore: bigint): boolean {
  return !u.isCoinbase || currentDaaScore - u.blockDaaScore >= COINBASE_MATURITY;
}

export interface ConsolidateInfo {
  /** Mature UTXOs eligible to consolidate right now. */
  matureCount: number;
  /** Coinbase UTXOs skipped this round because they haven't matured yet. */
  immatureCount: number;
  /** Sum of the mature UTXOs (sompi). */
  totalMatureSompi: bigint;
  /** How many inputs the NEXT batch will use (<= MAX_TX_INPUTS). */
  batchInputs: number;
  /** Approx UTXOs still needing consolidation after this batch (0/1 = done). */
  remainingAfter: number;
}

/** Read-only sizing for the confirm screen — no keys, no broadcast. */
export function consolidateInfo(utxos: Utxo[], currentDaaScore: bigint): ConsolidateInfo {
  const mature = utxos.filter((u) => isSpendable(u, currentDaaScore));
  const immatureCount = utxos.length - mature.length;
  const sorted = [...mature].sort((a, b) =>
    a.amountSompi < b.amountSompi ? 1 : a.amountSompi > b.amountSompi ? -1 : 0
  );
  const batch = sorted.slice(0, MAX_TX_INPUTS);
  const remainingAfter = Math.max(0, mature.length - batch.length + (batch.length >= 2 ? 1 : 0));
  return {
    matureCount: mature.length,
    immatureCount,
    totalMatureSompi: mature.reduce((s, e) => s + e.amountSompi, 0n),
    batchInputs: batch.length,
    remainingAfter,
  };
}

export interface ConsolidateRequest {
  utxos: Utxo[];
  keys: Array<{ toString(): string } | string>;
  changeAddress: string; // your own receive[0]
  networkId: string;
  currentDaaScore: bigint;
  extraFeeSompi?: bigint;
}

/** Build + sign ONE consolidate batch offline (largest ≤ MAX_TX_INPUTS mature UTXOs → single self output). */
export function signConsolidate(req: ConsolidateRequest): SignedSpend {
  const mature = req.utxos.filter((u) => isSpendable(u, req.currentDaaScore));
  const sorted = mature.sort((a, b) =>
    a.amountSompi < b.amountSompi ? 1 : a.amountSompi > b.amountSompi ? -1 : 0
  );
  const used = sorted.slice(0, MAX_TX_INPUTS);
  if (used.length < 2) throw new Error("Need at least 2 spendable coins (UTXOs) to consolidate.");

  const total = used.reduce((s, e) => s + e.amountSompi, 0n);
  const entries = used.map(toEntry);
  // A consolidate has NO recipient: the single output is change back to our own address.
  const build = (amount: bigint) =>
    kaspa.createTransaction(entries as any, [{ address: req.changeAddress, amount }] as any, 0n);

  let tx = build(total); // size for the mass-based fee
  const fee = networkFee(req.networkId, req.currentDaaScore, used.length, 1, () => tx) + (req.extraFeeSompi ?? 0n);
  const out = total - fee;
  if (out <= 0n) throw new Error("Your spendable balance is below the network fee — nothing to consolidate.");

  tx = build(out);
  const signers = req.keys.map((k) => (typeof k === "string" ? k : k.toString()));
  const signed = kaspa.signTransaction(tx as any, signers as any, true);
  const obj = signed.serializeToObject() as unknown as SerializableTx & { id?: string };
  const broadcastBody = buildBroadcastBody(obj);
  return { txId: obj.id ?? "", broadcastBody, feeSompi: fee, inputCount: used.length };
}
// ---- AiRequest escrow reclaim ------------------------------------------------------------------
//
// An AiRequest locks its inference_reward in a CSV-pay-to-pubkey escrow output (see ai/tx.ts). After
// the CSV relative-lock (AI_ESCROW_CSV_BLOCKS blocks) elapses, the requester — the escrow's pubkey
// owner — reclaims it. The escrow UTXO is NOT indexed under a normal address (its script class is
// CsvPubKey), so the wallet spends it from locally-tracked outpoints. `signTransaction` only
// auto-signs standard p2pk, so each escrow input is signed manually with `createInputSignature`; the
// signature_script is the same 65-byte schnorr push a p2pk spend uses (OP_CSV just pre-checks the
// input sequence, then the trailing `<pubkey> OP_CHECKSIG` verifies the signature).

export interface EscrowUtxo {
  transactionId: string;
  index: number; // always 1 for an AiRequest escrow
  amountSompi: bigint;
  scriptPublicKey: string; // CSV-p2pk hex
  sequence: bigint; // CSV relative-lock (blocks) — must be set on the spending input to satisfy OP_CSV
  blockDaaScore: bigint;
}

export interface EscrowReclaimRequest {
  escrows: EscrowUtxo[];
  /** The key that owns the escrow pubkey (the wallet's receive[0] key). */
  key: { toString(): string } | string;
  destinationAddress: string; // where reclaimed funds land (receive[0])
  networkId: string;
  extraFeeSompi?: bigint;
  currentDaaScore?: bigint;
}

/** Build + sign a transaction that reclaims matured AiRequest escrow outputs back to the wallet. */
export function signEscrowReclaim(req: EscrowReclaimRequest): SignedSpend {
  if (req.escrows.length === 0) throw new Error("No escrow outputs to reclaim.");
  const entries = req.escrows.map((e) => ({
    address: req.destinationAddress,
    outpoint: { transactionId: e.transactionId, index: e.index },
    amount: e.amountSompi,
    scriptPublicKey: { version: 0, script: e.scriptPublicKey },
    blockDaaScore: e.blockDaaScore,
    isCoinbase: false,
  }));
  const total = req.escrows.reduce((s, e) => s + e.amountSompi, 0n);

  const build = (outAmount: bigint): any => {
    const tx: any = kaspa.createTransaction(
      entries as any,
      [{ address: req.destinationAddress, amount: outAmount }] as any,
      0n
    );
    // Satisfy OP_CSV on each input: the spending sequence (blocks) must be >= the escrow's lock.
    const inputs = tx.inputs;
    req.escrows.forEach((e, i) => {
      inputs[i].sequence = e.sequence;
    });
    tx.inputs = inputs;
    return tx;
  };

  let tx = build(total);
  const fee = networkFee(req.networkId, req.currentDaaScore, req.escrows.length, 1, () => tx) + (req.extraFeeSompi ?? 0n);
  const out = total - fee;
  if (out <= 0n) throw new Error("Escrowed amount is below the network fee — nothing to reclaim.");
  tx = build(out);

  // Manually sign each CSV-p2pk input (signTransaction only auto-signs standard p2pk).
  const priv = new kaspa.PrivateKey(typeof req.key === "string" ? req.key : req.key.toString());
  const inputs = tx.inputs;
  for (let i = 0; i < req.escrows.length; i++) {
    // createInputSignature returns the complete signature_script (the OP_DATA_65 push of the
    // 64-byte schnorr sig + 1-byte sighash type) — the same push a standard p2pk spend uses, which is
    // exactly what the trailing `<pubkey> OP_CHECKSIG` of the CSV-p2pk escrow needs.
    inputs[i].signatureScript = kaspa.createInputSignature(tx, i, priv, kaspa.SighashType.All) as string;
  }
  tx.inputs = inputs;

  const obj = tx.serializeToObject() as unknown as SerializableTx & { id?: string };
  const broadcastBody = buildBroadcastBody(obj);
  return { txId: obj.id ?? "", broadcastBody, feeSompi: fee, inputCount: req.escrows.length };
}
// end of signer.ts
