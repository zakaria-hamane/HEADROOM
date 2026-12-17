/* LLM sizing engine v2 — TypeScript port of the original LLM GPU Planner engine. Pure functions, no DOM.
   Memory in GiB (shown as "GB", as nvidia-smi and most calculators do). Bandwidth GB/s and TFLOPS are decimal.
   Keep the arithmetic in sync with tests/fixtures/original-engine.cjs (see tests/engine.parity.test.ts). */

import { GiB, num, roundUp, STD_RAM } from "./base";
import { expertCacheGiB, replicasPerServer } from "./host";
import type { Companion, Gpu, Model, StackItem } from "./types";

export type { Catalog, Companion, CompanionTask, Gpu, Model, StackItem } from "./types";
export { GiB, num, roundUp, STD_RAM } from "./base";
export { finetuneRam, hostPlan, RAM_SIZES, SSD_SIZES, SSD_SPEEDS, type HostPart, type HostPartKind, type HostPlan, type HostTier } from "./host";
export { MIG_PROFILES, migProfiles, sliceGpu, sliceShare, smallestSlice, type MigProfile } from "./mig";

// ---------- precision tables
export type ComputeClass = "fp16" | "fp8" | "int8" | "fp4";
/** b = bits per weight (incl. scales); c = compute class. What published builds in this format keep in 16-bit:
 *  keep16 = embeddings and LM head; enc16 = the vision encoder; mtp16 = the MTP layer (4-bit builds; FP8 builds
 *  quantize it). mixed = layouts that keep more of some models at higher precision (the first that applies wins). */
export interface WeightFormat {
  l: string;
  b: number;
  c: ComputeClass;
  keep16?: boolean;
  enc16?: boolean;
  mtp16?: boolean;
  mixed?: MixedLayout[];
  gguf?: boolean;
}

/** How published 4-bit builds of some models split precision. on: which models (MoE = routed experts; hybrid = linear-
 *  attention layers; mla = multi-head latent attention). quant: what takes the format, the routed experts only or every
 *  feed-forward weight (routed and shared experts, dense FFN layers). rest: bits for the rest of the decoder (attention,
 *  linear attention, routers). head: the LM head takes the format too. Measured layouts: docs/accuracy-review.md. */
export interface MixedLayout {
  on: "moe" | "hybrid" | "hybridMoe" | "mla";
  quant: "experts" | "ffn";
  rest: number;
  head?: boolean;
}

export const WQ: Record<string, WeightFormat> = {
  fp32: { l: "FP32", b: 32, c: "fp16" },
  bf16: { l: "BF16 / FP16", b: 16, c: "fp16" },
  fp8: { l: "FP8 (W8A8)", b: 8, c: "fp8", keep16: true, enc16: true },
  int8: { l: "INT8 (W8A8 / W8A16)", b: 8, c: "int8", keep16: true, enc16: true },
  // group 128: 4 bits + 16-bit scale and 4-bit zero per 128 weights (hugging-quants Llama 3.1 8B AWQ checkpoint matches exactly).
  // AWQ / GPTQ builds of hybrid MoE models (Qwen3.5 / 3.6, Qwen3-Next) quantize only the routed experts.
  awq: {
    l: "INT4 AWQ / GPTQ", b: 4.156, c: "fp16", keep16: true, enc16: true, mtp16: true,
    mixed: [{ on: "hybridMoe", quant: "experts", rest: 16 }],
  },
  // NVIDIA's builds: hybrid models keep attention and linear attention in FP8 with the LM head in NVFP4 (quant_algo
  // MIXED_PRECISION: Qwen3.6, Qwen3.8, Nemotron 3.5); MLA models keep attention in BF16 (DeepSeek V3, Kimi K2)
  nvfp4: {
    l: "NVFP4", b: 4.5, c: "fp4", keep16: true, enc16: true, mtp16: true,
    mixed: [{ on: "hybrid", quant: "ffn", rest: 8, head: true }, { on: "mla", quant: "ffn", rest: 16 }],
  },
  // MXFP4 checkpoints (gpt-oss, Kimi K3) are released with only the routed experts in MXFP4
  mxfp4: {
    l: "MXFP4", b: 4.25, c: "fp4", keep16: true, enc16: true, mtp16: true,
    mixed: [{ on: "moe", quant: "experts", rest: 16 }],
  },
  q8_0: { l: "GGUF Q8_0", b: 8.5, c: "fp16", gguf: true },
  q6_k: { l: "GGUF Q6_K", b: 6.56, c: "fp16", gguf: true },
  q5_k_m: { l: "GGUF Q5_K_M", b: 5.69, c: "fp16", gguf: true },
  q5_k_s: { l: "GGUF Q5_K_S", b: 5.54, c: "fp16", gguf: true },
  q4_k_m: { l: "GGUF Q4_K_M", b: 4.89, c: "fp16", gguf: true },
  q4_k_s: { l: "GGUF Q4_K_S", b: 4.58, c: "fp16", gguf: true },
  q4_0: { l: "GGUF Q4_0", b: 4.5, c: "fp16", gguf: true },
  iq4_xs: { l: "GGUF IQ4_XS", b: 4.25, c: "fp16", gguf: true },
  q3_k_m: { l: "GGUF Q3_K_M", b: 3.91, c: "fp16", gguf: true },
  iq3_xxs: { l: "GGUF IQ3_XXS", b: 3.06, c: "fp16", gguf: true },
  q2_k: { l: "GGUF Q2_K", b: 3.35, c: "fp16", gguf: true },
  iq2_xxs: { l: "GGUF IQ2_XXS", b: 2.06, c: "fp16", gguf: true },
  iq1_s: { l: "GGUF IQ1_S", b: 1.56, c: "fp16", gguf: true },
};

export interface KvFormat {
  l: string;
  b: number;
}
export const KQ: Record<string, KvFormat> = {
  fp32: { l: "FP32", b: 4 },
  fp16: { l: "FP16 / BF16", b: 2 },
  fp8: { l: "FP8", b: 1 },
  q8_0: { l: "Q8_0 (llama.cpp)", b: 1.0625 },
  q5_1: { l: "Q5_1 (llama.cpp)", b: 0.75 },
  q4_0: { l: "Q4_0 (llama.cpp)", b: 0.5625 },
  fp4: { l: "NVFP4 (TensorRT-LLM)", b: 0.5625 },
};

/** Inference runtimes: GB per GPU for framework / CUDA graphs / multi-GPU buffers; eta = share of peak memory
 *  bandwidth reached while writing; mfu = share of peak compute reached while reading prompts. */
export interface RuntimeEngine {
  l: string;
  ovh: [number, number];
  fw: number;
  graphs: number;
  comm: number;
  eta: number;
  mfu: number;
  kv: string[];
  paged: boolean;
}
export const ENGINES: Record<string, RuntimeEngine> = {
  vllm: { l: "vLLM", ovh: [0.8, 0.012], fw: 0.75, graphs: 0.6, comm: 0.8, eta: 0.55, mfu: 0.5, kv: ["fp16", "fp8", "fp32"], paged: true },
  sglang: { l: "SGLang", ovh: [0.7, 0.01], fw: 0.75, graphs: 0.6, comm: 0.8, eta: 0.58, mfu: 0.52, kv: ["fp16", "fp8", "fp32"], paged: true },
  trtllm: { l: "TensorRT-LLM", ovh: [0.5, 0.008], fw: 0.6, graphs: 0.4, comm: 0.8, eta: 0.62, mfu: 0.58, kv: ["fp16", "fp8", "fp4", "fp32"], paged: true },
  llamacpp: { l: "llama.cpp / Ollama", ovh: [1.5, 0.03], fw: 0.35, graphs: 0.15, comm: 0.3, eta: 0.5, mfu: 0.35, kv: ["fp16", "q8_0", "q5_1", "q4_0", "fp32"], paged: false },
  exllama: { l: "ExLlamaV3", ovh: [1.0, 0.02], fw: 0.4, graphs: 0.1, comm: 0.3, eta: 0.55, mfu: 0.4, kv: ["fp16", "q8_0", "q4_0"], paged: true },
  mlx: { l: "MLX (Apple)", ovh: [1.5, 0.03], fw: 0.3, graphs: 0, comm: 0, eta: 0.6, mfu: 0.4, kv: ["fp16", "q8_0", "q4_0"], paged: false },
  hf: { l: "HF Transformers", ovh: [5, 0.12], fw: 1.0, graphs: 0, comm: 0.5, eta: 0.3, mfu: 0.35, kv: ["fp16", "fp8", "fp32"], paged: false },
  // colibri (github.com/JustVugg/colibri): MoE experts tiered over GPU, RAM and NVMe. eta and the cost a layer are its own
  // fitted CUDA figures (c/model_fit.py: GPU_EFF 0.72, 0.035-0.08 ms a layer); see tests/engine.calibration.test.ts.
  colibri: { l: "colibri (MoE expert tiers)", ovh: [0.5, 0.05], fw: 0.3, graphs: 0, comm: 0.3, eta: 0.72, mfu: 0.15, kv: ["fp16", "fp32"], paged: false },
};

/** Share of an NVMe drive's rated read speed that expert reads reach: experts are scattered reads of a few MB, not one
 *  long file (colibri measured 2-6.4 GB/s on 7 GB/s drives). */
export const NVME_EXPERT_EFF = 0.4;

/** ms a decode step spends handing one layer's tokens from the GPU to the CPU's experts and back (copies, sync, the
 *  CPU threads waking). Fitted to colibri's Qwen3.6-35B-A3B on an RTX 3070 with every expert in RAM: 30 tok/s where
 *  bandwidth alone gives ~60. */
export const EXPERT_HANDOFF_MS = 0.4;

/** Share of the expert picks a tier holding `share` of the experts answers. With `hot`, the most-used experts sit in the
 *  faster tier (colibri's learned hot set); routing is skewed, and a square root fits colibri's streamed runs
 *  (c/model_fit.py). Without it (whole layers moved, llama.cpp --n-cpu-moe) a tier answers exactly its share. */
