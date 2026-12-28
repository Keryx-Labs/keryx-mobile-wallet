// @vitest-environment node
//
// First Contact rules around its gate: request price, prompt parts, compressed answers, network fee.
// Prices are checked against keryx-node `inference_price_h19` test vectors.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";

// @ts-ignore
import * as kaspa from "../src/sdk/kaspa.js";
import { MobileWallet, type AiRequestParams } from "../src/mobile/wallet/mobileWallet";
import { HybridProvider, signSpend, signConsolidate, type BroadcastTx, type Utxo } from "../src/mobile/chain";
import { modelsAt } from "../src/mobile/ai/models";
import { KRX_RATE_INITIAL, minimumTxFeeSompi, requestPriceH19, transactionFeeSompi } from "../src/mobile/ai/lineup";
import { answerCapFor, priceAtRate, promptBudgetFor, promptTokensFor, totalOf } from "../src/mobile/ai/pricing";
import { quoteChatPrompt, buildChatPrompt } from "../src/mobile/ai/prompt";
import { encodeDecisionRequest, parseOptions } from "../src/mobile/ai/decision";
import { bytesToHex, compressBytes, hexToBytes } from "../src/mobile/ai/privateInference";
import { tokenEstimate } from "../src/mobile/ai/tokenEstimate";
import { openAnswers } from "../src/mobile/ai/answers";
import { minerKey, sealAnswer } from "./_minerSeal";

const GATE = 189_350_000n;
const TXID = "9a".repeat(32);
const MINER = minerKey(4);
const models = modelsAt(GATE);
const [KEV] = models;
const GEMMA = models[2];
const DEEPSEEK = models[8];

beforeAll(async () => {
  const map = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  };
  const here = dirname(fileURLToPath(import.meta.url));
  await kaspa.default({ module_or_path: readFileSync(resolve(here, "../src/sdk/kaspa_bg.wasm")) });
});

