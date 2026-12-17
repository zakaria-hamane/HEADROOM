import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { COMPANION_INDEX } from "@/lib/catalog";
import { autoEngine } from "@/lib/engine";
import { defaultState, PRESETS, presetStack, READ_TPS, type PlannerState } from "@/lib/planner/defaults";
import { capacityLimits, colibriFewerGpus, colibriRoom, colibriSpill, compareInference, fitExpertShare, planSummary, runFinetune, runInference, scalingSweep } from "@/lib/planner/compute";
import { currentGpu, currentModel, decodeSetup, encodeSetup, sanitizeState, setPath } from "@/lib/planner/state";
import { templateState } from "@/lib/planner/templates";
import { forOriginal } from "./fixtures/for-original";

const require = createRequire(import.meta.url);
const original = require("./fixtures/original-engine.cjs");
// Intended engine changes since the port (see tests/engine.parity.test.ts): corrected embedding total, AWQ bits,
// weights as the published checkpoints store them, and lookup tables kept in host RAM (`hostParams`: off the GPU,
// added to the server's RAM).
original.WQ.awq.b = 4.156;

/** The original UI's runInf(), driven by the original engine. */
function originalRunInf(state: PlannerState) {
  const g = currentGpu(state),
    m = forOriginal(currentModel(state), state);
  // the runtime "auto" picks changed for NVFP4 without FP4 tensor cores (tests/engine.parity.test.ts, difference 4)
  const engKey = state.engine === "auto" ? autoEngine(state.wq, g) : state.engine;
  const E = original.ENGINES[engKey] || original.ENGINES.vllm;
  const ctx = (G?: number) => ({
    users: state.users, qpm: state.qpm, searchMs: state.searchMs, eta: state.eta != null ? state.eta : E.eta,
    cpuTflops: state.cpuTflops, ramBw: (original.HOSTS[state.host] || {}).bw, G: G || 1,
  });
  let ST = original.stack(state.stack, COMPANION_INDEX, g, ctx(1));
  const s = JSON.parse(JSON.stringify(state));
  s.engine = engKey;
  s.offload = state.offload;
  s.other = (+state.other || 0) + ST.gpuMem;
  delete s.stack;
  let R;
  if (s.hw === "single" && s.autoN) {
    const x = original.minGpus(s, g, m);
    s.n = x.n || 16;
    R = x.r && x.n ? x.r : original.inference(s, g, m);
    R.fitN = x.n;
  } else {
    R = original.inference(s, g, m);
    R.fitN = s.hw === "single" ? original.minGpus(s, g, m).n : null;
  }
  ST = original.stack(state.stack, COMPANION_INDEX, g, ctx(R.T.G));
  R.st = ST;
  return R;
}