export function expertHit(share: number, hot: boolean): number {
  if (share >= 1) return 1;
  if (share <= 0) return 0;
  return hot ? Math.sqrt(share) : share;
}

export interface Network {
  l: string;
  bw: number;
  lat: number;
}
export const NETS: Record<string, Network> = {
  ib800: { l: "InfiniBand XDR / 800G per GPU", bw: 100, lat: 4e-6 },
  ib400: { l: "InfiniBand NDR / 400G per GPU", bw: 50, lat: 5e-6 },
  ib200: { l: "InfiniBand HDR / 200G per GPU", bw: 25, lat: 6e-6 },
  eth400: { l: "Ethernet RoCE 400G per GPU", bw: 50, lat: 8e-6 },
  eth100: { l: "Ethernet 100G per node", bw: 12.5, lat: 15e-6 },
};

export const HOSTS: Record<string, { l: string; bw: number }> = {
  dual24: { l: "2 CPUs · 24 ch DDR5-5600", bw: 1075 },
  dual16: { l: "2 CPUs · 16 ch DDR5-4800", bw: 614 },
  single12: { l: "1 CPU · 12 ch DDR5-5600", bw: 538 },
  single8: { l: "1 CPU · 8 ch DDR5-4800", bw: 307 },
  desktop: { l: "Desktop · 2 ch DDR5-6000", bw: 96 },
};

export const PCIE: Record<number, number> = { 3: 12, 4: 25, 5: 50, 6: 100 };
export const STD_CPU = [8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512];

/** Bytes per trainable parameter for optimizer states (incl. FP32 master copy where the scheme keeps one). */
export interface Optimizer {
  l: string;
  mixed: number;
  fp32: number;
  pure: number;
  paged?: boolean;
}
export const OPTIM: Record<string, Optimizer> = {
  adamw: { l: "AdamW", mixed: 12, fp32: 8, pure: 4 },
  adamw8: { l: "AdamW 8-bit", mixed: 6, fp32: 2, pure: 2 },
  paged8: { l: "Paged AdamW 8-bit", mixed: 6, fp32: 2, pure: 2, paged: true },
  lion: { l: "Lion", mixed: 8, fp32: 4, pure: 2 },
  adafactor: { l: "Adafactor", mixed: 4.1, fp32: 0.1, pure: 0.1 },
  sgd: { l: "SGD + momentum", mixed: 8, fp32: 4, pure: 2 },
};

/** Settings the engine reads. The planner state is a superset of this. */
export interface OffloadSettings {
  on?: boolean;
  by?: "layers" | "pct" | string;
  layers?: number;
  pct?: number;
  kv?: boolean;
  target?: "ram" | "nvme" | string;
  exec?: "cpu" | "pcie" | string;
  /** MoE expert tiers (colibri): only routed experts leave the GPU, and a token reads only the experts it picks. */
  experts?: boolean;
  /** With experts on NVMe: GB of RAM that caches experts between the GPU and the drive. null / unset: the RAM the plan
   *  leaves free when its size is set (ramGB), else 32 GB. */
  cacheGB?: number | null;
}
export interface EngineSettings {
  wq?: string;
  kvq?: string;
  engine?: string;
  hw?: "single" | "cluster" | string;
  n?: number;
  nodes?: number;
  perNode?: number;
  tp?: number;
  pp?: number;
  net?: string;
  users?: number;
  batch?: number;
  seq?: number;
  out?: number;
  prefix?: number;
  /** agent workflow: LLM calls per question in a chain, tokens each earlier agent writes, tool time between calls (ms) */
  agentSteps?: number;
  stepOut?: number;
  toolMs?: number;
  offload?: OffloadSettings;
  host?: string;
  /** RAM of each server in GB, and its SSD in decimal GB (null: sized to the plan); the share of both to fill */
  ramGB?: number | null;
  ssdGB?: number | null;
  hostUsable?: number;
  /** GiB of RAM the RAG & agent models on the CPU take */
  cpuRam?: number;
  /** GB of SSD for the system, containers and the app */
  appSsd?: number;
  usable?: number;
  eta?: number | null;
  mfu?: number | null;
  burst?: number;
  chunk?: number;
  graphs?: boolean;
  graphsGB?: number;
  fw?: number;
  commGB?: number;
  comm?: boolean;
  kvMode?: string;
  swa?: boolean;
  keep16?: boolean;
  prec?: string;
  other?: number;
  ramEff?: number;
  cpuTflops?: number;
  nvme?: number;
  overheadMs?: number;
  price?: number | null;
  kwh?: number;
  util?: number;
  powerLoad?: number;
  hostOverhead?: number;
  coresPerGpu?: number;
  appCores?: number;
  offCores?: number;
  appRam?: number;
  // fine-tuning
  method?: "full" | "lora" | "qlora" | string;
  ftPrec?: "mixed" | "pure" | "fp32" | string;
  optim?: string;
  loraR?: number;
  loraTargets?: "attn" | "all" | string;
  ftBatch?: number;
  ftSeq?: number;
  gradAccum?: number;
  zero?: "none" | "zero1" | "zero2" | "zero3" | string;
  samples?: number;
  tokPerSample?: number;
  epochs?: number;
  ckpt?: boolean;
  flash?: boolean;
  fused?: boolean;
  packing?: boolean;
  dynPad?: boolean;
  pure16?: boolean;
  ftMfu?: number | null;
  ftOffOn?: boolean;
  ftOff?: { optim?: boolean; grads?: boolean; weights?: boolean; act?: boolean };
}

// ---------- helpers
/** `x | 0` semantics of the original (ToInt32 coercion). */
function int(x: unknown): number {
  return Number(x) | 0;
}

export type NormModel = Omit<
  Model,
  "layers" | "hidden" | "heads" | "kvHeads" | "headDim" | "ffn" | "vocab" | "activeParams" | "maxCtx" | "embedParams" | "hostParams" | "tied" | "encoderParams" | "mtpParams"
> & {
  layers: number;
  hidden: number;
  heads: number;
  kvHeads: number;
  headDim: number;
  ffn: number;
  vocab: number;
  params: number;
  activeParams: number;
  maxCtx: number;
  embedParams: number;
  hostParams: number;
  tied: boolean;
  encoderParams: number;
  mtpParams: number;
  linearN: number;
  linearStateMB: number;
  linearKind?: string;
};

export function normModel(m: Model): NormModel {
  const o = Object.assign({}, m) as unknown as NormModel;
  o.layers = num(o.layers, 32);
  o.hidden = num(o.hidden, 4096);
  o.heads = num(o.heads, 32);
  o.kvHeads = num(o.kvHeads, o.heads);
  o.headDim = num(o.headDim, o.hidden / o.heads);
  o.ffn = num(o.ffn, o.hidden * 4);
  o.vocab = num(o.vocab, 32000);
  o.params = num(o.params, 7);
  // Lookup tables the runtimes keep in host RAM (Qwen4 n-gram embeddings, DeepSeek Engram): from here on `params`
  // is what the GPUs hold, and the tables only count towards the server's RAM.
  o.hostParams = Math.min(Math.max(0, num(o.hostParams, 0)), o.params * 0.99);
  o.params -= o.hostParams;
  o.activeParams = num(o.activeParams, o.params);
  o.maxCtx = num(o.maxCtx, 131072);
  o.tied = !!o.tied;
  // Total embedding parameters: input table + LM head (one shared matrix when tied), as the catalog stores them.
  o.embedParams = num(o.embedParams, (o.vocab * o.hidden * (o.tied ? 1 : 2)) / 1e9);
  o.encoderParams = num(o.encoderParams, 0);
  o.mtpParams = num(o.mtpParams, 0);
  const ll = o.linearLayers;
  if (ll && typeof ll === "object") {
    o.linearN = num(ll.layers, 0);
    o.linearStateMB = num(ll.stateMB, 0);
    o.linearKind = ll.kind || "linear";
  } else {
    o.linearN = num(ll, 0);
    o.linearStateMB = num(o.linearStateMB, 0);
  }
  return o;
}

/** Billions of parameters held in routed experts. */
export function expertParams(m: NormModel): number {
  if (!m.moe || !m.moe.experts) return 0;
  const ffn = num(m.moe.expertFfn, m.ffn),
    moeLayers = m.layers - num(m.moe.denseLayers, 0);
  return Math.min(m.params * 0.985, (moeLayers * m.moe.experts * 3 * m.hidden * ffn) / 1e9);
}

/** Billions of parameters in feed-forward weights (gate, up, down): routed and shared experts, and dense FFN layers. */
export function ffnParams(m: NormModel): number {
  const moe = m.moe && m.moe.experts ? m.moe : null;
  const dense = moe ? num(moe.denseLayers, 0) : m.layers,
    shared = moe ? (m.layers - dense) * num(moe.shared, 0) * 3 * m.hidden * num(moe.sharedFfn, num(moe.expertFfn, m.ffn)) : 0;
  return expertParams(m) + (shared + dense * 3 * m.hidden * m.ffn) / 1e9;
}

/** The layout of the published builds of `m` in format q, when they keep more than the embeddings at higher precision. */
export function mixedLayout(m: NormModel, q: { mixed?: MixedLayout[] }): MixedLayout | null {
  if (!q.mixed) return null;
  const moe = expertParams(m) > 0,
    hybrid = m.linearN > 0,
    kind = { moe, hybrid, hybridMoe: moe && hybrid, mla: !!(m.mla && m.mla.kvLoraRank) };
  return q.mixed.find((x) => kind[x.on]) || null;
}

export type WeightBits = Pick<WeightFormat, "b" | "keep16" | "enc16" | "mtp16" | "mixed">;
export interface WeightPart {
  part: string;
  /** billions of parameters */
  params: number;
  bits: number;
}
export interface WeightParts {
  /** GiB */
  total: number;
  /** GiB in routed experts */
  experts: number;
  /** GiB loaded but not read while writing text: vision encoder and MTP layer */
  idle: number;
  parts: WeightPart[];
}