const memStore = () => {
  const m = new Map<string, string>();
  return {
    hardwareBacked: false,
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
    remove: async (k: string) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
};

let nonce = 0;
function utxo(address: string, sompi: bigint): Utxo {
  const spk = kaspa.payToAddressScript(address);
  return {
    address, transactionId: (++nonce).toString(16).padStart(64, "b"), index: 0, amountSompi: sompi,
    scriptVersion: spk.version, scriptPublicKey: spk.script as string, blockDaaScore: 1000n, isCoinbase: false,
  };
}

/** A wallet over a simulated gateway at height `daa`. */
async function walletAt(daa: bigint, coins: bigint[], over: Record<string, unknown> = {}) {
  const sent: BroadcastTx[] = [];
  const chain: any = {
    kind: "rest",
    utxos: [] as Utxo[],
    getInfo: async () => ({ network: "keryx-mainnet", lastDaaScore: daa }),
    getUtxos: async (a: string) => chain.utxos.filter((u: Utxo) => u.address === a),
    getAiProviders: async () => ({ virtualDaaScore: daa, cohort: modelsAt(daa).map((m) => ({ escrowPubkey: MINER.pubHex, modelId: m.id, tier: m.tierIndex })), window: [] }),
    getKrxRate: async () => ({ active: true, rate: KRX_RATE_INITIAL }),
    broadcast: async (tx: BroadcastTx) => (sent.push(tx), { ok: true, transactionId: TXID }),
    ...over,
  };
  const w = new MobileWallet(chain, memStore(), { scanWindow: 2 });
  await w.createOrImport("pw", w.newMnemonic());
  chain.utxos = coins.map((c) => utxo(w.receiveAddress!, c));
  return { w, sent, chain };
}

const spentBy = (tx: BroadcastTx, utxos: Utxo[]) =>
  tx.inputs.reduce((n, i) => n + utxos.find((u) => u.transactionId === i.transaction_id)!.amountSompi, 0n) - tx.outputs[0].amount;

describe("price of a First Contact request", () => {
  it("matches the node", () => {
    expect(requestPriceH19(DEEPSEEK.spec, 0, 62_500, 256, KRX_RATE_INITIAL)).toEqual({ reward: 379_160_526, fee: 42_128_948 });
    expect(requestPriceH19(KEV.spec, 0, 1_001, 0, 10_000_000_000)).toEqual({ reward: 450, fee: 51 });
    // The sealed size counts for at least a token every four bytes.
    expect(requestPriceH19(GEMMA.spec, 40_000, 0, 0, KRX_RATE_INITIAL)).toEqual(requestPriceH19(GEMMA.spec, 0, 10_000, 0, KRX_RATE_INITIAL));
  });

  it("charges the flat price before the gate and the quoted one after", async () => {
    const before = await walletAt(GATE - 1n, [100_000_000_000n]);
    const old = modelsAt(GATE - 1n)[2];
    const base = { modelId: old.id, prompt: "What is Keryx?", rewardSompi: old.flatRewardSompi };
    const r0 = await before.w.submitAiRequest("", { ...base, maxTokens: answerCapFor(false) });
    expect(r0.costSompi).toBe(180_000_000n);
    expect(spentBy(before.sent[0], before.chain.utxos)).toBe(180_000_000n);
    expect(hexToBytes(before.sent[0].payload)[56]).toBe(1);

    const after = await walletAt(GATE, [100_000_000_000n]);
    const args = { draft: "What is a DAG?", history: [], budgetBytes: promptBudgetFor(GEMMA, true), webMode: "off" as const, now: new Date(0) };
    const q = quoteChatPrompt(args);
    const built = await buildChatPrompt({ ...args, facts: {} as any, providers: null });
    expect(new TextEncoder().encode(built.prompt).length).toBe(q.bytes);
    const shown = totalOf(priceAtRate(GEMMA, q.bytes, Math.max(1_000, q.tokens), 4_096, KRX_RATE_INITIAL));
    const r1 = await after.w.submitAiRequest("", { modelId: GEMMA.id, prompt: built.prompt, maxTokens: 4_096, rewardSompi: 1n, shownCostSompi: shown });
    expect(r1.costSompi).toBe(shown);
    expect(spentBy(after.sent[0], after.chain.utxos)).toBe(shown);
    const payload = hexToBytes(after.sent[0].payload);
    expect(payload[56]).toBe(2); // sized envelope
    expect(new DataView(payload.buffer).getBigUint64(36, true)).toBe(after.sent[0].outputs[1].amount);
  });

  it("quotes a question about Keryx for at least what its facts weigh", async () => {
    const info = {
      network: "keryx-mainnet", last_daa_score: 189_400_000, total_blocks: 189_400_000, total_txs: 214_867_313, hashrate_hps: 7.7e8,
      total_supply_krx: 975_123_456, circulating_supply_krx: 656_123_456, block_reward_krx: 4.89, max_supply_krx: 7_123_456_789,
      mined_pct: 9.83, burned_krx: 319_000_123, total_escrow_krx: 17_123_456, total_real_inferences: 12_476,
    };
    const market = { price_usd: 0.000385, market_cap_usd: 303_123, volume_24h_usd: 4_631, change_24h_pct: -2.6 };
    const facts: any = { info: async () => info, market: async () => market };
    const args = { draft: "How is the Keryx supply emitted?", history: [], budgetBytes: promptBudgetFor(GEMMA, true), webMode: "off" as const };
    const built = await buildChatPrompt({ ...args, facts, providers: { cohort: [], window: [] } });
    expect(built.factsBytes).toBeGreaterThan(5_000);
    expect(quoteChatPrompt(args).tokens).toBeGreaterThanOrEqual(tokenEstimate(built.prompt));
  });

  it("asks before paying more than shown, and refuses without a rate", async () => {
    const { w, sent, chain } = await walletAt(GATE, [100_000_000_000n]);
    const params: AiRequestParams = { modelId: GEMMA.id, prompt: "Hi", maxTokens: 4_096, rewardSompi: 1n, shownCostSompi: 1n };
    const asked: bigint[] = [];
    await expect(w.submitAiRequest("", { ...params, confirmCost: (c) => (asked.push(c), false) })).rejects.toThrow("Nothing has been sent.");
    expect(asked).toHaveLength(1);
    chain.getKrxRate = async () => ({ active: false, rate: 0 });
    await expect(w.submitAiRequest("", params)).rejects.toThrow(/no KRX rate/);
    expect(sent).toHaveLength(0);
  });

  it("sends an earlier model's conversation to its successor, and refuses a retired one", async () => {
    const { w, sent } = await walletAt(GATE, [100_000_000_000n]);
    const old = modelsAt(GATE - 1n);
    await w.submitAiRequest("", { modelId: old[2].id, prompt: "Hi", maxTokens: 4_096, rewardSompi: 1n });
    expect(sent[0].payload.slice(0, 64)).toBe(GEMMA.id);
    await expect(w.submitAiRequest("", { modelId: old[4].id, prompt: "Hi", maxTokens: 4_096, rewardSompi: 1n })).rejects.toThrow(/no longer served/);
  });

  it("cuts older exchanges when even the compressed prompt is too large", async () => {
    const { w, sent } = await walletAt(GATE, [100_000_000_000n]);
    const noise = (n: number) => Array.from({ length: n }, (_, i) => sha256(new Uint8Array([i, i >> 8, n & 255]))).map(bytesToHex).join("");
    const ratios: number[] = [];
    await w.submitAiRequest("", {
      modelId: GEMMA.id, prompt: noise(4_200), maxTokens: 4_096, rewardSompi: 1n,
      shrink: (r) => (ratios.push(r), noise(1_000)),
    });
    expect(ratios).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.length / 2).toBeLessThanOrEqual(131_072);
  });
});

