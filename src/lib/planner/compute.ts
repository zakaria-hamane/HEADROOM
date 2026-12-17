import {
  autoEngine,
  ENGINES,
  expertsMoved,
  finetune,
  finetuneRam,
  hostPlan,
  HOSTS,
  inference,
  migProfiles,
  minGpus,
  single,
  sliceGpu,
  sliceShare,
  smallestSlice,
  stack,
  type EngineSettings,
  type FinetuneResult,
  type Gpu,
  type HostPlan,
  type HostTier,
  type InferenceResult,
  type MigProfile,
  type Model,
  type StackContext,
  type StackResult,
} from "@/lib/engine";
import { COMPANION_INDEX, GPUS } from "@/lib/catalog";
import type { PlanSummary } from "@/db/schema";
import { GPU_COUNTS, READ_TPS, USERS_STEPS, type PlannerState } from "./defaults";
import { currentGpu, currentModel } from "./state";

/** A plan on MIG slices: `slices` model copies on `profile`; the RAG & agent models either share the LLM's slice
    (`shared`) or get their own (`rag`, or a whole GPU when ragShare is 1); `gpus` physical GPUs. */
export interface MigPlan {
  profile: MigProfile;
  slices: number;
  shared: boolean;
  rag: MigProfile | null;
  ragShare: number;
  gpus: number;
  /** GPUs' worth of slices (0.5 for one half-GPU slice) */
  used: number;
  whole: Gpu;
}

/** llmLoad: questions per second asked of the LLM (users × questions per user per minute) ÷ answers per second it can finish.
    host: what each server keeps in RAM and on its SSD (`fits` alone is about GPU memory). */
export type InfRun = InferenceResult & { fitN: number | null; st: StackResult; llmLoad: number; mig: MigPlan | null; host: HostPlan };
export type FtRun = FinetuneResult & { fitN: number | null; ram: HostTier };
export type PlannerResults = { mode: "inf"; inf: InfRun; ft: null } | { mode: "ft"; inf: null; ft: FtRun };

export function runtimeFor(state: PlannerState, gpu: Gpu) {
  return ENGINES[state.engine === "auto" ? autoEngine(state.wq, gpu, expertsMoved(state, currentModel(state))) : state.engine] || ENGINES.vllm;
}

/** The smallest share of routed experts (%) to keep off the GPU with colibri-style expert tiers so the plan sits at
 *  90% of usable memory or less on `gpus` GPUs (out of the "Tight" band); else the smallest share that fits at all;
 *  100 if nothing fits. Memory only falls as the share grows, so a binary search is enough. */