/** Weight memory by part, as published checkpoints in format q store it. keep16 off: every weight in the format. */
export function weightParts(m: NormModel, q: WeightBits, keep16: boolean): WeightParts {
  const b = q.b,
    hi = keep16 && !!q.keep16,
    emb = Math.min(m.params, m.embedParams),
    body0 = Math.max(0, m.params - emb),
    eb = hi ? 16 : b;
  const enc = Math.min(m.encoderParams, body0),
    mtp = Math.min(m.mtpParams, body0 - enc),
    body = body0 - enc - mtp,
    encBits = hi && q.enc16 ? 16 : b,
    mtpBits = hi && q.mtp16 ? 16 : b;
  const lay = hi ? mixedLayout(m, q) : null,
    inFormat = lay ? Math.min(body, lay.quant === "experts" ? expertParams(m) : ffnParams(m)) : body,
    rest = body - inFormat,
    head = lay && lay.head && !m.tied ? emb / 2 : 0;
  // the original formula (every non-embedding weight in the format) plus what the published builds keep differently
  const delta = enc * (encBits - b) + mtp * (mtpBits - b) + (lay ? rest * (lay.rest - b) : 0) + head * (b - eb);
  const gib = (billions: number) => (billions * 1e9) / 8 / GiB;
  const parts: WeightPart[] = [
    { part: lay ? (lay.quant === "experts" ? "routed experts" : "feed-forward") : "weights", params: inFormat, bits: b },
    { part: "attention and the rest", params: lay ? rest : 0, bits: lay ? lay.rest : b },
    { part: head ? "embeddings" : "embeddings and LM head", params: emb - head, bits: eb },
    { part: "LM head", params: head, bits: b },
    { part: "vision encoder", params: enc, bits: encBits },
    { part: "MTP layer", params: mtp, bits: mtpBits },
  ].filter((p) => p.params > 0);
  return {
    total: gib(body0 * b + emb * eb + delta),
    experts: gib(Math.min(expertParams(m), body) * b),
    idle: gib(enc * encBits + mtp * mtpBits),
    parts,
  };
}

export function weightsGiB(m: NormModel, q: WeightBits, keep16: boolean): number {
  return weightParts(m, q, keep16).total;
}

function embBits(q: { b: number; keep16?: boolean }, keep16: boolean): number {
  return keep16 && q.keep16 ? 16 : q.b;
}

/** Billions of parameters only looked up, never multiplied: the input embedding table of an untied model.
 *  (A tied table is also the LM head, so it is read and multiplied every step.) */
export function lookupParams(m: NormModel): number {
  return m.tied ? 0 : Math.min(m.params, m.embedParams) / 2;
}

/** Parameters that cost 2 FLOPs per token: active parameters minus the input lookup table. */
function matmulParams(m: NormModel): number {
  return Math.max(0, m.activeParams - lookupParams(m));
}

function attnLayers(m: NormModel): number {
  return Math.max(0, m.layers - num(m.linearN, 0));
}

export interface KvPart {
  kind: string;
  layers: number;
  kvh: number;
  hd: number;
  kv: number;
  tokens: number;
  rep: number;
  bytes: number;
}
export interface KvSeq {
  parts: KvPart[];
  logical: number;
  stored: number;
  perToken: number;
}

/** KV cache for one sequence holding S tokens. exact = use the special global-layer layout; swa = sliding layers keep only the window. */
export function kvSeq(m: NormModel, S: number, kvB: number, exact: boolean, swa: boolean, tp: number): KvSeq {
  const parts: KvPart[] = [],
    A = attnLayers(m),
    kc = m.kvCompression,
    sh = m.kvSharedLayers || {};
  const push = (p: Omit<KvPart, "bytes">) => parts.push({ ...p, bytes: 0 });
  if (kc && (kc.growingElemsPerToken || kc.documentedBytesPerToken)) {
    if (kc.growingElemsPerToken) {
      push({ kind: "compressed (growing)", layers: 1, kvh: 1, hd: kc.growingElemsPerToken, kv: 1, tokens: S, rep: tp });
      if (kc.windowElemsPerSeq) push({ kind: "compressed (window)", layers: 1, kvh: 1, hd: kc.windowElemsPerSeq, kv: 1, tokens: 1, rep: tp });
    } else push({ kind: "compressed (documented)", layers: 1, kvh: 1, hd: (kc.documentedBytesPerToken as number) / kvB, kv: 1, tokens: S, rep: tp });
  } else if (m.mla && m.mla.kvLoraRank) {
    push({ kind: "MLA latent", layers: A, kvh: 1, hd: m.mla.kvLoraRank + num(m.mla.qkRopeHeadDim, 64), kv: 1, tokens: S, rep: tp });
  } else {
    const sw = m.swa && m.swa.layers ? Math.min(A, m.swa.layers) : 0;
    if (sw && sw - num(sh.sliding, 0) > 0)
      push({
        kind: "sliding-window",
        layers: sw - num(sh.sliding, 0),
        kvh: m.kvHeads,
        hd: m.headDim,
        kv: 2,
        tokens: swa ? Math.min(S, m.swa!.window as number) : S,
        rep: tp > m.kvHeads ? tp / m.kvHeads : 1,
      });
    const gl = A - sw - num(sh.full, 0);
    if (gl > 0) {
      const g = exact && m.global ? m.global : null,
        kvh = (g && g.kvHeads) || m.kvHeads,
        hd = (g && g.headDim) || m.headDim;
      push({ kind: sw ? "global" : "attention", layers: gl, kvh, hd, kv: g && g.kvShared ? 1 : 2, tokens: S, rep: tp > kvh ? tp / kvh : 1 });
    }
  }
  let logical = 0,
    stored = 0;
  parts.forEach((p) => {
    p.bytes = p.layers * p.kvh * p.hd * p.kv * p.tokens * kvB;
    logical += p.bytes;
    stored += p.bytes * p.rep;
  });
  const state = num(m.linearStateMB, 0) * 1048576;
  return { parts, logical: logical + state, stored: stored + state, perToken: S ? logical / S : 0 };
}

function attnDim(m: NormModel): number {
  return m.mla
    ? (m.heads * (num(m.mla.qkNopeHeadDim, 128) + num(m.mla.qkRopeHeadDim, 64) + num(m.mla.vHeadDim, 128))) / 2
    : m.heads * m.headDim;
}

/** FLOPs for one new token with `ctx` tokens already attended (decode): 2 per multiplied parameter + attention. */
export function decodeFlops(m: NormModel, ctx: number, swa: boolean): number {
  const A = attnLayers(m),
    sw = m.swa && m.swa.layers ? Math.min(A, m.swa.layers) : 0,
    d = attnDim(m);
  const att = 4 * d * ((A - sw) * ctx + sw * (swa && m.swa ? Math.min(ctx, m.swa.window as number) : ctx));
  return 2 * matmulParams(m) * 1e9 + att;
}

/** FLOPs to read a prompt of P new tokens after `pre` cached tokens. */
export function prefillFlops(m: NormModel, P: number, pre: number, swa: boolean): number {
  const A = attnLayers(m),
    sw = m.swa && m.swa.layers ? Math.min(A, m.swa.layers) : 0,
    d = attnDim(m);
  const avg = pre + P / 2,
    win = swa && m.swa ? Math.min(avg, m.swa.window as number) : avg;
  return P * (2 * matmulParams(m) * 1e9 + 4 * d * ((A - sw) * avg + sw * win));
}

/** fabric: "scaleup" = NVLink / Infinity Fabric / ICI inside one domain, "pcie" = GPUs in one server without it, "net" = across servers. */
export interface Link {
  kind: string;
  fabric: "scaleup" | "pcie" | "net";
  bw: number;
  lat: number;
}
function pcieOf(gen: number | null | undefined): number | undefined {
  return gen != null ? PCIE[gen] : undefined;
}
function linkFor(g: Gpu, tp: number, perNode: number, net: string | undefined): Link {
  if (tp <= perNode && num(g.nvlinkGBs, 0) > 0 && tp <= num(g.linkDomain, 1))
    return {
      kind: g.vendor === "AMD" ? "Infinity Fabric" : g.vendor === "Google" ? "ICI" : "NVLink",
      fabric: "scaleup",
      bw: (g.nvlinkGBs as number) / 2,
      lat: 5e-6,
    };
  // NCCL over PCIe P2P measures ≈ 13–15 GB/s at 1 MB on Gen4 x16 (2× L40S), about 60% of the link.
  if (tp <= perNode) return { kind: "PCIe Gen" + (g.pcieGen || 4), fabric: "pcie", bw: (pcieOf(g.pcieGen) || 25) * 0.6, lat: 8e-6 };
  const n = (net && NETS[net]) || NETS.ib400;
  return { kind: n.l, fabric: "net", bw: n.bw, lat: n.lat };
}
/** Host link: PCIe x16, or NVLink-C2C (450 GB/s each way) on Grace superchips. */
function hostLinkGBs(g: Gpu): number {
  return g.pcieGen ? pcieOf(g.pcieGen) || 25 : /^g[bh]\d/.test(g.id || "") ? 450 : 25;
}
/** Fixed latency of one all-reduce over n GPUs.
 *  NVLink-class: one-shot / custom kernels (vLLM, TensorRT-LLM, SGLang) measure ≈ 6–10 µs for decode-sized messages at 2–8 GPUs,
 *  nearly flat in n. PCIe: NCCL P2P ≈ 6–8 µs at 2 GPUs, growing with every extra GPU. Network: ring, 2(n−1) hops. */
export function allReduceLatency(n: number, link: Pick<Link, "fabric" | "lat">): number {
  if (n <= 1) return 0;
  if (link.fabric === "scaleup") return 5e-6 + 0.6e-6 * n;
  if (link.fabric === "pcie") return 8e-6 * (n - 1);
  return 2 * (n - 1) * link.lat;
}
export function allReduce(msg: number, n: number, link: Pick<Link, "fabric" | "bw" | "lat">): number {
  return n > 1 ? (((2 * (n - 1)) / n) * msg) / (link.bw * 1e9) + allReduceLatency(n, link) : 0;
}
/** Share of the 16-bit MFU reached on low-precision tensor cores. NVIDIA NIM: FP8 reads prompts 1.44–1.71× faster than BF16
 *  on H100, not 2×; Blackwell FP4 reaches ≈ 0.3–0.36 of FP4 peak. */