describe("request sent in parts", () => {
  const decisionOf = (chars: number) => {
    let seed = 7;
    const numbers = Array.from({ length: 60_000 }, () => (seed = (seed * 48_271) % 2_147_483_647)).join(" ");
    return encodeDecisionRequest({ kind: "yesno", state: numbers.slice(0, chars), instructions: "Is this fine?", options: parseOptions("yesno", "") });
  };
  // Many small coins leave less room in the request itself.
  const coins = Array.from({ length: 79 }, () => 2_000_000n);

  it("sends every part, feeless, bound to the request and matching its hash list", async () => {
    // Past the room of the request once compressed, under the limit of the parts.
    const decision = decisionOf(Math.floor((330_000 * 128_000) / (await compressBytes(decisionOf(330_000))).length));
    const packed = await compressBytes(decision);
    const { w, sent, chain } = await walletAt(GATE, coins);
    const order: string[] = [];
    const r = await w.submitAiRequest("", {
      modelId: KEV.id, prompt: decision, maxTokens: 0, rewardSompi: 1n, onBroadcast: () => order.push(`saved after ${sent.length}`),
    });
    expect(r.error).toBeUndefined();
    expect(order).toEqual(["saved after 1"]);
    const [request, ...parts] = sent;
    expect(request.inputs.length).toBeGreaterThan(30);
    expect(hexToBytes(request.payload)[56]).toBe(3); // split envelope
    expect(parts).toHaveLength(Math.ceil((packed.length + 16) / 32_768));
    parts.forEach((p, i) => {
      expect(p.subnetwork_id).toBe("07" + "00".repeat(19));
      expect([p.inputs.length, p.outputs.length]).toEqual([0, 0]);
      expect(p.payload.slice(0, 66)).toBe(TXID + i.toString(16).padStart(2, "0"));
      expect(request.payload).toContain(bytesToHex(sha256(hexToBytes(p.payload.slice(66)))));
    });
    const price = totalOf(priceAtRate(KEV, packed.length, promptTokensFor(KEV, decision, 0), 0, KRX_RATE_INITIAL));
    expect(r.costSompi).toBe(price);
    expect(spentBy(request, chain.utxos)).toBe(price);

    // A refused part is retried, then reported; the request itself is already saved.
    const again = await walletAt(GATE, coins);
    let tries = 0;
    again.chain.broadcast = async (tx: BroadcastTx) => (tx.inputs.length ? { ok: true, transactionId: TXID } : (tries++, { ok: false, error: "nope" }));
    const failed = await again.w.submitAiRequest("", { modelId: KEV.id, prompt: decision, maxTokens: 0, rewardSompi: 1n });
    expect(tries).toBe(3);
    expect(failed.error).toMatch(/^Part 1 of 4 .*nope/);
  });

  it("sends parts through the gateway, like the request", async () => {
    const seen: string[] = [];
    const rest: any = { kind: "rest", broadcast: async (t: BroadcastTx) => (seen.push(t.subnetwork_id), { ok: true }) };
    const h = new HybridProvider(rest, [{ url: "wss://unused.invalid:1", networkId: "mainnet" }]);
    await h.broadcast({ version: 0, inputs: [], outputs: [], lock_time: 0n, subnetwork_id: "07" + "00".repeat(19), gas: 0n, payload: "" });
    expect(seen).toHaveLength(1);
    expect(h.status().lastError).toBeNull();
  });
});