describe("planner state", () => {
  it("defaults: agentic RAG on half an H100", () => {
    const s = defaultState();
    expect(s.modelId).toBe("qwen4-35b-a3b");
    expect(s.wq).toBe("nvfp4");
    expect([s.gpuId, s.mig, s.migRag]).toEqual(["h100-sxm", "3g.40gb", "shared"]);
    expect(s.stack.map((x) => x.id)).toEqual(["qwen3-embedding-0.6b", "bge-reranker-v2-m3"]);
    expect(s.users).toBe(16);
    expect(s.seq).toBe(8192);
    // the old default stays one click away
    const l40s = templateState("team-assistant")!;
    expect([l40s.gpuId, l40s.wq, l40s.mig, l40s.users]).toEqual(["l40s", "fp8", "", 50]);
    expect(l40s.stack.map((x) => x.id)).toEqual(["bge-m3", "bge-reranker-v2-m3", "granite-docling-258m"]);
  });

  it("plans saved before the RAG-in-slice choice keep the RAG models on a slice of their own", () => {
    expect(sanitizeState({ gpuId: "h100-sxm", mig: "3g.40gb" }).migRag).toBe("own");
    expect(sanitizeState({ migRag: "shared" }).migRag).toBe("shared");
    expect(sanitizeState({ migRag: "elsewhere" }).migRag).toBe("own");
  });

  it("sanitizes untrusted input", () => {
    const s = sanitizeState({
      users: "lots",
      seq: 16384,
      wq: "not-a-format",
      modelId: "nope",
      gpuId: "h100-sxm",
      offload: { on: true, target: "tape", layers: 4 },
      evil: { __proto__: { polluted: true } },
      stack: [{ id: "bge-m3", prec: "int8", place: "cpu", qTok: 32, junk: "x" }, { id: "unknown" }, 5],
      custom: { name: "Mine", params: 7, layers: Infinity, nested: { deep: { deeper: 1 } } },
    });
    expect(s.users).toBe(16); // the default
    expect(s.seq).toBe(16384);
    expect(s.wq).toBe("nvfp4");
    expect(s.modelId).toBe("qwen4-35b-a3b");
    expect(s.gpuId).toBe("h100-sxm");
    expect(s.offload).toMatchObject({ on: true, target: "ram", layers: 4 });
    expect(s.stack).toEqual([{ id: "bge-m3", prec: "int8", place: "cpu", qTok: 32 }]);
    expect(s.custom).toMatchObject({ name: "Mine", params: 7, layers: null });
    expect((s.custom as unknown as { nested: unknown }).nested).toEqual({}); // objects nested deeper than one level are dropped
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("gives plans saved before the Auto precision the new default, but keeps a deliberate 16-bit choice", () => {
    const legacy = sanitizeState({ modelId: "llama-3.3-70b", gpuId: "h100-sxm", wq: "fp8", prec: "fp16" });
    expect(legacy.prec).toBe("auto");
    expect(legacy.version).toBe(2);
    expect(sanitizeState({ version: 2, prec: "fp16" }).prec).toBe("fp16");
    expect(sanitizeState({ prec: "eight" }).prec).toBe("eight");
    expect(sanitizeState(defaultState())).toEqual(defaultState());
  });

  it("round-trips setup codes and reads codes from the original tool", () => {
    const s = setPath(defaultState(), "offload.on", true);
    expect(decodeSetup(encodeSetup(s))).toEqual(s);
    const legacy = btoa(encodeURIComponent(JSON.stringify({ modelId: "llama-3.3-70b", gpuId: "h100-sxm", users: 50, mode: "ft" })));
    const d = decodeSetup(legacy);
    expect([d.modelId, d.gpuId, d.users, d.mode]).toEqual(["llama-3.3-70b", "h100-sxm", 50, "ft"]);
    expect(decodeSetup(`https://example.com/#s=${legacy}`).modelId).toBe("llama-3.3-70b");
  });
});

describe("planner runs", () => {
  const variants: Partial<PlannerState>[] = [
    {},
    { modelId: "llama-3.3-70b", gpuId: "h100-sxm", wq: "fp8", users: 64, seq: 32768 },
    { modelId: "deepseek-v3", gpuId: "b200", wq: "fp8", hw: "cluster", nodes: 2, perNode: 8, tp: 8, pp: 2 },
    { modelId: "qwen3-8b", gpuId: "rtx-4090", wq: "q4_k_m", kvq: "q8_0", users: 4, autoN: false, n: 2 },
    { modelId: "gpt-oss-120b", gpuId: "m4-max", wq: "mxfp4", users: 1, stack: presetStack(PRESETS.find((p) => p.id === "voice")!.ids) },
    { modelId: "llama-3.1-405b", gpuId: "l40s", offload: { on: true, by: "pct", layers: 0, pct: 40, kv: true, target: "ram", exec: "cpu", experts: false, cacheGB: 32 } },
  ];

  it("runInference() sizes memory, GPUs and the stack like the original runInf()", () => {
    for (const v of variants) {
      const state = { ...defaultState(), mig: "", ...v };
      const mine = runInference(state);
      const ref = originalRunInf(state);
      expect(mine.fitN).toBe(ref.fitN);
      expect(mine.T).toEqual(ref.T);
      // speeds, first word and cost changed on purpose: see tests/engine.calibration.test.ts
      // the original reaches the same weights through another embedding total: equal to rounding
      for (const k of ["used", "usableRep"] as const) expect(Math.abs(mine[k] / ref[k] - 1), k).toBeLessThan(1e-12);
      for (const k of ["costHr", "maxSeqs", "cores"] as const) expect(mine[k], k).toBe(ref[k]);
      // the port adds the host-RAM lookup tables to the server's RAM
      expect(mine.ramNeed - mine.hostGiB, "ram").toBeCloseTo(ref.ramNeed, 9);
      expect(Number.isFinite(mine.llmLoad), "llmLoad").toBe(true);
      expect(mine.warn).toEqual(ref.warn);
      expect(mine.st.gpuMem).toBe(ref.st.gpuMem);
      expect(mine.st.load).toBe(ref.st.load);
    }
  });

  it("the default plan (also the landing-page preview) fits, keeps up and answers faster than people read", () => {
    const r = runInference(defaultState());
    expect(r.fits).toBe(true);
    expect(r.ratio).toBeLessThan(0.9);
    expect(r.speed).toBeGreaterThan(READ_TPS);
    expect(r.llmLoad).toBeLessThan(1);
    expect(r.ttftK + r.st.retrieval).toBeLessThan(1);
    // everything, RAG models included, in one half-GPU slice
    expect(r.mig).toMatchObject({ slices: 1, shared: true, rag: null, gpus: 1, used: 0.5 });
    expect(r.engine).toBe("vllm"); // NVFP4 on Hopper runs in vLLM, not TensorRT-LLM
  });

  it("auto GPU count picks the smallest count that fits", () => {
    const r = runInference({ ...defaultState(), mig: "", modelId: "llama-3.3-70b", gpuId: "h100-sxm", wq: "bf16", users: 16 });
    expect(r.fits).toBe(true);
    expect(r.fitN).toBe(r.T.G);
    expect([2, 4, 8, 16]).toContain(r.T.G);
  });

  it("fine-tuning, comparison, sweep and summaries produce finite numbers", () => {
    const ft = runFinetune({ ...defaultState(), mode: "ft", modelId: "qwen3-8b", gpuId: "rtx-4090", method: "qlora" });
    expect(ft.fits).toBe(true);
    expect(ft.time).toBeGreaterThan(0);
    const rows = compareInference(defaultState());
    expect(rows.length).toBeGreaterThan(80);
    expect(rows.some((r) => r.n === 1)).toBe(true);
    const sweep = scalingSweep(defaultState(), 4);
    expect(sweep[0].speed).toBeGreaterThan(sweep[sweep.length - 1].speed);
    const sum = planSummary(defaultState());
    expect(sum).toMatchObject({ mode: "inf", model: "Qwen4 35B-A3B", fits: true });
    expect(planSummary({ ...defaultState(), mode: "ft" })).toMatchObject({ mode: "ft" });
  });
});

describe("templates", () => {
  it("every template fits in memory with its own settings", async () => {
    const { TEMPLATES, templateState } = await import("@/lib/planner/templates");
    for (const t of TEMPLATES) {
      const s = templateState(t.id)!;
      const fits = s.mode === "ft" ? runFinetune(s).fits : runInference(s).fits;
      expect(fits, t.id).toBe(true);
    }
  });
});

describe("colibri toggle (offload card)", () => {
  // What the switch does: keep the plan's GPUs, move only the experts that don't fit on them.
  const toggleOn = (s: PlannerState) => {
    const G = runInference(s).T.G;
    return { ...s, autoN: false, n: G, offload: { ...s.offload, on: true, experts: true, by: "pct" as const, kv: false, pct: fitExpertShare(s, G) } };
  };
  const plans: Partial<PlannerState>[] = [
    {},
    { modelId: "qwen3.6-35b-a3b", gpuId: "rtx-5080", wq: "q4_k_m", kvq: "fp16", users: 1, stack: [], host: "desktop" },
    { modelId: "qwen3.6-35b-a3b", gpuId: "rtx-5080", wq: "q4_k_m", kvq: "fp16", users: 1, stack: [], host: "desktop", autoN: false, n: 1 },
    { modelId: "gpt-oss-120b", gpuId: "rtx-5090", wq: "mxfp4", kvq: "fp16", users: 1, stack: [], host: "desktop" },
    { modelId: "deepseek-v4-flash", gpuId: "h100-sxm", mig: "", wq: "fp8", users: 20, stack: [] },
  ];

  it("keeps the GPU count and never uses more GPU memory", () => {
    for (const p of plans) {
      const s = { ...defaultState(), ...p };
      const before = runInference(s),
        after = runInference(toggleOn(s));
      expect(after.T.G, JSON.stringify(p)).toBe(before.T.G);
      expect(after.used, JSON.stringify(p)).toBeLessThanOrEqual(before.used + 1e-9);
      // a plan that didn't fit now fits with headroom
      if (!before.fits) expect(after.ratio).toBeLessThanOrEqual(0.9);
    }
  });

  it("changes nothing when the model already fits (whole H100, default plan)", () => {
    const s = { ...defaultState(), mig: "" };
    const before = runInference(s),
      on = toggleOn(s),
      after = runInference(on);
    expect(on.offload.pct).toBe(0);
    // "Auto" moves to colibri's runtime only once experts leave the GPU
    expect(after.engine).toBe(before.engine);
    for (const k of ["speed", "ttft1", "thr", "used", "ram"] as const) expect(after[k], k).toBe(before[k]);
    expect(runInference({ ...on, offload: { ...on.offload, pct: 1 } }).engine).toBe("colibri");
    expect(colibriRoom(on, after)).toBeNull();
  });

  it("counts experts and KV cache in RAM apart, and offers the room left on the GPU", () => {
    const on = toggleOn({ ...defaultState(), mig: "" });
    const all = { ...on, offload: { ...on.offload, pct: 100, kv: true } };
    const r = runInference(all),
      kvOnGpu = runInference({ ...all, offload: { ...all.offload, kv: false } });
    expect(r.expertTier!.bytesKV).toBeCloseTo(r.KV_off, 9);
    expect(kvOnGpu.expertTier!.bytesKV).toBe(0);
    // a step picks a share of the experts in RAM, never more than the batch can touch
    expect(r.expertTier!.bytesRam).toBeLessThanOrEqual(r.W_off * (1 - Math.pow(1 - 8 / 256, r.users)) + 1e-9);
    const room = colibriRoom(all, r)!;
    expect(room.pct).toBe(0);
    expect(room.r.speed).toBeGreaterThan(r.speed * 5);
  });

  it("offers fewer GPUs only when every user still gets reading speed", () => {
    for (const p of plans) {
      const s = toggleOn({ ...defaultState(), ...p });
      const now = runInference(s);
      const fewer = colibriFewerGpus(s, now.T.G);
      if (!fewer) continue;
      expect(fewer.n).toBeLessThan(now.T.G);
      expect(fewer.r.fits && fewer.r.ratio <= 0.9).toBe(true);
      expect(fewer.r.speed).toBeGreaterThanOrEqual(READ_TPS);
    }
    // DeepSeek V4 Flash for 20 users: 1 GPU would fit but leave users below reading speed
    const ds = toggleOn({ ...defaultState(), ...plans[4] });
    expect(colibriFewerGpus(ds, runInference(ds).T.G)!.n).toBeGreaterThan(1);
  });
});

describe("server RAM and SSD", () => {
  const colibri = (p: Partial<PlannerState>, offload: Partial<PlannerState["offload"]>): PlannerState => {
    const s = defaultState();
    return { ...s, ...p, offload: { ...s.offload, on: true, experts: true, by: "pct", kv: false, exec: "cpu", ...offload } };
  };
  // a desktop with one 16 GB card: DeepSeek V4 Flash doesn't fit in its RAM
  const desktop: Partial<PlannerState> = {
    modelId: "deepseek-v4-flash", gpuId: "rtx-5080", mig: "", wq: "q4_0", kvq: "fp16", users: 1, stack: [], host: "desktop", autoN: false, n: 1,
  };
  const part = (t: { parts: { kind: string; value: number }[] }, kind: string) => t.parts.find((p) => p.kind === kind)?.value ?? 0;

  it("sizes itself to the plan, at least as large as the RAM the planner always recommended", () => {
    for (const p of [{}, { mig: "" }, { modelId: "llama-3.3-70b", mig: "", wq: "fp8", users: 64 }, desktop] as Partial<PlannerState>[]) {
      const r = runInference({ ...defaultState(), ...p });
      expect(r.host.fits).toBe(true);
      expect(r.host.ram.auto && r.host.ssd.auto).toBe(true);
      expect(r.host.ram.size).toBeGreaterThanOrEqual(r.ram);
      expect(r.host.ram.usable).toBeCloseTo(r.host.ram.size * 0.9, 9);
      // drives are sold in decimal GB
      expect(r.host.ssd.total).toBeCloseTo((r.host.ssd.size * 1e9) / 2 ** 30, 6);
    }
    expect(runInference(defaultState()).host.ram.size).toBe(64);
  });

  it("RAM follows the share moved off the GPU", () => {
    const at = (pct: number, experts: boolean, target: "ram" | "nvme" = "ram") =>
      runInference(colibri({ mig: "", autoN: false, n: 1 }, { pct, experts, target }));
    for (const experts of [true, false]) {
      const none = at(0, experts);
      for (const pct of [25, 50, 100]) {
        const r = at(pct, experts);
        expect(r.W_off).toBeGreaterThan(0);
        expect(r.host.ram.used - none.host.ram.used).toBeCloseTo(r.W_off, 9);
        // the model's files are on the SSD whatever moves
        expect(r.host.ssd.used).toBeCloseTo(none.host.ssd.used, 9);
      }
      // with the SSD as the target, the part read while answering grows instead
      const ssd = at(50, experts, "nvme");
      expect(part(ssd.host.ram, "weights") + part(ssd.host.ssd, "weights")).toBeCloseTo(ssd.W_off, 9);
    }
  });

  it("colibri fills the RAM that is left, then reads the rest from the SSD", () => {
    let last = 0;
    for (const ramGB of [32, 64, 128]) {
      const r = runInference(colibri({ ...desktop, ramGB }, { pct: 95, target: "nvme" }));
      expect(r.host.ram.fits).toBe(true);
      expect(r.host.ram.ratio).toBeCloseTo(1, 6);
      expect(r.expertTier!.ramGiB).toBeCloseTo(ramGB * 0.9 - 11, 6);
      expect(r.expertTier!.ramGiB + r.expertTier!.diskGiB).toBeCloseTo(r.W_off, 9);
      expect(r.speed).toBeGreaterThan(last);
      last = r.speed;
    }
    // a cache size the user typed is taken as is
    const typed = runInference(colibri({ ...desktop, ramGB: 128 }, { pct: 95, target: "nvme", cacheGB: 24 }));
    expect(typed.expertTier!.ramGiB).toBe(24);
  });

  it("says when the RAM is too small, and offers the SSD for the rest", () => {
    const s = colibri({ ...desktop, ramGB: 64 }, { pct: 100, target: "ram" });
    const r = runInference(s);
    expect(r.fits).toBe(true); // GPU memory alone
    expect(r.host.ram.fits).toBe(false);
    expect(runInference({ ...s, ramGB: r.host.ram.need }).host.ram.fits).toBe(true);
    expect(planSummary(s).fits).toBe(false);
    const spill = colibriSpill(s, r)!;
    expect(spill.fits && spill.host.fits).toBe(true);
    expect(spill.expertTier!.diskGiB).toBeGreaterThan(0);
    expect(colibriSpill({ ...s, ramGB: null }, runInference({ ...s, ramGB: null }))).toBeNull();
  });

  it("a KV cache in RAM limits the users once the RAM has a size", () => {
    const s = { ...defaultState(), mig: "", autoN: false, n: 1, ramGB: 64, offload: { ...defaultState().offload, on: true, kv: true } };
    const max = runInference(s).host.maxSeqs!;
    expect(max).toBeGreaterThan(16);
    expect(capacityLimits(s, 1, READ_TPS).maxFit).toBe(max);
    expect(runInference({ ...s, users: max }).host.fits).toBe(true);
    expect(runInference({ ...s, users: max + 1 }).host.fits).toBe(false);
    expect(capacityLimits({ ...s, ramGB: null }, 1, READ_TPS).maxFit).toBeGreaterThan(max);
  });

  it("counts every copy on a server, and one shared memory once", () => {
    const one = runInference({ ...defaultState(), autoN: false, n: 1 }),
      two = runInference({ ...defaultState(), autoN: false, n: 2 });
    expect(part(two.host.ram, "tables")).toBeCloseTo(2 * part(one.host.ram, "tables"), 9);
    // on a Mac, moving weights to RAM frees nothing
    const mac = (pct: number) =>
      runInference(colibri({ modelId: "gpt-oss-120b", gpuId: "m3-ultra", mig: "", wq: "mxfp4", kvq: "fp16", users: 1, stack: [] }, { pct, experts: false }));
    expect(mac(50).host.unified).toBe(true);
    expect(mac(50).used).toBeLessThan(mac(0).used - 10);
    expect(mac(50).host.ram.used).toBeCloseTo(mac(0).host.ram.used, 6);
  });

  it("reads plans saved before the server had sizes", () => {
    const old = sanitizeState({ offload: { on: true, experts: true, target: "nvme", cacheGB: 32 } });
    expect([old.ramGB, old.ssdGB, old.hostUsable, old.offload.cacheGB]).toEqual([null, null, 0.9, null]);
    expect(sanitizeState({ offload: { cacheGB: 24 } }).offload.cacheGB).toBe(24);
    expect(sanitizeState({ ramGB: null, offload: { cacheGB: 32 } }).offload.cacheGB).toBe(32);
    const odd = sanitizeState({ ramGB: -5, ssdGB: 1e12, hostUsable: 0, offload: { cacheGB: 1e9 } });
    expect([odd.ramGB, odd.ssdGB, odd.hostUsable, odd.offload.cacheGB]).toEqual([1, 1e6, 0.05, 4096]);
    expect(sanitizeState({ ramGB: "lots" }).ramGB).toBeNull();
  });
});