export const LOWP_MFU: Record<ComputeClass, number> = { fp16: 1, fp8: 0.85, int8: 0.85, fp4: 0.7 };

/** Tensor-core class used for the matrix maths. prec: "fp16" | "eight" | "four" forces it; "auto" (default) uses the weight
 *  format's own class when the GPU has tensor cores for it, as vLLM / TensorRT-LLM do for W8A8 and NVFP4 / MXFP4 checkpoints. */
export function computeClass(g: Gpu, c: ComputeClass, prec: string | undefined): ComputeClass {
  if (prec === "eight") {
    if (c === "fp8" && g.fp8) return "fp8";
    if (c === "int8" && g.int8) return "int8";
    if (c === "fp4" && (g.fp8 || g.int8)) return g.fp8 ? "fp8" : "int8";
    return "fp16";
  }
  if (prec === "four") return c === "fp4" && g.fp4 ? "fp4" : "fp16";
  if (prec === "fp16") return "fp16";
  if (c === "fp8" && g.fp8) return "fp8";
  if (c === "int8" && g.int8) return "int8";
  if (c === "fp4" && g.fp4) return "fp4";
  return "fp16";
}
function tflopsOf(g: Gpu, cls: ComputeClass): number {
  return num(cls === "fp16" ? g.fp16 : g[cls], 0);
}

export interface Topology {
  G: number;
  tp: number;
  pp: number;
  dp: number;
  rep: number;
  perNode: number;
  idle: number;
  valid: boolean;
}
export function topology(s: EngineSettings): Topology {
  let G: number, tp: number, pp: number, perNode: number;
  if (s.hw === "cluster") {
    perNode = Math.max(1, int(s.perNode));
    G = Math.max(1, int(s.nodes)) * perNode;
    tp = Math.max(1, int(s.tp));
    pp = Math.max(1, int(s.pp));
  } else {
    perNode = Math.max(1, int(s.n));
    G = perNode;
    tp = G;
    pp = 1;
  }
  const rep = tp * pp,
    dp = Math.max(1, Math.floor(G / rep));
  return { G, tp, pp, dp, rep, perNode, idle: G - dp * rep, valid: rep <= G };
}

