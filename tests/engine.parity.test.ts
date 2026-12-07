/**
 * Regression guard against the original planner's engine (tests/fixtures/original-engine.cjs, kept unchanged).
 * Randomised settings (seeded) are run through both engines for every model in the catalog.
 *
 * Intended differences since the port (see docs/accuracy-review.md), applied to the original before comparing:
 *  1. The catalog's `embedParams` already holds input table + LM head for untied models; the original doubled it again.
 *     The original is given half the value for untied models, which is the same correct total.
 *  2. INT4 AWQ / GPTQ is 4.156 bits per weight (group 128 with scale and zero), not 4.25.
 *  3. The colibri runtime and its MoE expert tiers (offload.experts) are new: the random settings leave them out, and
 *     the runtime table is compared without it. They are checked against colibri's measurements in the calibration tests.
 *  4. "auto" picks vLLM for NVFP4 on GPUs without FP4 tensor cores (TensorRT-LLM's NVFP4 needs Blackwell). The random
 *     settings name the runtime for NVFP4, so both engines use the same one.
 *  5. Quantized weights follow the published checkpoints: the vision encoder (and, in 4-bit builds, the MTP layer) stays
 *     16-bit, and some 4-bit builds keep more at higher precision (WQ[].mixed: attention of hybrid and MLA models in
 *     NVFP4, everything but the routed experts in MXFP4 and in AWQ builds of hybrid MoE models). The original is given
 *     the embedding total that gives the same weights (tests/fixtures/for-original.ts), and the new format fields are
 *     left out of the lookup-table comparison. The routed experts' own bytes, not their share of the parameters, set
 *     what expert tiers move and what a step reads (speed only).
 *  6. Lookup tables the runtimes keep in host RAM (`hostParams`: Qwen4 n-gram embeddings, DeepSeek Engram) are not on
 *     the GPU. The original is given the model without them, and the port's server RAM is compared without them.
 * Memory, GPU counts, fine-tuning and the RAG stack must then match exactly. Speeds, first-word times and costs changed
 * on purpose (prompt reading, compute precision, all-reduce latency) and are checked against published measurements in
 * tests/engine.calibration.test.ts instead.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as engine from "@/lib/engine";
import type { EngineSettings, Gpu, Model, StackItem } from "@/lib/engine";
import { COMPANIONS, COMPANION_INDEX, GPUS, MODELS } from "@/lib/catalog";
import { forOriginal } from "./fixtures/for-original";

const require = createRequire(import.meta.url);
const original = require("./fixtures/original-engine.cjs");
original.WQ.awq.b = engine.WQ.awq.b; // intended difference 2

/** Results that describe memory, fit and server size (not speed). */
const MEMORY_KEYS = [
  "engine", "T", "users", "seqs", "Br", "S", "O", "P", "pre", "W", "W_gpu", "W_off", "fW", "Ep", "expFrac", "kv", "kvUserGpu", "kvUserRam",
  "kvOff", "KV_gpu", "KV_off", "offBytes", "fw", "graphs", "comm", "act", "other", "shared", "llm", "used", "totalRep", "total",
  "usablePerGpu", "usableRep", "ratio", "fits", "maxSeqs", "coresRaw", "cores", "ramNeed", "ram", "warn",
] as const;
function memoryOf(r: Record<string, unknown>) {
  return Object.fromEntries(MEMORY_KEYS.map((k) => [k, r[k]]));
}
function without<T extends object>(o: T, keys: string[]) {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
}
/** The port's memory results without the host-RAM lookup tables (intended difference 6). */
function portedMemoryOf(r: engine.InferenceResult) {
  const ramNeed = r.ramNeed - r.hostGiB;
  return memoryOf({ ...r, ramNeed, ram: engine.roundUp(ramNeed, engine.STD_RAM) });
}

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function settingsFactory(seed: number) {
  const r = rng(seed);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
  const bool = () => r() < 0.5;
  const range = (lo: number, hi: number) => lo + r() * (hi - lo);
  const make = (): EngineSettings => ({
    wq: pick(Object.keys(engine.WQ)),
    kvq: pick(Object.keys(engine.KQ)),
    engine: pick(["auto", ...Object.keys(original.ENGINES)]), // intended difference 3
    hw: r() < 0.7 ? "single" : "cluster",
    n: pick([1, 2, 3, 4, 8, 16]),
    nodes: pick([1, 2, 3, 4]),
    perNode: pick([1, 2, 4, 8]),
    tp: pick([1, 2, 4, 8, 16]),
    pp: pick([1, 2, 4]),
    net: pick(Object.keys(engine.NETS)),
    users: pick([1, 2, 7, 25, 200, 1000, 5000]),
    batch: pick([1, 1, 2, 4]),
    seq: pick([64, 1024, 4096, 8192, 32768, 131072, 1048576]),
    out: pick([1, 128, 512, 2048]),
    prefix: pick([0, 0, 512, 4096]),
    offload: {
      on: r() < 0.35,
      by: pick(["layers", "pct"]),
      layers: pick([0, 4, 20, 60, 200]),
      pct: pick([0, 10, 50, 100]),
      kv: bool(),
      target: pick(["ram", "nvme"]),
      exec: pick(["cpu", "pcie"]),
    },
    host: pick(Object.keys(engine.HOSTS)),
    usable: range(0.5, 0.95),
    eta: r() < 0.5 ? null : range(0.3, 0.8),
    mfu: r() < 0.5 ? null : range(0.2, 0.7),
    burst: range(0, 0.3),
    chunk: pick([128, 512, 2048, 8192]),
    graphs: bool(),
    comm: bool(),
    kvMode: pick(["conservative", "exact"]),
    swa: bool(),
    keep16: bool(),
    prec: pick(["auto", "fp16", "eight", "four"]),
    other: pick([0, 0, 2.5, 12]),
    ramEff: range(0.5, 0.9),
    cpuTflops: range(2, 20),
    nvme: range(3, 14),
    price: r() < 0.5 ? null : range(0.5, 10),
    kwh: range(0.05, 0.4),
    util: range(0.2, 0.9),
    powerLoad: range(0.5, 1),
    hostOverhead: range(0, 0.4),
    coresPerGpu: pick([4, 6, 12]),
    appCores: pick([4, 8, 16]),
    offCores: pick([8, 18, 32]),
    appRam: pick([8, 11, 32]),
    method: pick(["full", "lora", "qlora"]),
    ftPrec: pick(["mixed", "pure", "fp32"]),
    optim: pick(Object.keys(engine.OPTIM)),
    loraR: pick([4, 16, 64, 256]),
    loraTargets: pick(["attn", "all"]),
    ftBatch: pick([1, 2, 8]),
    ftSeq: pick([512, 2048, 4096, 32768]),
    gradAccum: pick([1, 4, 16]),
    zero: pick(["none", "zero1", "zero2", "zero3"]),
    samples: pick([100, 20000, 1e6]),
    tokPerSample: pick([128, 1024, 8192]),
    epochs: pick([0.5, 1, 3]),
    ckpt: bool(),
    flash: bool(),
    fused: bool(),
    packing: bool(),
    dynPad: bool(),
    pure16: bool(),
    ftMfu: r() < 0.6 ? null : range(0.2, 0.6),
    ftOffOn: bool(),
    ftOff: { optim: bool(), grads: bool(), weights: bool(), act: bool() },
  });
  // intended difference 4: name the NVFP4 runtime instead of leaving it to "auto"
  return (): EngineSettings => {
    const s = make();
    return s.wq === "nvfp4" && s.engine === "auto" ? { ...s, engine: "trtllm" } : s;
  };
}