export function fitExpertShare(state: PlannerState, gpus: number): number {
  const ratioAt = (pct: number) => {
    const r = runInference({ ...state, autoN: false, n: gpus, offload: { ...state.offload, on: true, experts: true, by: "pct", kv: false, pct } });
    return r.fits ? r.ratio : Infinity;
  };
  const smallest = (ok: (pct: number) => boolean) => {
    if (ok(0)) return 0;
    if (!ok(100)) return null;
    let lo = 0,
      hi = 100;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (ok(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  };
  return smallest((p) => ratioAt(p) <= 0.9) ?? smallest((p) => ratioAt(p) <= 1) ?? 100;
}

/** With colibri-style expert tiers: the fewest GPUs below `current` (1, 2, 4, 8) the plan runs on with memory at 90%
 *  or less, every user at reading speed or better and the LLM under 100% busy, and the expert share that takes.
 *  null when no smaller count does it. Single server only. */
export function colibriFewerGpus(state: PlannerState, current: number): { n: number; pct: number; r: InfRun } | null {
  if (state.hw !== "single") return null;
  for (const n of GPU_COUNTS) {
    if (n >= current) break;
    const pct = fitExpertShare(state, n);
    const r = runInference({ ...state, autoN: false, n, offload: { ...state.offload, on: true, experts: true, by: "pct", kv: false, pct } });
    if (r.fits && r.host.fits && r.ratio <= 0.9 && r.speed >= READ_TPS && r.llmLoad < 1) return { n, pct, r };
  }
  return null;
}

/** With colibri-style expert tiers: when more sits off the GPUs than memory asks for, the smallest expert share that
 *  still fits and the faster plan it gives. null when nothing is moved, memory is tight, or it wouldn't be faster. */
export function colibriRoom(state: PlannerState, now: InfRun): { pct: number; r: InfRun } | null {
  if (now.offBytes < 0.01 || !now.fits || now.ratio > 0.9) return null;
  const pct = fitExpertShare(state, now.T.G);
  const r = runInference({ ...state, autoN: false, n: now.T.G, offload: { ...state.offload, on: true, experts: true, by: "pct", kv: false, pct } });
  return r.fits && r.ratio <= 0.9 && r.speed > now.speed * 1.05 ? { pct, r } : null;
}

/** With colibri-style expert tiers and more experts in RAM than it holds: the same plan with the rest read from the SSD.
 *  null when the RAM is large enough, or when the SSD doesn't solve it. */
export function colibriSpill(state: PlannerState, now: InfRun): InfRun | null {
  if (!now.expertTier || now.host.ram.fits || (state.offload.target === "nvme" && state.offload.cacheGB == null)) return null;
  const r = runInference({ ...state, autoN: false, n: now.T.G, offload: { ...state.offload, target: "nvme", cacheGB: null } });
  return r.fits && r.host.fits ? r : null;
}

/** What stops a plan that fits on its GPUs: the server's RAM or SSD. null when both hold it. */
export function hostProblem(r: { inf: InfRun | null; ft: FtRun | null }): string | null {
  const ram = r.inf ? r.inf.host.ram : r.ft!.ram;
  if (!ram.fits) return r.inf && r.inf.host.unified ? "Out of memory" : "RAM too small";
  return r.inf && !r.inf.host.ssd.fits ? "SSD too small" : null;
}

function stackCtx(state: PlannerState, gpu: Gpu, G?: number): StackContext {
  const E = runtimeFor(state, gpu);
  return {
    users: state.users,
    qpm: state.qpm,
    searchMs: state.searchMs,
    eta: state.eta != null ? state.eta : E.eta,
    cpuTflops: state.cpuTflops,
    ramBw: (HOSTS[state.host] || ({} as { bw?: number })).bw,
    G: G || 1,
  };
}

/** Engine input for inference: the RAG stack's GPU memory is added to "other", and its RAM is kept free of experts. */
export function inferenceSettings(state: PlannerState, stackGpuMem: number, stackRam = 0): EngineSettings {
  const { stack: _stack, ...rest } = state;
  void _stack;
  return { ...rest, offload: state.offload, other: (+state.other || 0) + stackGpuMem, cpuRam: stackRam };
}

/** The MIG profile this plan uses, if any: single server, inference, a GPU that supports it. */
export function migSetup(state: PlannerState): { g: Gpu; p: MigProfile } | null {
  if (state.mode !== "inf" || state.hw !== "single" || !state.mig) return null;
  const g = currentGpu(state),
    p = migProfiles(g).find((x) => x.name === state.mig);
  return p ? { g, p } : null;
}

/** Engine input for n model copies, one per MIG slice (no tensor parallelism across slices). `ragMem`: RAG & agent
    models' GPU memory kept free in each slice when they share the LLM's slice (exact for one slice, cautious for more). */
function migSettings(state: PlannerState, p: MigProfile, n: number, ragMem = 0, ragRam = 0): EngineSettings {
  const s = inferenceSettings(state, ragMem, ragRam);
  return { ...s, hw: "cluster", nodes: 1, perNode: n, tp: 1, pp: 1, price: state.price != null ? state.price * sliceShare(p) : null };
}

/** GPU memory the RAG & agent models take inside the LLM's slice (0 when they have a slice of their own). */
function migSharedRagMem(state: PlannerState, g: Gpu, p: MigProfile): number {
  if (state.migRag !== "shared") return 0;
  const sg = sliceGpu(g, p);
  return stack(state.stack, COMPANION_INDEX, sg, stackCtx(state, sg, 1)).gpuMem;
}

const MAX_SLICES = 64;

function runMig(state: PlannerState, g: Gpu, p: MigProfile): InfRun {
  const m = currentModel(state),
    sg = sliceGpu(g, p);
  const shared = state.migRag === "shared";
  // Own slice: the RAG & agent models get the smallest slice that holds them, so they don't take memory from every
  // model copy. Shared: they run next to the LLM in its slice.
  const first = shared
    ? stack(state.stack, COMPANION_INDEX, sg, stackCtx(state, sg, 1))
    : stack(state.stack, COMPANION_INDEX, g, stackCtx(state, g, 1));
  const ragMem = shared ? first.gpuMem : 0;
  const usable = state.usable || 0.9;
  const ragSlice = !shared && first.gpuMem > 0 ? smallestSlice(g, first.gpuMem, usable) : null;
  const ragShare = !shared && first.gpuMem > 0 ? (ragSlice ? sliceShare(ragSlice) : 1) : 0;
  const ragGpu = shared ? sg : ragSlice ? sliceGpu(g, ragSlice) : g;
  const run = (n: number) => inference(migSettings(state, p, n, ragMem, first.ram), sg, m);
  let fitN: number | null = null;
  for (let n = 1; n <= MAX_SLICES; n++)
    if (run(n).fits) {
      fitN = n;
      break;
    }
  const n = state.autoN ? fitN || 16 : Math.max(1, state.n);
  const R = run(n);
  const st = stack(state.stack, COMPANION_INDEX, ragGpu, stackCtx(state, ragGpu, 1));
  if (ragShare > 0) {
    // add the RAG slice's price and power to the plan
    const price = state.price != null ? state.price : g.priceHr || 0;
    const power = (g.tdpW || (g.unified ? 120 : 300)) * ragShare * (state.powerLoad ?? 0.8) * (1 + (state.hostOverhead ?? 0.15));
    R.power += power;
    R.costHr += ragShare * price + (power / 1000) * (state.kwh ?? 0.12);
    const tokensHr = R.thr * 3600 * R.util;
    R.perMTok = tokensHr > 0 ? (R.costHr / tokensHr) * 1e6 : Infinity;
    R.kwhPerMTok = R.thr > 0 ? (R.power / 1000 / (R.thr * 3600)) * 1e6 : Infinity;
  }
  // physical GPUs: slices must fit in both the 8 memory slices and the 7 compute slices of each GPU
  const memUse = n * p.mem + (ragSlice ? ragSlice.mem : ragShare),
    smUse = n * p.sm + (ragSlice ? ragSlice.sm : ragShare);
  const used = Math.max(memUse, smUse),
    gpus = Math.ceil(used - 1e-9);
  const llmLoad = R.reqPerSec > 0 ? st.qps / R.reqPerSec : Infinity;
  if (!shared && !ragSlice && first.gpuMem > 0)
    R.warn.push("The RAG & agent models don't fit in one slice of this GPU: they get a whole GPU of their own (counted).");
  const host = hostPlan(migSettings(state, p, n, ragMem, first.ram), R, st);
  return Object.assign(R, { fitN, st, llmLoad, host, mig: { profile: p, slices: n, shared: shared && first.gpuMem > 0, rag: ragSlice, ragShare, gpus, used, whole: g } });
}

export function runInference(state: PlannerState): InfRun {
  const mig = migSetup(state);
  if (mig) return runMig(state, mig.g, mig.p);
  const m = currentModel(state),
    g = currentGpu(state);
  const first = stack(state.stack, COMPANION_INDEX, g, stackCtx(state, g, 1));
  const s = inferenceSettings(state, first.gpuMem, first.ram);
  let R: InferenceResult, fitN: number | null;
  if (s.hw === "single" && state.autoN) {
    const x = minGpus(s, g, m);
    s.n = x.n || 16;
    R = x.r && x.n ? x.r : inference(s, g, m);
    fitN = x.n;
  } else {
    R = inference(s, g, m);
    fitN = s.hw === "single" ? minGpus(s, g, m).n : null;
  }
  const st = stack(state.stack, COMPANION_INDEX, g, stackCtx(state, g, R.T.G));
  const llmLoad = R.reqPerSec > 0 ? st.qps / R.reqPerSec : Infinity;
  return Object.assign(R, { fitN, st, llmLoad, mig: null, host: hostPlan(s, R, st) });
}

function fitFinetune(s: EngineSettings, g: Gpu, m: Model): { best: FinetuneResult | null; result: FinetuneResult } {
  let best: FinetuneResult | null = null;
  (single(g) ? [1] : [...GPU_COUNTS]).some((n) => {
    const r = finetune(Object.assign({}, s, { n }), g, m);
    if (r.fits) {
      best = r;
      return true;
    }
    return false;
  });
  return { best, result: best || finetune(Object.assign({}, s, { n: 16 }), g, m) };
}

export function runFinetune(state: PlannerState): FtRun {
  const m = currentModel(state),
    g = currentGpu(state);
  const s: EngineSettings = { ...state };
  // one shared memory has no RAM of its own to size
  const ram = (f: FinetuneResult) => finetuneRam(g.unified ? { ...s, ramGB: null } : s, f);
  if (s.hw === "single" && state.autoN) {
    const { best, result } = fitFinetune(s, g, m);
    return Object.assign(result, { fitN: best ? (best as FinetuneResult).G : null, ram: ram(result) });
  }
  const f = finetune(s, g, m);
  return Object.assign(f, { fitN: null, ram: ram(f) });
}

export function runPlanner(state: PlannerState): PlannerResults {
  return state.mode === "ft" ? { mode: "ft", inf: null, ft: runFinetune(state) } : { mode: "inf", inf: runInference(state), ft: null };
}

// ---------- compare every GPU (smallest single-server count that fits)

export type CompareFilter = "all" | "datacenter" | "workstation" | "consumer" | "soc";

export function gpuMatchesFilter(g: Gpu, f: CompareFilter | string): boolean {
  if (f === "all") return true;
  if (f === "soc") return g.segment === "apple" || g.segment === "edge" || !!g.unified;
  if (f === "other") return g.segment === "accelerator";
  return g.segment === f;
}

export interface CompareRowInf {
  g: Gpu;
  n: number | null;
  speed: number;
  ttft: number;
  thr: number;
  costHr: number | null;
  perMTok: number | null;
  power: number;
}
export interface CompareRowFt {
  g: Gpu;
  n: number | null;
  tokS: number;
  time: number;
  cost: number | null;
  power: number;
}

export function compareInference(state: PlannerState, gpus: Gpu[] = GPUS): CompareRowInf[] {
  const m = currentModel(state),
    g0 = currentGpu(state);
  const st = stack(state.stack, COMPANION_INDEX, g0, stackCtx(state, g0, 1));
  const s = inferenceSettings(state, st.gpuMem, st.ram);
  s.hw = "single";
  return gpus.map((g) => {
    const x = minGpus(s, g, m),
      r = x.r;
    return {
      g, n: x.n, speed: r.speed, ttft: r.ttftK, thr: r.thr,
      costHr: x.n && r.price ? r.costHr : null,
      perMTok: x.n && r.price ? r.perMTok : null,
      power: r.power,
    };
  });
}

export function compareFinetune(state: PlannerState, gpus: Gpu[] = GPUS): CompareRowFt[] {
  const m = currentModel(state);
  const s: EngineSettings = { ...state, hw: "single" };
  return gpus.map((g) => {
    const { best, result } = fitFinetune(s, g, m);
    return {
      g, n: best ? (best as FinetuneResult).G : null, tokS: result.tokS, time: result.time,
      cost: best && result.price ? result.cost : null, power: result.power,
    };
  });
}

// ---------- capacity sweep: the same hardware under a growing number of users

export interface ScalingPoint {
  users: number;
  speed: number;
  ttft: number;
  ratio: number;
  fits: boolean;
  thr: number;
}

/** The LLM run for a user count on fixed hardware (`gpus` = GPUs, or slices on MIG), as the planner sizes it.
    `fits`: in GPU memory, and in the server's RAM and SSD (those only limit it when a size is set). */
function usersRunner(state: PlannerState, gpus: number): (users: number) => { r: InferenceResult; fits: boolean } {
  const m = currentModel(state),
    g = currentGpu(state);
  const mig = migSetup(state);
  if (mig) {
    const sg = sliceGpu(mig.g, mig.p),
      st = stack(state.stack, COMPANION_INDEX, g, stackCtx(state, g, 1)),
      base = migSettings(state, mig.p, gpus, migSharedRagMem(state, mig.g, mig.p), st.ram);
    return (users) => {
      const s = { ...base, users },
        r = inference(s, sg, m);
      return { r, fits: r.fits && hostPlan(s, r, st).fits };
    };
  }
  const st = stack(state.stack, COMPANION_INDEX, g, stackCtx(state, g, 1));
  const base = inferenceSettings(state, st.gpuMem, st.ram);
  return (users) => {
    const s = { ...base, users },
      r = state.hw === "single" ? inference(s, g, m, gpus) : inference(s, g, m);
    return { r, fits: r.fits && hostPlan(s, r, st).fits };
  };
}

export function scalingSweep(state: PlannerState, gpus: number): ScalingPoint[] {
  const run = usersRunner(state, gpus);
  const steps = [...new Set([...USERS_STEPS, state.users])].sort((a, b) => a - b);
  return steps.map((users) => {
    const { r, fits } = run(users);
    return { users, speed: r.speed, ttft: r.ttftK, ratio: r.ratio, fits, thr: r.thr };
  });
}

/** Largest integer u in [1, hi] with ok(u), assuming ok is true then false as u grows. 0 if ok(1) is false. */
function lastTrue(ok: (u: number) => boolean, hi = 100000): number {
  if (!ok(1)) return 0;
  if (ok(hi)) return hi;
  let lo = 1,
    h = hi;
  while (h - lo > 1) {
    const mid = Math.floor((lo + h) / 2);
    if (ok(mid)) lo = mid;
    else h = mid;
  }
  return lo;
}

/** On fixed hardware: how many concurrent users fit in memory, and how many still get reading-speed answers. */
export function capacityLimits(state: PlannerState, gpus: number, readTps: number): { maxFit: number; maxReadable: number; max: number } {
  const run = usersRunner(state, gpus);
  const max = 100000;
  return {
    maxFit: lastTrue((u) => run(u).fits, max),
    maxReadable: lastTrue((u) => {
      const { r, fits } = run(u);
      return fits && r.speed >= readTps;
    }, max),
    max,
  };
}

// ---------- headline numbers stored with each saved plan

export function planSummary(state: PlannerState): PlanSummary {
  const model = currentModel(state),
    gpu = currentGpu(state);
  if (state.mode === "ft") {
    const f = runFinetune(state);
    return {
      mode: "ft", model: model.name, gpu: gpu.name, gpus: f.G, fits: f.fits && f.ram.fits, ratio: f.ratio,
      usedGB: f.perGpu, usableGB: f.usablePerGpu, method: state.method, tokS: f.tokS,
      hours: f.time / 3600, cost: f.price ? f.cost : null,
    };
  }
  const r = runInference(state);
  return {
    mode: "inf", model: model.name, gpu: r.mig ? `${gpu.name} (MIG ${r.mig.profile.name})` : gpu.name, gpus: r.mig ? r.mig.gpus : r.T.G,
    fits: r.fits && r.host.fits, ratio: r.ratio,
    usedGB: r.used, usableGB: r.usableRep, users: r.users, context: r.S, speed: r.speed, ttft: r.ttftK,
    throughput: r.thr, costHr: r.price ? r.costHr : null, perMTok: r.price && isFinite(r.perMTok) ? r.perMTok : null,
  };
}

export function defaultPlanName(state: PlannerState): string {
  const m = currentModel(state),
    g = currentGpu(state);
  const gpu = (g.name || "GPU").replace(/^(NVIDIA|AMD|Intel|Apple|Google) /, "").replace(/\s*\(.*\)$/, "");
  return `${m.name} on ${gpu}${state.mode === "ft" ? " · fine-tune" : ""}`;
}