// ---------- inference
export function inference(s: EngineSettings, gpu: Gpu, model: Model, nOverride?: number) {
  const m = normModel(model),
    g = gpu,
    q = WQ[s.wq as string] || WQ.bf16,
    kq = KQ[s.kvq as string] || KQ.fp16;
  const expertTiers = expertTiersOn(s, m);
  const engKey = s.engine === "auto" ? autoEngine(s.wq, g, expertsMoved(s, m)) : (s.engine as string),
    E = ENGINES[engKey] || ENGINES.vllm;
  const st = nOverride ? Object.assign({}, s, { hw: "single", n: nOverride }) : s;
  const T = topology(st),
    tp = T.tp,
    pp = T.pp;
  const users = Math.max(1, Math.round(s.users as number)),
    seqs = users * Math.max(1, Math.round(s.batch || 1));
  const Br = Math.ceil(seqs / T.dp);
  const S = Math.max(16, Math.round(s.seq as number)),
    O = Math.min(Math.max(1, Math.round(s.out || 512)), S - 1),
    P = S - O;
  const pre = Math.min(Math.max(0, Math.round(s.prefix || 0)), P);
  const eta = num(s.eta, E.eta),
    mfu = num(s.mfu, E.mfu);
  const wp = weightParts(m, q, s.keep16 !== false),
    W = wp.total;
  const Ep = expertParams(m),
    expFrac = m.params ? Ep / m.params : 0;
  const kv = kvSeq(m, S, kq.b, s.kvMode === "exact", s.swa !== false, tp);
  const kvUserGpu = kv.stored / GiB,
    kvUserRam = kv.logical / GiB;
  const prefixShare = pre / S; // share of each sequence's KV that is a shared, cached prefix
  // offloading
  const offS: OffloadSettings = s.offload || {};
  const off = !!(s.offload && s.offload.on),
    L = m.layers;
  const fW = off ? (offS.by === "pct" ? Math.min(1, num(offS.pct, 0) / 100) : Math.min(1, num(offS.layers, 0) / L)) : 0;
  const kvOff = !!(off && offS.kv);
  const KV_off = kvOff ? Br * kvUserRam * (1 - prefixShare) + kvUserRam * prefixShare : 0;
  // lookup tables kept in host RAM by the runtime (n-gram / Engram memory): in the weights' format, at least 8-bit
  // (4-bit builds keep them in FP8)
  const hostGiB = (m.hostParams * 1e9 * Math.min(16, Math.max(8, q.b))) / 8 / GiB;
  // Expert tiers: fW is the share of the routed experts that leaves the GPU (the dense part stays). In RAM, or on NVMe
  // behind a RAM cache of cacheGB. hGpu / hRam / hDisk: the share of expert picks each tier answers.
  // the routed experts' own bytes: they take the format, whatever precision the rest keeps
  const Eall = wp.experts;
  const tiers = expertTiers
    ? (() => {
        const offE = Eall * fW,
          replicas = replicasPerServer(T.dp, Math.max(1, Math.ceil(T.G / T.perNode))),
          ramGiB = offS.target === "nvme" ? Math.min(offE, expertCacheGiB(s, !!g.unified, replicas, KV_off, hostGiB)) : offE,
          diskGiB = offE - ramGiB;
        const fG = 1 - fW,
          fR = Eall > 0 ? ramGiB / Eall : 0,
          fD = Eall > 0 ? diskGiB / Eall : 0,
          hot = offS.by === "pct";
        const hGpu = expertHit(fG, hot),
          hRam = Math.max(0, expertHit(fG + fR, hot) - hGpu);
        return { fG, fR, fD, hGpu, hRam, hDisk: Math.max(0, 1 - hGpu - hRam), ramGiB, diskGiB, hot };
      })()
    : null;
  const W_off = tiers ? Eall * fW : W * fW,
    W_gpu = W - W_off;
  const kvMemPerSeq = kvUserGpu * (1 - prefixShare); // private part
  const KV_gpu = kvOff ? 0 : Br * kvMemPerSeq + kvUserGpu * prefixShare;
  const offBytes = W_off + KV_off;
  // runtime memory for one replica (tp x pp GPUs)
  const nRep = T.rep;
  const fw = num(s.fw, E.fw) * nRep,
    graphs = (s.graphs === false ? 0 : num(s.graphsGB, E.graphs)) * nRep,
    comm = nRep > 1 ? num(s.commGB, E.comm) * nRep : 0;
  const ffnEff = m.moe
    ? num(m.moe.expertFfn, m.ffn) * num(m.moe.active, 2) + num(m.moe.sharedFfn, num(m.moe.expertFfn, m.ffn)) * num(m.moe.shared, 0)
    : m.ffn;
  const chunk = Math.max(256, num(s.chunk, 2048));
  const act = (nRep * (chunk * (6 * m.hidden + (3 * ffnEff) / tp) * 2 + (Br * m.vocab * 4) / tp)) / GiB;
  const other = num(s.other, 0);
  const shared = W_gpu + fw + graphs + comm + act;
  const llm = shared + KV_gpu,
    used = llm + other;
  const memGB = num(g.memGB, 24),
    usableFrac = num(s.usable, 0.9);
  const totalRep = nRep * memGB,
    usablePerGpu = memGB * usableFrac,
    usableRep = nRep * usablePerGpu;
  const ratio = used / usableRep,
    fits = used <= usableRep + 1e-9 && T.valid;
  // compute / bandwidth
  const cls = computeClass(g, q.c, s.prec),
    tfPer = tflopsOf(g, cls),
    TFrep = nRep * tfPer * 1e12;
  // A user-set MFU is taken as is; the runtime default is lowered on 8-bit / 4-bit tensor cores.
  const mfuEff = s.mfu != null && isFinite(s.mfu) ? mfu : mfu * LOWP_MFU[cls];
  const bw = num(g.bwGBs, 500) * 1e9 * eta;
  const swaOn = s.swa !== false;
  const Wexp_gpu = tiers ? Eall * tiers.fG : W > 0 ? W_gpu * (Eall / W) : 0,
    Wdense_gpu = W_gpu - Wexp_gpu;
  // the input embedding table is only looked up, never read in full (with expert tiers it stays on the GPU)
  const lookupGiB = Math.min(Wdense_gpu, ((lookupParams(m) * 1e9 * embBits(q, s.keep16 !== false)) / 8 / GiB) * (tiers ? 1 : 1 - fW));
  // the vision encoder and the MTP layer are loaded but not read while writing text (no speculative decoding)
  const idleGiB = Math.min(Wdense_gpu - lookupGiB, wp.idle * (tiers ? 1 : 1 - fW));
  // per token, a layer picks `active` of `experts`; a tier holding share f that answers share h of the picks has each of
  // its experts picked with probability aPick·h/f, so a step of b tokens touches 1 − (1 − aPick·h/f)^b of the tier
  const aPick = m.moe && m.moe.experts ? Math.min(1, num(m.moe.active, 2) / m.moe.experts) : 1;
  const cover = (f: number, h: number, b: number) => (f > 0 && h > 0 ? 1 - Math.pow(1 - Math.min(1, (aPick * h) / f), Math.max(1, b)) : 0);

  // Agent workflow: each question runs N LLM calls one after another. The first N − 1 agents read their prompt, write
  // oStep tokens (tool calls, hand-offs) and wait toolSec for tools; the last one writes the answer (O tokens).
  // Every call has the same context (S = prompt + its output). N = 1 is plain chat / RAG.
  const N = Math.max(1, Math.min(50, Math.round(num(s.agentSteps, 1))));
  const oStep = N > 1 ? Math.max(1, Math.min(S - 16, Math.round(num(s.stepOut, 256)))) : O;
  const toolSec = N > 1 ? Math.max(0, num(s.toolMs, 0)) / 1000 : 0;
  const Pstep = S - oStep,
    preStep = Math.min(pre, Pstep);
  const Inew = Math.max(0, P - pre),
    InewStep = N > 1 ? Math.max(0, Pstep - preStep) : 0;
  const Fpre = prefillFlops(m, Inew, pre, swaOn),
    FpreStep = N > 1 ? prefillFlops(m, InewStep, preStep, swaOn) : 0;
  const Otask = (N - 1) * oStep + O,
    promptTask = (N - 1) * InewStep + Inew,
    FpreTask = (N - 1) * FpreStep + Fpre;
  const fPre = promptTask > 0 ? FpreTask / promptTask : 0;
  // Writing users sit on average halfway through their output: KV read and attention use the average context.
  const Lavg = Math.max(1, ((N - 1) * oStep * (Pstep + oStep / 2) + O * (P + O / 2)) / Otask);
  const kvAvg = kvSeq(m, Lavg, kq.b, s.kvMode === "exact", swaOn, tp);
  const Fdec = decodeFlops(m, Lavg, swaOn);
  const cpuExec = off && offS.exec !== "pcie" && offBytes > 0;
  const attnShare = 1 - (2 * matmulParams(m) * 1e9) / Fdec;
  // with expert tiers the CPU runs the experts picked from RAM or NVMe (2 FLOPs per active expert weight), plus attention
  // when the KV cache is in RAM
  const Fcpu = !cpuExec
    ? 0
    : tiers
      ? 2 * Ep * aPick * 1e9 * (tiers.hRam + tiers.hDisk) + (kvOff ? attnShare * Fdec : 0)
      : Fdec * ((1 - attnShare) * fW + attnShare * (kvOff ? 1 : fW));
  const link = linkFor(g, tp, T.perNode, s.net);
  const commFor = (tok: number) => (s.comm !== false && tp > 1 ? 2 * m.layers * allReduce((tok / pp) * m.hidden * 2, tp, link) : 0);
  const pl = T.perNode >= tp * pp ? linkFor(g, 2, T.perNode, s.net) : (s.net && NETS[s.net]) || NETS.ib400;
  const p2pFor = (tok: number) => (pp > 1 ? (pp - 1) * (pl.lat + ((tok / pp) * m.hidden * 2) / (pl.bw * 1e9)) : 0);
  let tOff = 0,
    tRam = 0,
    tCpu = 0,
    offBw = 0,
    offBound = "";
  const pcie = hostLinkGBs(g),
    host = (s.host && HOSTS[s.host]) || HOSTS.dual24;
  if (offBytes > 0) {
    if (cpuExec) {
      offBw = offS.target === "nvme" ? num(s.nvme, 7) : host.bw * num(s.ramEff, 0.78);
      tRam = (offBytes * GiB) / (offBw * 1e9);
      tCpu = (Br * Fcpu) / (num(s.cpuTflops, 8) * 1e12);
      tOff = Math.max(tRam, tCpu);
      offBound = tRam >= tCpu ? (offS.target === "nvme" ? "nvme" : "ram") : "cpu";
    } else {
      offBw = Math.min(nRep * pcie, offS.target === "nvme" ? num(s.nvme, 7) : Infinity);
      tOff = (offBytes * GiB) / (offBw * 1e9);
      offBound = offS.target === "nvme" ? "nvme" : "pcie";
    }
  }
  const tOvh = (E.ovh[0] + E.ovh[1] * m.layers * (s.graphs === false && E.graphs ? 3 : 1)) / 1000;
  // offloaded weights are streamed in for every prompt, and offloaded KV written out
  const hostLink = nRep * pcie;
  const nvmeExpert = num(s.nvme, 7) * NVME_EXPERT_EFF;
  const kvWrite = kvOff ? (kvUserRam * (1 - prefixShare) * GiB) / (hostLink * 1e9) : 0;
  const wStream = tiers
    ? (tiers.ramGiB * GiB) / (hostLink * 1e9) + (tiers.diskGiB * GiB) / (Math.min(hostLink, nvmeExpert) * 1e9)
    : W_off > 0
      ? (W_off * GiB) / (Math.min(hostLink, offS.target === "nvme" ? num(s.nvme, 7) : Infinity) * 1e9)
      : 0;
  // Offload time for a step of b tokens. Without expert tiers every offloaded byte is read each step (constant above);
  // with them only the picked experts are read: from RAM (the CPU runs them, or PCIe brings them) and from NVMe.
  const offAt = (b: number) => {
    if (!tiers || offBytes <= 0) return { tOff, tRam, tCpu, tDisk: 0, offBw, offBound, bytesRam: 0, bytesDisk: 0 };
    const bytesRam = Eall * tiers.fR * cover(tiers.fR, tiers.hRam, b) * GiB + KV_off * GiB,
      bytesDisk = Eall * tiers.fD * cover(tiers.fD, tiers.hDisk, b) * GiB;
    if (cpuExec) {
      const bwR = host.bw * num(s.ramEff, 0.78),
        tR = bytesRam / (bwR * 1e9),
        tC = (Math.max(1, b) * Fcpu) / (num(s.cpuTflops, 8) * 1e12),
        tD = bytesDisk / (nvmeExpert * 1e9);
      // every layer with experts off the GPU hands its tokens to the CPU and back
      const moeLayers = Math.max(0, L - num(m.moe && m.moe.denseLayers, 0)),
        splitLayers = tiers.hRam + tiers.hDisk > 0 ? (tiers.hot ? moeLayers : Math.min(moeLayers, Math.round(fW * L))) : 0,
        tHand = (splitLayers * EXPERT_HANDOFF_MS) / 1000;
      const bound = tD > Math.max(tR, tC) ? "nvme" : tR >= tC ? "ram" : "cpu";
      return { tOff: Math.max(tR, tC) + tD + tHand, tRam: tR, tCpu: tC, tDisk: tD, offBw: bwR, offBound: bound, bytesRam, bytesDisk };
    }
    const tR = bytesRam / (hostLink * 1e9),
      tD = bytesDisk / (Math.min(hostLink, nvmeExpert) * 1e9);
    return { tOff: tR + tD, tRam: tR, tCpu: 0, tDisk: tD, offBw: hostLink, offBound: tD > tR ? "nvme" : "pcie", bytesRam, bytesDisk };
  };

  // first token of one LLM call, read alone
  const k = Math.max(1, Math.round(users * num(s.burst, 0.05)));
  const ppEff = pp > 1 ? pp * 0.9 : 1,
    tfPre = tp * tfPer * 1e12 * ppEff * mfuEff;
  const wFloorFor = (I: number) => (Math.ceil(Math.max(1, I) / chunk) * (Wdense_gpu - idleGiB + Wexp_gpu) * GiB) / (tp * bw);
  const prefCommFor = (I: number) =>
    s.comm !== false && tp > 1 ? 2 * m.layers * Math.ceil(Math.max(1, I) / chunk) * allReduce(chunk * m.hidden * 2, tp, link) : 0;
  const tPre = Fpre / tfPre,
    wFloor = wFloorFor(Inew),
    prefComm = prefCommFor(Inew);
  const one = Math.max(tPre, wFloor) + prefComm + kvWrite;
  const ovhS = num(s.overheadMs, 30) / 1000;
  const callTtft1 = one + wStream + ovhS,
    callTtftK = k * one + wStream + ovhS;
  const stepTtft = N > 1 ? Math.max(FpreStep / tfPre, wFloorFor(InewStep)) + prefCommFor(InewStep) + kvWrite + wStream + ovhS : 0;

  // One decode step as a writing user sees it, when each user spends a share f of the question writing: the batch is
  // this user plus the others writing at that moment, (users − 1) × f. With continuous batching (chunked prefill), the
  // other users' next prompts are read inside the same steps: per output token they bring promptTask ÷ Otask tokens.
  const stepAt = (f: number) => {
    const others = Br > 1 ? (Br - 1) * f : 0,
      Bd = 1 + others;
    const touched =
      m.moe && m.moe.experts ? 1 - Math.pow(1 - Math.min(1, num(m.moe.active, 2) / m.moe.experts), Math.max(1, Bd / pp)) : 1;
    const bytesW = (Wdense_gpu - lookupGiB - idleGiB + Wexp_gpu * (tiers ? cover(tiers.fG, tiers.hGpu, Bd / pp) : touched)) * GiB;
    const o = offAt(Bd);
    const bytesKV = kvOff ? 0 : Bd * kvAvg.stored;
    const tMem = (bytesW / tp + bytesKV / (tp * pp)) / bw;
    const promptTok = promptTask > 0 ? (others * promptTask) / Otask : 0;
    const decWork = Bd * (Fdec - Fcpu),
      promptWork = promptTok * fPre;
    const tCompDec = decWork / (TFrep * mfuEff),
      tComp = (decWork + promptWork) / (TFrep * mfuEff);
    const tComm = commFor(Bd + promptTok),
      tP2p = p2pFor(Bd + promptTok);
    const tPromptIO = promptTask > 0 ? ((others * N) / Otask) * (wStream + kvWrite) : 0;
    const tGpu = Math.max(tMem, tComp);
    return {
      touched, bytesW, bytesKV, tMem, tCompDec, tComp, tComm, tP2p, tPromptIO, tGpu, promptTok, o,
      promptShare: decWork + promptWork > 0 ? promptWork / (decWork + promptWork) : 0,
      tStep: tGpu + tComm + tP2p + o.tOff + tOvh + tPromptIO,
      // the same step if no new prompts had to be read (the old "decode only" figure)
      tStepDecode: Math.max(tMem, tCompDec) + commFor(Bd) + p2pFor(Bd) + o.tOff + tOvh,
    };
  };
  // Every user always has a question in flight (Little's law). Users reading a prompt or waiting for tools are not
  // writing: f = writing time ÷ question time, solved by fixed-point iteration.
  const before = (x: { tStep: number }) => (N - 1) * (stepTtft + oStep * x.tStep + toolSec);
  const cycleOf = (x: { tStep: number }) => before(x) + callTtft1 + O * x.tStep;
  let f = 1,
    cur = stepAt(f);
  for (let i = 0; i < 40; i++) {
    const next = (Otask * cur.tStep) / cycleOf(cur);
    if (Math.abs(next - f) <= 1e-12) break;
    f = 0.5 * (f + next);
    cur = stepAt(f);
  }
  const Bd = Br * f; // users writing at once (average, per replica)
  const { touched, bytesW, bytesKV, tMem, tComp, tComm, tP2p, tPromptIO, tGpu, tStep, tStepDecode, promptTok, promptShare } = cur;
  ({ tOff, tRam, tCpu, offBw, offBound } = cur.o);
  const tDisk = cur.o.tDisk;
  // GiB read each step: experts from RAM, experts from NVMe, and the KV cache when it is in RAM too
  const expertTier = tiers ? { ...tiers, bytesRam: Math.max(0, cur.o.bytesRam / GiB - KV_off), bytesDisk: cur.o.bytesDisk / GiB, bytesKV: KV_off } : null;
  const speed = 1 / tStep;
  const bound =
    tOff > tGpu + tComm ? offBound : tComm + tP2p > tGpu ? "comm" : tComp > tMem ? (promptShare >= 0.5 ? "prompts" : "compute") : "bandwidth";
  // first word of the final answer: after the earlier agents' calls and tools
  const ttft1 = before(cur) + callTtft1,
    ttftK = before(cur) + callTtftK;
  const cycle = cycleOf(cur);
  const reqPerSec = seqs / cycle,
    callsPerSec = reqPerSec * N,
    thr = reqPerSec * Otask;
  // capacity
  const totalTF = T.G * tfPer;
  const computeTF = (thr * Fdec + reqPerSec * FpreTask) / 1e12,
    share = computeTF / totalTF;
  const free = usableRep - (shared + other);
  const maxSeqs = kvOff ? Infinity : Math.max(0, Math.floor(free / Math.max(1e-9, kvMemPerSeq) + 1e-9)) * T.dp;
  // money and power
  const price = num(s.price, num(g.priceHr, 0)),
    util = num(s.util, 0.6);
  const power = T.G * num(g.tdpW, g.unified ? 120 : 300) * num(s.powerLoad, 0.8) * (1 + num(s.hostOverhead, 0.15));
  const costHr = T.G * price + (power / 1000) * num(s.kwh, 0.12);
  const tokensHr = thr * 3600 * util;
  // server
  const coresRaw = num(s.coresPerGpu, 6) * T.G + num(s.appCores, 8) + (cpuExec ? num(s.offCores, 18) : 0);
  // experts kept on NVMe never need RAM: only the cache in front of them does
  const onDisk = tiers ? tiers.diskGiB : 0;
  const ramNeed = num(s.appRam, 11) + Math.max(W - onDisk + other, offBytes - onDisk) + hostGiB;
  const warn: string[] = [];
  if (!T.valid) warn.push("TP × PP (" + T.rep + ") is larger than the number of GPUs (" + T.G + ").");
  if (T.idle) warn.push(T.idle + " GPU(s) left idle: total GPUs is not a multiple of TP × PP.");
  if (S > m.maxCtx)
    warn.push("The context (" + S.toLocaleString("en-US") + ") is longer than the model supports (" + m.maxCtx.toLocaleString("en-US") + ").");
  if (tp > 1 && m.heads % tp) warn.push("Tensor parallelism needs the attention heads (" + m.heads + ") to divide by TP (" + tp + ").");
  if (tp > T.perNode) warn.push("TP spans several nodes: every layer waits for the network. Keep TP inside a node and use PP across nodes.");
  if (tp > 1 && link.kind.indexOf("PCIe") === 0) warn.push("No NVLink between these " + tp + " GPUs: tensor-parallel traffic crosses PCIe (counted).");
  if (E.kv.indexOf(s.kvq as string) < 0) warn.push(E.l + " does not offer a " + kq.l + " KV cache.");
  if (q.gguf && ["vllm", "sglang", "trtllm"].indexOf(engKey) >= 0) warn.push("GGUF formats run best in llama.cpp / Ollama; " + E.l + " support is limited.");
  if (s.prec === "eight" && q.c !== "fp8" && q.c !== "int8" && q.c !== "fp4") warn.push("8-bit compute needs FP8 / INT8 weights and activations (W8A8).");
  if (q.c === "fp4" && !g.fp4) warn.push((g.name || "This GPU") + " has no FP4 tensor cores: the weights are unpacked to 16-bit for compute.");
  if (q.c === "fp8" && !g.fp8) warn.push((g.name || "This GPU") + " has no FP8 tensor cores: FP8 runs as weight-only (W8A16) here.");
  if (off && offS.target === "nvme" && kvOff) warn.push("KV cache on NVMe is far too slow for interactive use.");
  if (kv.parts.some((p) => p.rep > 1)) warn.push("More GPUs than KV heads on some layers: their KV cache is copied on several GPUs (counted).");
  if (g.unified) warn.push('Unified memory: part of it is used by the OS and apps; lower "usable memory" if needed.');
  if (engKey === "colibri" && (q.c === "fp8" || s.wq === "nvfp4"))
    warn.push("colibri reads GGUF files and its own int4 / int8 containers: convert FP8 / NVFP4 checkpoints first.");
  if (engKey === "colibri" && !(m.moe && m.moe.experts)) warn.push("colibri is built for MoE models; a dense model gets no expert tiers.");
  if (engKey === "colibri" && users > 4)
    warn.push("colibri's speeds are measured with one user. For " + users + " users at once, treat them as optimistic: serving runtimes like vLLM batch many users better.");
  return {
    engine: engKey, E, T, model: m, gpu: g, q, kq, users, seqs, Br, S, O, P, pre,
    W, wParts: wp.parts, W_gpu, W_off, fW, Ep, expFrac, touched, kv, kvUserGpu, kvUserRam,
    kvOff, KV_gpu, KV_off, offBytes, fw, graphs, comm, act, other,
    shared, llm, used, totalRep, total: T.G * memGB, usablePerGpu, usableRep,
    ratio, fits, eta, mfu: mfuEff, cls, tfPer, Fdec, Fcpu, Fpre, bytesW: bytesW / GiB, bytesKV: bytesKV / GiB,
    Lavg, Inew, promptTok, promptShare, tStepDecode, tPromptIO, reqPerSec, cycle, Bd,
    agentSteps: N, oStep, Otask, toolSec, InewStep, promptTask, callTtft1, callTtftK, stepTtft, callsPerSec,
    tMem, tComp, tOvh, tComm, tP2p, tOff, tRam, tCpu, offBw, tStep, link, tDisk, expertTier,
    speed, thr, bound, cpuExec, k, tPre, wFloor, prefComm, kvWrite, wStream,
    ttft1, ttftK, computeTF, totalTF, share, maxSeqs,
    price, power, costHr, perMTok: tokensHr > 0 ? (costHr / tokensHr) * 1e6 : Infinity, util,
    kwhPerMTok: thr > 0 ? (power / 1000 / (thr * 3600)) * 1e6 : Infinity,
    coresRaw, cores: roundUp(coresRaw, STD_CPU), hostGiB, ramNeed, ram: roundUp(ramNeed, STD_RAM), warn,
  };
}
export type InferenceResult = ReturnType<typeof inference>;