function compare(a: unknown, b: unknown, path: string, out: string[]) {
  if (out.length > 5) return;
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return;
    if (a === b) return;
    const rel = Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b));
    if (!(rel < 1e-12)) out.push(`${path}: ${a} !== ${b}`);
    return;
  }
  // The original returns `undefined` for some falsy flags where the port returns `false`.
  if ((typeof a === "boolean" || a == null) && (typeof b === "boolean" || b == null)) {
    if (!!a !== !!b) out.push(`${path}: ${String(a)} !== ${String(b)}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}.length: ${a.length} !== ${b.length}`);
    a.forEach((x, i) => compare(x, b[i], `${path}[${i}]`, out));
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) compare((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out);
    return;
  }
  if (a !== b) out.push(`${path}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

function expectSame(ported: unknown, reference: unknown, label: string) {
  const diffs: string[] = [];
  compare(ported, reference, label, diffs);
  expect(diffs, diffs.join("\n")).toEqual([]);
}

const SAMPLE_GPUS: Gpu[] = ["l40s", "h100-sxm", "b200", "mi300x", "rtx-4090", "m4-max", "tpu-v6e", "gaudi3", "gb200", "dgx-spark", "t4", "jetson-agx-orin-64gb"]
  .map((id) => GPUS.find((g) => g.id === id))
  .filter((g): g is Gpu => Boolean(g));

describe("engine parity with the original planner", () => {
  it("covers the sample GPUs", () => expect(SAMPLE_GPUS.length).toBe(12));

  it("inference() memory and fit match for every model on varied hardware and settings", () => {
    const next = settingsFactory(42);
    let cases = 0;
    for (const m of MODELS) {
      for (const g of SAMPLE_GPUS) {
        const s = next();
        const nOverride = cases % 4 === 0 ? [1, 2, 8][cases % 3] : undefined;
        expectSame(portedMemoryOf(engine.inference(s, g, m, nOverride)), memoryOf(original.inference(s, g, forOriginal(m, s), nOverride)), `${m.id}@${g.id}`);
        cases++;
      }
    }
    expect(cases).toBe(MODELS.length * SAMPLE_GPUS.length);
  });

  it("minGpus() and compareAll() pick the same GPU counts", () => {
    const next = settingsFactory(7);
    for (const m of MODELS.filter((_, i) => i % 6 === 0)) {
      const s = { ...next(), hw: "single" as const };
      for (const g of SAMPLE_GPUS) expect(engine.minGpus(s, g, m).n, `minGpus ${m.id}@${g.id}`).toBe(original.minGpus(s, g, forOriginal(m, s)).n);
    }
    const s = next();
    for (const id of ["llama-3.3-70b", "deepseek-v3", "qwen3-8b"]) {
      const m = MODELS.find((x) => x.id === id) as Model;
      const pick = (rows: { gpu: Gpu; fits: boolean; ratio: number }[]) => rows.map((x) => ({ id: x.gpu.id, fits: x.fits, ratio: x.ratio }));
      expectSame(pick(engine.compareAll(s, GPUS, m)), pick(original.compareAll(s, GPUS, forOriginal(m, s))), `compareAll ${id}`);
    }
  });

  it("finetune() matches for every model", () => {
    const next = settingsFactory(1234);
    for (const m of MODELS) {
      for (const g of SAMPLE_GPUS.slice(0, 6)) {
        const s = next();
        const a = engine.finetune(s, g, m),
          b = original.finetune(s, g, forOriginal(m));
        // the normalised model: embedParams differs on purpose (difference 1), encoder and MTP sizes are new (5), host
        // tables are left to the server's RAM (6)
        const model = (x: object) => ({ ...without(x, ["encoderParams", "mtpParams"]), embedParams: 0, hostParams: 0 });
        expectSame({ ...a, model: model(a.model) }, { ...b, model: model(b.model) }, `ft ${m.id}@${g.id}`);
      }
    }
  });

  it("companion stack() matches for every companion model", () => {
    const r = rng(99);
    const precs = ["fp32", "fp16", "bf16", "int8", "fp8", "int4"];
    for (const g of SAMPLE_GPUS.slice(0, 4)) {
      const items: StackItem[] = COMPANIONS.map((c) => ({
        id: c.id,
        prec: precs[Math.floor(r() * precs.length)],
        place: r() < 0.7 ? "gpu" : "cpu",
        ...engine.CDEF[c.task],
        ...(r() < 0.3 ? { pages: 1 + Math.floor(r() * 1e5), streams: Math.floor(r() * 20), k: 1 + Math.floor(r() * 60) } : {}),
      }));
      const ctx = { users: 250, qpm: 1.5, searchMs: 20, eta: 0.55, cpuTflops: 8, ramBw: 538, G: 4 };
      // Skip arch "api" entries without an api block: the original throws on those.
      const safe = items.filter((it) => !(COMPANION_INDEX[it.id].arch === "api" && !COMPANION_INDEX[it.id].api));
      expectSame(engine.stack(safe, COMPANION_INDEX, g, ctx), original.stack(safe, COMPANION_INDEX, g, ctx), `stack@${g.id}`);
    }
  });

  it("exports the same lookup tables", () => {
    for (const key of ["WQ", "KQ", "ENGINES", "NETS", "HOSTS", "OPTIM", "PCIE", "STD_RAM", "TASKS", "CPREC", "CDEF", "GiB"] as const) {
      const mine = (engine as Record<string, unknown>)[key];
      // intended difference 3: the colibri runtime is new; 5: the formats' higher-precision layouts are new
      const shown =
        key === "ENGINES"
          ? Object.fromEntries(Object.entries(engine.ENGINES).filter(([k]) => k !== "colibri"))
          : key === "WQ"
            ? Object.fromEntries(Object.entries(engine.WQ).map(([k, q]) => [k, without(q, ["enc16", "mtp16", "mixed"])]))
            : mine;
      expectSame(shown, original[key], key);
    }
  });
});