describe("compressed answers", () => {
  it("are inflated, and a decision without its question is reported", async () => {
    const { w, sent } = await walletAt(GATE, [100_000_000_000n]);
    const r = await w.submitAiRequest("", { modelId: GEMMA.id, prompt: "Hi", maxTokens: 4_096, rewardSompi: 1n });
    const long = "A long answer about block graphs. ".repeat(400);
    const seal = (text: string | Uint8Array) => ({
      responderPubkey: MINER.pubHex, daaScore: GATE,
      bodyHex: sealAnswer({ schedule: 2, requestSecret: hexToBytes(r.secretHex), requestTxId: TXID, requestPayloadHex: sent[0].payload, miner: MINER, text }),
    });
    const packed = await compressBytes(new TextEncoder().encode(long));
    expect(packed.length).toBeLessThan(long.length / 10);
    const { opened } = await openAnswers(hexToBytes(r.secretHex), TXID, [seal(packed)]);
    expect(opened[0].text).toBe(long);
    const verdict = new Uint8Array(21);
    verdict.set([0x4b, 0x58, 0x44, 0x41, 2]);
    const lost = await openAnswers(hexToBytes(r.secretHex), TXID, [seal(verdict)]);
    expect(lost.opened).toHaveLength(0);
    expect(lost.unreadable).toMatch(/not on this device/);
  });
});

describe("network fee", () => {
  const owner = () => {
    const key = new kaspa.PrivateKey("11".repeat(32));
    return { key: key.toString(), address: key.toKeypair().toAddress("mainnet").toString() as string };
  };

  it("is 0.3 KRX before the gate, 0.003 KRX or the mass after", () => {
    expect(minimumTxFeeSompi("mainnet", null)).toBe(30_000_000n);
    expect(minimumTxFeeSompi("mainnet", GATE - 1n)).toBe(30_000_000n);
    expect(minimumTxFeeSompi("mainnet", GATE)).toBe(300_000n);
    expect(transactionFeeSompi("mainnet", GATE, 1, 2)).toBe(300_000n);
    expect(transactionFeeSompi("mainnet", GATE, 80, 1)).toBe(9_012_000n);
  });

  it("takes only the inputs a send needs after the gate, and never more than the fee shown", () => {
    const { key, address } = owner();
    const utxos = [5n, 4n, 3n].map((k) => utxo(address, k * 100_000_000n));
    const req = { utxos, keys: [key], destinationAddress: address, amountSompi: 200_000_000n, changeAddress: address, networkId: "mainnet" };
    const before = signSpend({ ...req, currentDaaScore: GATE - 1n });
    expect([before.inputCount, before.feeSompi]).toEqual([3, 30_000_000n]);
    const after = signSpend({ ...req, currentDaaScore: GATE });
    expect([after.inputCount, after.feeSompi]).toEqual([1, 300_000n]);
    expect(after.broadcastBody.outputs.map((o) => o.amount)).toEqual([200_000_000n, 299_700_000n]);
    expect(() => signSpend({ ...req, currentDaaScore: GATE - 1n, maxFeeSompi: 300_000n })).toThrow(/fee went up/);
  });

  it("adds a change too small for the node to the fee, only after the gate", () => {
    const { key, address } = owner();
    const base = { utxos: [utxo(address, 1_000_000_000n)], keys: [key], destinationAddress: address, changeAddress: address, networkId: "mainnet" };
    const send = (amountSompi: bigint, currentDaaScore = GATE) => signSpend({ ...base, amountSompi, currentDaaScore });
    const small = send(995_000_000n);
    expect(small.feeSompi).toBe(5_000_000n);
    expect(small.broadcastBody.outputs.map((o) => o.amount)).toEqual([995_000_000n]);
    expect(send(999_700_000n).feeSompi).toBe(300_000n);
    expect(send(987_200_000n).broadcastBody.outputs.map((o) => o.amount)).toEqual([987_200_000n, 12_500_000n]);
    expect(() => send(999_700_001n)).toThrow(/exceeds your balance/);
    expect(send(965_000_000n, GATE - 1n).broadcastBody.outputs).toHaveLength(2);
  });

  it("quotes the fee it then pays, and follows the mass when consolidating", async () => {
    const { w, sent, chain } = await walletAt(GATE, Array.from({ length: 80 }, () => 100_000_000n));
    const fee = await w.quoteSendFee(w.receiveAddress!, 5_000_000_000n);
    expect(fee).toBe(transactionFeeSompi("mainnet", GATE, 51, 2));
    expect((await w.send("", w.receiveAddress!, 5_000_000_000n, 0n, fee)).feeSompi).toBe(fee);
    expect(sent[0].inputs).toHaveLength(51);
    const { key, address } = owner();
    const many = Array.from({ length: 80 }, () => utxo(address, 100_000_000n));
    expect(signConsolidate({ utxos: many, keys: [key], changeAddress: address, networkId: "mainnet", currentDaaScore: GATE }).feeSompi).toBe(9_012_000n);
    expect(chain.utxos).toHaveLength(80);
  });
});