/** True when the plan tiers a MoE model's experts (the colibri toggle is on and the model has routed experts). */
export function expertTiersOn(s: { offload?: OffloadSettings | null }, m: { moe?: { experts?: number | null } | null }): boolean {
  return !!(s.offload && s.offload.on && s.offload.experts && m.moe && m.moe.experts);
}

/** True when some experts really leave the GPU. With the toggle on and nothing moved, the plan is an ordinary one. */
export function expertsMoved(s: { offload?: OffloadSettings | null }, m: { moe?: { experts?: number | null } | null }): boolean {
  const o = s.offload;
  return expertTiersOn(s, m) && num(o && (o.by === "pct" ? o.pct : o.layers), 0) > 0;
}

/** The runtime "Auto" picks. `moved`: experts are kept off the GPU (expertsMoved), which is what colibri is for. */
export function autoEngine(wq: string | undefined, g: Gpu | null | undefined, moved = false): string {
  if (moved) return "colibri";
  const q: Partial<WeightFormat> = WQ[wq as string] || {};
  if (g && g.vendor === "Apple") return "mlx";
  if (q.gguf) return "llamacpp";
  // TensorRT-LLM runs NVFP4 on Blackwell's FP4 tensor cores; on Hopper and older, vLLM serves it (4-bit Marlin kernels)
  if (wq === "nvfp4") return !g || g.fp4 ? "trtllm" : "vllm";
  return "vllm";
}

/** Single-rig devices (unified memory, Apple, edge) can't be stacked into multi-GPU servers. */
export function single(g: Gpu): boolean {
  return !!(g.unified || g.segment === "apple" || g.segment === "edge");
}

/** Smallest single-rig GPU count (1, 2, 4, 8, 16) that fits. */
export function minGpus(s: EngineSettings, gpu: Gpu, model: Model): { n: number | null; r: InferenceResult } {
  const opts = single(gpu) ? [1] : [1, 2, 4, 8, 16];
  for (let i = 0; i < opts.length; i++) {
    const r = inference(s, gpu, model, opts[i]);
    if (r.fits) return { n: opts[i], r };
  }
  return { n: null, r: inference(s, gpu, model, 16) };
}

/** Every GPU in the catalog: smallest count that fits, speed, first word, cost. */
export function compareAll(s: EngineSettings, gpus: Gpu[], model: Model) {
  return gpus.map((g) => {
    const x = minGpus(s, g, model),
      r = x.r;
    return {
      gpu: g, n: x.n, fits: !!x.n, speed: r.speed, ttft: r.ttftK, thr: r.thr,
      costHr: x.n ? r.costHr : null, perMTok: x.n ? r.perMTok : null, power: r.power, ratio: r.ratio,
    };
  });
}

// ---------- fine-tuning
export function loraParams(m: NormModel, r: number, targets: string): number {
  const h = m.hidden,
    q = m.heads * m.headDim,
    kvd = m.kvHeads * m.headDim,
    f = m.moe ? num(m.moe.expertFfn, m.ffn) : m.ffn;
  let per = r * (h + q + 2 * (h + kvd) + (q + h));
  if (targets === "all") per += r * 3 * (h + f) * (m.moe ? num(m.moe.active, 1) + num(m.moe.shared, 0) : 1);
  return (m.layers * per) / 1e9;
}

export function finetune(s: EngineSettings, gpu: Gpu, model: Model) {
  const m = normModel(model),
    g = gpu,
    T = topology(s),
    G = T.G;
  const method = s.method || "lora",
    prec = s.ftPrec || "mixed",
    O = OPTIM[s.optim as string] || OPTIM.adamw;
  const N = m.params,
    b = Math.max(1, Math.round(s.ftBatch || 1)),
    S = Math.max(16, Math.round(s.ftSeq || 2048)),
    ga = Math.max(1, Math.round(s.gradAccum || 1));
  const lora = method === "full" ? 0 : loraParams(m, Math.max(1, s.loraR || 16), s.loraTargets || "all");
  const trainable = method === "full" ? N : lora;
  const pk: "fp32" | "pure" | "mixed" = prec === "fp32" ? "fp32" : prec === "pure" ? "pure" : "mixed";
  const wB = method === "qlora" ? null : pk === "fp32" ? 4 : 2;
  let weights =
    method === "qlora" ? weightsGiB(m, { b: 4.13, keep16: true }, true) : (N * 1e9 * (method === "full" ? (wB as number) : 2)) / GiB;
  let adapter = method === "full" ? 0 : (lora * 1e9 * 2) / GiB;
  let grads = (trainable * 1e9 * (pk === "fp32" ? 4 : 2)) / GiB;
  let optim = (trainable * 1e9 * O[pk]) / GiB;
  const shard = s.zero || "none";
  if (shard === "zero1" || shard === "zero2" || shard === "zero3") optim /= G;
  if (shard === "zero2" || shard === "zero3") grads /= G;
  if (shard === "zero3") {
    weights /= G;
    adapter /= G;
  }
  const h = m.hidden,
    kvd = m.kvHeads * m.headDim,
    f = m.moe
      ? num(m.moe.expertFfn, m.ffn) * num(m.moe.active, 2) + num(m.moe.sharedFfn, num(m.moe.expertFfn, m.ffn)) * num(m.moe.shared, 0)
      : m.ffn;
  const perTokLayer = 2 * (7 * h + 2 * kvd + 4 * f) + (s.flash === false ? 5 * m.heads * S : 0);
  const tokens = b * S;
  let act = s.ckpt !== false ? (m.layers * tokens * 2 * h + tokens * perTokLayer) / GiB : (m.layers * tokens * perTokLayer) / GiB;
  const logits = s.fused ? (tokens * h * 4) / GiB : (tokens * m.vocab * 6) / GiB;
  const temp = 0.5 + (method === "full" ? Math.min(4, ((trainable * 1e9 * 2) / GiB) * 0.05) : 0.2);
  const frame = 1.5;
  let offRam = 0;
  const offList = s.ftOff || {};
  if (s.ftOffOn) {
    if (offList.optim) {
      offRam += optim * G;
      optim = 0;
    }
    if (offList.grads) {
      offRam += grads * G;
      grads = 0;
    }
    if (offList.weights) {
      offRam += weights * (shard === "zero3" ? G : 1);
      weights = 0;
    }
    if (offList.act) {
      offRam += act * 0.8 * G;
      act *= 0.2;
    }
  }
  const perGpu = weights + adapter + grads + optim + act + logits + temp + frame;
  const usablePerGpu = num(g.memGB, 24) * num(s.usable, 0.9);
  const fits = perGpu <= usablePerGpu + 1e-9;
  // speed
  let Fbase = (method === "full" ? 6 : 4) * m.activeParams * 1e9 + (3 * 4 * attnDim(m) * attnLayers(m) * S) / 2;
  if (s.ckpt !== false) Fbase += 2 * m.activeParams * 1e9;
  let mfu = num(s.ftMfu, method === "full" ? 0.4 : method === "lora" ? 0.35 : 0.28);
  if (s.flash === false) mfu *= 0.8;
  if (s.fused) mfu *= 1.05;
  if (s.pure16 && method === "full") mfu *= 1.03;
  const tf = num(g.fp16, 100) * 1e12;
  const tokS = (G * tf * mfu) / Fbase;
  const useful = s.packing ? 0.98 : s.dynPad ? 0.85 : Math.min(1, num(s.tokPerSample, S) / S);
  const tokPerStep = b * S * ga * G;
  const steps = Math.ceil((num(s.samples, 10000) * num(s.tokPerSample, 1024) * num(s.epochs, 1)) / (tokPerStep * useful));
  const stepCompute = tokPerStep / tokS;
  const pcie = hostLinkGBs(g);
  let stepOff = 0;
  if (s.ftOffOn && offList.optim) stepOff += (trainable * 1e9 * 4) / (pcie * 1e9) + (trainable * 1e9) / 1.5e9 / Math.max(1, G);
  if (s.ftOffOn && offList.weights) stepOff += (ga * 2 * N * 1e9 * 2) / (pcie * 1e9);
  const stepTime = stepCompute + stepOff,
    time = steps * stepTime;
  const totalTokens = num(s.samples, 10000) * num(s.tokPerSample, 1024) * num(s.epochs, 1);
  const price = num(s.price, num(g.priceHr, 0));
  const power = G * num(g.tdpW, g.unified ? 120 : 300) * 0.9 * (1 + num(s.hostOverhead, 0.15));
  const warn: string[] = [];
  if (method === "qlora" && G > 1 && shard === "zero3") warn.push("QLoRA with ZeRO-3 / FSDP needs a recent bitsandbytes + accelerate stack.");
  if (method === "full" && O === OPTIM.paged8) warn.push("Paged optimizers mostly help when GPU memory spikes; states still live in GPU memory between spikes.");
  if (!s.fused && m.vocab >= 150000)
    warn.push(
      "Large vocabulary: the loss logits need " + ((tokens * m.vocab * 6) / GiB).toFixed(1) +
        " GB. Turn on fused kernels (chunked cross-entropy, e.g. Liger) to remove most of it.",
    );
  if (S > m.maxCtx) warn.push("The sequence is longer than the model supports.");
  if (!fits && G > 1 && shard !== "zero3")
    warn.push(
      "With " + (shard === "none" ? "plain data parallel (DDP)" : shard.toUpperCase()) +
        " every GPU keeps a full copy of the weights: choose ZeRO-3 / FSDP to split them across the " + G + " GPUs.",
    );
  return {
    model: m, gpu: g, T, G, method, trainable, lora, weights, adapter, grads, optim,
    act, logits, temp, frame, perGpu, usablePerGpu, ratio: perGpu / usablePerGpu, fits,
    offRam, Fbase, mfu, tokS: tokS * useful, rawTokS: tokS, useful, steps, stepTime, time,
    totalTokens, price, cost: (time / 3600) * (G * price + (power / 1000) * num(s.kwh, 0.12)), power, warn,
  };
}
export type FinetuneResult = ReturnType<typeof finetune>;

// ---------- RAG / agent companion models (embeddings, rerankers, parsers, speech, guardrails...)
export const TASKS: Record<string, { l: string }> = {
  embedding: { l: "Embeddings" },
  reranker: { l: "Reranker" },
  parser: { l: "Document parsing / OCR" },
  asr: { l: "Speech-to-text" },
  tts: { l: "Text-to-speech" },
  guard: { l: "Guardrails" },
  vlm: { l: "Vision" },
  ner: { l: "NER / PII" },
  router: { l: "Router / tool calling" },
};
export const CPREC: Record<string, number> = { fp32: 4, fp16: 2, bf16: 2, int8: 1, fp8: 1, int4: 0.5 };
export const CDEF: Record<string, Record<string, number>> = {
  embedding: { qTok: 64, chunkTok: 512 },
  reranker: { k: 20, pTok: 384, qTok: 64 },
  parser: { pages: 10000, par: 8 },
  asr: { streams: 4 },
  tts: { streams: 4 },
  guard: { checks: 2, tok: 512 },
  vlm: { tok: 1500, out: 300 },
  ner: { tok: 512 },
  router: { tok: 1024, out: 32 },
};

export interface StackContext {
  users?: number;
  qpm?: number;
  searchMs?: number;
  eta?: number;
  cpuTflops?: number;
  ramBw?: number;
  G?: number;
}

export interface CompanionResult {
  c: Companion;
  it: StackItem;
  place: string;
  prec: string;
  W: number;
  metrics: string[];
  latency: number;
  gpuSecPerReq: number;
  share: number;
  cost: number | null;
  warn: string | null;
  perQ?: number;
  mem: number;
  gpuMem: number;
  ram: number;
}

export function companion(c: Companion, it: StackItem, g: Gpu, ctx: StackContext): CompanionResult {
  const api = !!c.api || c.arch === "api";
  const place = api ? "api" : it.place || "gpu";
  const prec = it.prec || c.defaultPrecision || "fp16",
    bytes = CPREC[prec] || 2;
  const N = num(c.params, 0) * 1e9,
    L = num(c.layers, 24),
    d = num(c.hidden, 1024);
  const heads = num(c.heads, 16),
    kvh = num(c.kvHeads, heads),
    hd = num(c.headDim, d / heads);
  const dec = c.arch === "decoder" || c.arch === "vlm" || c.arch === "encoder-decoder";
  const D: Record<string, unknown> = Object.assign({}, CDEF[c.task] || {}, it);
  const W = api ? 0 : c.arch === "pipeline" && !N ? num(c.vramGB, 1.5) : (N * bytes) / GiB;
  const onCpu = place === "cpu";
  const tf = onCpu ? num(ctx.cpuTflops, 8) * 1e12 : num(g.fp16, 100) * 1e12;
  const bw = onCpu ? num(ctx.ramBw, 300) * 1e9 * 0.6 : num(g.bwGBs, 500) * 1e9 * num(ctx.eta, 0.55);
  const mfu = 0.35,
    kvTok = dec ? 2 * L * kvh * hd * 2 : 0,
    wRead = (W * GiB) / bw,
    stepOvh = (1 + 0.012 * L) / 1000;
  function fl(tok: number) {
    return 2 * N * tok + 4 * L * d * tok * tok;
  }
  const over = api ? 0 : dec ? 1.0 : 0.4;
  let act = api ? 0 : dec ? 0.3 : (16384 * d * 2 * 10) / GiB,
    kv = 0;
  const r: CompanionResult = {
    c, it, place, prec, W, metrics: [], latency: 0, gpuSecPerReq: 0, share: 0, cost: null, warn: null, mem: 0, gpuMem: 0, ram: 0,
  };
  const task = c.task;
  if (api) {
    const capi = c.api || {};
    const price = capi.pricePer1kPages != null ? capi.pricePer1kPages : capi.price,
      unit = (capi.priceUnit || "").toLowerCase();
    if (task === "parser" && price != null) {
      r.cost = (num(D.pages, 10000) / 1000) * price;
      r.metrics.push(
        "$" + price + " per 1,000 pages → $" + Math.round(r.cost).toLocaleString("en-US") + " for " + num(D.pages, 10000).toLocaleString("en-US") + " pages",
      );
    } else if (task === "reranker" && price != null) {
      const perQ = unit.indexOf("token") >= 0 ? (price * num(D.k, 20) * (num(D.qTok, 64) + num(D.pTok, 384))) / 1e6 : price / 1000;
      r.perQ = perQ;
      r.latency = 0.25;
      r.metrics.push("$" + price + " " + (capi.priceUnit || "").replace(/^USD /, "") + " → ≈ $" + (perQ * 1000).toFixed(2) + " per 1,000 questions");
      r.metrics.push("≈ 250 ms per call over the network (estimate)");
    } else if (price != null) r.metrics.push("$" + price + " " + (capi.priceUnit || "per 1,000 calls").replace(/^USD /, ""));
    r.metrics.push(capi.dataLeaves === false ? "Can run in your own cloud" : "Documents leave your servers");
    if (capi.selfHost) r.metrics.push("Self-hosting: " + capi.selfHost);
  } else if (task === "embedding" || task === "ner") {
    const q = num(D.qTok, 64),
      ch = num(D.chunkTok, 512);
    r.latency = Math.max(wRead, fl(q) / (tf * mfu)) + 0.002;
    r.gpuSecPerReq = fl(q) / (tf * mfu);
    const tokS = (tf * mfu) / (2 * N + 4 * L * d * ch);
    r.metrics.push((task === "ner" ? "Text of " + q + " tokens" : "Query") + " in " + Math.max(1, Math.round(r.latency * 1000)) + " ms");
    if (task === "embedding") {
      const cps = tokS / ch;
      r.metrics.push("Indexing ≈ " + (cps < 10 ? cps.toFixed(1) : Math.round(cps).toLocaleString("en-US")) + " chunks/s of " + ch + " tokens");
    }
  } else if (task === "reranker" && !dec) {
    const k = num(D.k, 20),
      pair = num(D.qTok, 64) + num(D.pTok, 384);
    r.gpuSecPerReq = (k * fl(pair)) / (tf * mfu);
    r.latency = r.gpuSecPerReq + wRead + 0.003;
    r.metrics.push("Top " + k + " passages in " + Math.round(r.latency * 1000) + " ms");
    r.metrics.push("≈ " + Math.round((tf * mfu) / fl(pair)).toLocaleString("en-US") + " pairs/s");
  } else if (task === "reranker") {
    const k2 = num(D.k, 20),
      pair2 = num(D.qTok, 64) + num(D.pTok, 384);
    r.gpuSecPerReq = (k2 * fl(pair2)) / (tf * 0.4);
    r.latency = r.gpuSecPerReq + wRead + 0.005;
    kv = (Math.min(k2, 32) * pair2 * kvTok) / GiB;
    r.metrics.push("Top " + k2 + " passages in " + Math.round(r.latency * 1000) + " ms (LLM reranker)");
  } else if (task === "parser") {
    const pages = num(D.pages, 10000),
      par = Math.max(1, num(D.par, 8));
    let sp: number;
    if (c.arch === "pipeline" || !dec) {
      sp = num(c.secPerPage, 1.0);
      const hw = c.secPerPageHw || "";
      r.metrics.push(
        "≈ " + sp.toFixed(2) + " s per page" + (hw ? " (published: " + hw.split("(")[0].trim() + ")" : " (estimate)") +
          (onCpu && !/cpu/i.test(hw) ? ", slower on CPU" : ""),
      );
    } else {
      const vis = num(c.visualTokensPerPage, 1200),
        out = num(c.outTokensPerPage, 800);
      kv = (par * (vis + out) * kvTok) / GiB;
      const pre = (par * fl(vis)) / (tf * 0.4),
        step = (W * GiB + par * (vis + out / 2) * kvTok) / bw + stepOvh;
      sp = (pre + out * step) / par;
      r.metrics.push("≈ " + (sp * par).toFixed(1) + " s per page with " + par + " in parallel");
    }
    const pph = 3600 / sp;
    r.metrics.push(
      "≈ " + Math.round(pph).toLocaleString("en-US") + " pages/hour → " + pages.toLocaleString("en-US") + " pages in " +
        (pages / pph < 1 ? Math.round((pages / pph) * 60) + " min" : (pages / pph).toFixed(1) + " h"),
    );
  } else if (task === "asr" || task === "tts") {
    let rtfx: number,
      est = false;
    const streams = Math.max(0, num(D.streams, 4)),
      tokC = (2 * N) / (tf * mfu);
    // autoregressive decoders share one weight read per step across streams: ASR ≈ 4 text tokens + 25 audio tokens per second, TTS ≈ 75 audio tokens per second
    const steps = task === "asr" ? 4 : 75,
      preTok = task === "asr" ? 25 : 0;
    if (task === "asr" && c.rtfxA100) rtfx = c.rtfxA100 * (onCpu ? 0.02 : num(g.fp16, 312) / 312);
    else if (c.rtfx) rtfx = c.rtfx * (onCpu ? 0.05 : 1);
    else if (dec) {
      rtfx = 1 / (steps * (wRead + tokC + stepOvh) + preTok * tokC);
      est = true;
    } else {
      rtfx = onCpu ? 5 : 60;
      est = true;
    }
    r.share = dec && est ? steps * (wRead + stepOvh + streams * tokC) + streams * preTok * tokC : streams / Math.max(0.01, rtfx);
    r.metrics.push("× " + (rtfx >= 10 ? Math.round(rtfx) : rtfx.toFixed(1)) + " real time" + (est ? " (estimate)" : ""));
    r.metrics.push(streams + " live " + (task === "asr" ? "stream" : "voice") + (streams === 1 ? "" : "s") + " use ≈ " + Math.round(r.share * 100) + "% of a GPU");
    if (task === "asr") r.metrics.push("1 hour of audio in ≈ " + Math.max(1, Math.round(3600 / rtfx)) + " s");
    if (r.share > 0.8) r.warn = streams + " live streams need " + Math.round(r.share * 100) + "% of a GPU.";
    act = 0.5;
  } else {
    const tok = num(D.tok, 512),
      outT = task === "guard" ? 5 : num(D.out, 32);
    const one = fl(tok) / (tf * 0.4) + outT * (wRead + stepOvh) + 0.004;
    const checks = task === "guard" ? Math.max(0, num(D.checks, 2)) : 1;
    r.latency = one;
    r.gpuSecPerReq = (checks * fl(tok)) / (tf * 0.4);
    kv = (8 * (tok + outT) * kvTok) / GiB;
    r.metrics.push((task === "guard" ? "Check" : "Call") + " of " + tok + " tokens in " + Math.round(one * 1000) + " ms" + (task === "guard" ? " · " + checks + " per question" : ""));
  }
  r.mem = api ? 0 : W + over + act + kv;
  r.gpuMem = place === "gpu" ? r.mem : 0;
  r.ram = onCpu ? r.mem + 0.5 : 0;
  return r;
}

/** Whole stack: per-model results, GPU / RAM totals, retrieval latency per question and GPU load from questions. */
export function stack(items: StackItem[] | null | undefined, index: Record<string, Companion>, g: Gpu, ctx: StackContext) {
  const rows: CompanionResult[] = [];
  let gpuMem = 0,
    ram = 0,
    cost = 0,
    emb = 0,
    rr = 0,
    guardIn = 0,
    gpuSec = 0,
    share = 0,
    perQ = 0;
  (items || []).forEach((it) => {
    const c = index[it.id];
    if (!c) return;
    const r = companion(c, it, g, ctx);
    rows.push(r);
    gpuMem += r.gpuMem;
    ram += r.ram;
    if (r.cost) cost += r.cost;
    if (r.perQ) perQ += r.perQ;
    if (c.task === "embedding" && !emb && r.place !== "api") emb = r.latency;
    if (c.task === "reranker" && !rr) rr = r.latency;
    if (c.task === "guard" && !guardIn && r.place !== "api") guardIn = r.latency;
    if (r.place === "gpu") {
      gpuSec += r.gpuSecPerReq;
      share += r.share;
    }
  });
  const qps = (num(ctx.users, 1) * num(ctx.qpm, 1)) / 60;
  const load = (gpuSec * qps + share) / Math.max(1, num(ctx.G, 1));
  const search = emb || rr ? num(ctx.searchMs, 15) / 1000 : 0;
  return { rows, gpuMem, ram, cost, perQ, emb, search, rr, guard: guardIn, retrieval: emb + search + rr + guardIn, load, qps };
}
export type StackResult = ReturnType<typeof stack>;
