/**
 * The engine against published measurements. Sources and the full comparison: docs/accuracy-review.md.
 * Tolerances are what a planning estimate can promise: weights ±2%, first word ±20%, time per token ±30%.
 */
import { describe, expect, it } from "vitest";
import { allReduceLatency, computeClass, GiB, inference, type EngineSettings } from "@/lib/engine";
import { GPU_INDEX, MODEL_INDEX } from "@/lib/catalog";

const base: EngineSettings = { hw: "single", usable: 0.9, batch: 1, prefix: 0, burst: 0, chunk: 2048, prec: "auto", util: 1, overheadMs: 0 };
const run = (model: string, gpu: string, n: number, s: EngineSettings) => {
  expect(MODEL_INDEX[model], model).toBeTruthy();
  expect(GPU_INDEX[gpu], gpu).toBeTruthy();
  return inference({ ...base, n, ...s }, GPU_INDEX[gpu], MODEL_INDEX[model]);
};
const within = (got: number, want: number, tol: number, label: string) =>
  expect(Math.abs(got / want - 1), `${label}: engine ${got.toFixed(3)} vs measured ${want}`).toBeLessThanOrEqual(tol);

describe("weights match real checkpoints and vLLM logs (±2%)", () => {
  const cases: [string, string, string, number][] = [
    ["vLLM log, BF16", "llama-3.1-8b", "bf16", 14.99],
    ["hugging-quants AWQ checkpoint (5,727,854,592 B)", "llama-3.1-8b", "awq", 5727854592 / GiB],
    ["vLLM log, FP8 on H200", "llama-3.1-70b", "fp8", 67.7],
    ["NVFP4 checkpoint (42,709,045,632 B)", "llama-3.3-70b", "nvfp4", 42709045632 / GiB],
  ];
  for (const [label, model, wq, gib] of cases)
    it(`${model} ${wq}: ${label}`, () => within(run(model, "h200-sxm", 1, { wq, users: 1, seq: 2048, out: 512 }).W, gib, 0.02, label));
});

describe("time per output token (±30%)", () => {
  // [label, model, gpu, GPUs, weights, runtime, users, measured ms]; prompts of 1k, answers of 1k
  const cases: [string, string, string, number, string, string, number, number][] = [
    ["NVIDIA NIM, 1 user", "llama-3.1-8b", "h100-sxm", 1, "fp8", "trtllm", 1, 4.53],
    ["NVIDIA NIM, 1 user", "llama-3.1-8b", "h100-sxm", 1, "bf16", "trtllm", 1, 6.52],
    ["NVIDIA NIM, 1 user", "llama-3.3-70b", "h100-sxm", 2, "fp8", "trtllm", 1, 18.67],
    ["NVIDIA NIM, 1 user", "llama-3.3-70b", "h100-sxm", 4, "fp8", "trtllm", 1, 13.99],
    ["InferenceMAX, 4 users", "llama-3.3-70b", "h200-sxm", 1, "fp8", "trtllm", 4, 20.12],
    ["InferenceMAX, 4 users", "llama-3.3-70b", "h200-sxm", 8, "fp8", "trtllm", 4, 6.28],
    ["InferenceMAX, 4 users", "llama-3.3-70b", "h100-sxm", 2, "fp8", "vllm", 4, 17.44],
    ["InferenceMAX, 64 users", "llama-3.3-70b", "h100-sxm", 2, "fp8", "vllm", 64, 29.4],
    ["InferenceMAX, 4 users", "llama-3.3-70b", "mi300x", 1, "fp8", "vllm", 4, 26.64],
  ];
  for (const [label, model, gpu, n, wq, engine, users, msr] of cases)
    it(`${model} ${wq} on ${n}× ${gpu}, ${engine}: ${label}`, () => {
      const r = run(model, gpu, n, { wq, kvq: wq === "bf16" ? "fp16" : "fp8", engine, users, seq: 2048, out: 1024 });
      within(r.tStep * 1000, msr, 0.3, label);
    });
});

describe("first word for one prompt, NVIDIA NIM (±20%)", () => {
  const cases: [string, string, number, string, number, number][] = [
    ["llama-3.1-8b", "h100-sxm", 1, "fp8", 20000, 403],
    ["llama-3.3-70b", "h100-sxm", 2, "fp8", 20000, 1833],
    ["llama-3.3-70b", "h100-sxm", 4, "fp8", 5000, 215],
    ["llama-3.3-70b", "h100-sxm", 4, "bf16", 5000, 368],
  ];
  for (const [model, gpu, n, wq, prompt, msr] of cases)
    it(`${model} ${wq} on ${n}× ${gpu}, ${prompt}-token prompt`, () => {
      const r = run(model, gpu, n, { wq, kvq: "fp8", engine: "trtllm", users: 1, seq: prompt + 1, out: 1 });
      within(r.ttft1 * 1000, msr, 0.2, "NIM TTFT");
    });
});

describe("model changes behind the calibration", () => {
  it("all-reduce latency over NVLink is nearly flat in GPU count (measured 6–14 µs at 2–8 GPUs)", () => {
    for (const n of [2, 4, 8]) {
      const lat = allReduceLatency(n, { fabric: "scaleup", lat: 5e-6 });
      expect(lat).toBeGreaterThan(5e-6);
      expect(lat).toBeLessThan(12e-6);
    }
  });

  it("auto precision uses the tensor cores that match the weights", () => {
    const h100 = GPU_INDEX["h100-sxm"],
      a100 = GPU_INDEX["a100-sxm-80gb"],
      b200 = GPU_INDEX["b200"];
    expect(computeClass(h100, "fp8", "auto")).toBe("fp8");
    expect(computeClass(a100, "fp8", "auto")).toBe("fp16");
    expect(computeClass(b200, "fp4", "auto")).toBe("fp4");
    expect(computeClass(h100, "fp4", "auto")).toBe("fp16");
    expect(computeClass(h100, "fp8", "fp16")).toBe("fp16");
  });

  it("prompts are read inside the answer steps and cost throughput", () => {
    const rag = { wq: "fp8", kvq: "fp8", users: 64, seq: 16384, out: 512 };
    const r = run("llama-3.3-70b", "h100-sxm", 4, rag);
    // users reading their own prompt are not writing: a little under 64 write at once, each seeing the others' prompts
    expect(r.Bd).toBeGreaterThan(60);
    expect(r.Bd).toBeLessThan(64);
    expect(r.Bd).toBeCloseTo((64 * 512 * r.tStep) / r.cycle, 3);
    expect(r.promptTok).toBeCloseTo((r.Bd * (63 / 64) * (16384 - 512)) / 512, 6);
    expect(r.promptShare).toBeGreaterThan(0.9);
    expect(r.tStep).toBeGreaterThan(2 * r.tStepDecode);
    expect(r.reqPerSec).toBeCloseTo(r.thr / 512, 9);
    expect(r.cycle).toBeCloseTo(r.ttft1 + 512 * r.tStep, 9);
    // at that load the GPUs reach the compute ceiling: TFLOPS × MFU ÷ (answer + prompt FLOPs per question)
    const ceiling = (4 * r.tfPer * 1e12 * r.mfu) / (512 * r.Fdec + r.Fpre);
    expect(r.reqPerSec / ceiling).toBeGreaterThan(0.8);
    expect(r.reqPerSec / ceiling).toBeLessThanOrEqual(1);
    // one user: their own prompt is read before the answer, so it streams at the decode-only speed
    const solo = run("llama-3.3-70b", "h100-sxm", 4, { ...rag, users: 1 });
    expect(solo.promptTok).toBe(0);
    expect(solo.tStep).toBeCloseTo(solo.tStepDecode, 12);
    // while writing, the whole of that user's KV cache is read every step
    expect(solo.bytesKV / solo.kvUserGpu).toBeGreaterThan(0.97);
    expect(solo.thr).toBeCloseTo(512 / (solo.ttft1 + 512 * solo.tStep), 9);
    // a fully cached prompt adds nothing
    const cached = run("llama-3.3-70b", "h100-sxm", 4, { ...rag, prefix: 16384 });
    expect(cached.promptTok).toBe(0);
    expect(cached.tStep).toBeCloseTo(cached.tStepDecode, 12);
  });

  it("multi-agent workflow: calls in a chain, tool waits, same memory", () => {
    const base = { wq: "fp8", kvq: "fp8", users: 10, seq: 8192, out: 512, prefix: 2048 };
    const chat = run("llama-3.3-70b", "h100-sxm", 4, base);
    expect(run("llama-3.3-70b", "h100-sxm", 4, { ...base, agentSteps: 1, stepOut: 999, toolMs: 9999 }).tStep).toBe(chat.tStep);
    const a = run("llama-3.3-70b", "h100-sxm", 4, { ...base, agentSteps: 5, stepOut: 300, toolMs: 800 });
    expect(a.used).toBe(chat.used); // every call keeps the same context per user
    expect(a.Otask).toBe(4 * 300 + 512);
    expect(a.promptTask).toBe(4 * (8192 - 300 - 2048) + (8192 - 512 - 2048));
    // the answer starts after 4 earlier calls (prompt + 300 tokens + tools each), then the last call's prompt
    expect(a.ttft1).toBeCloseTo(4 * (a.stepTtft + 300 * a.tStep + 0.8) + a.callTtft1, 9);
    expect(a.cycle).toBeCloseTo(a.ttft1 + 512 * a.tStep, 9);
    expect(a.reqPerSec).toBeCloseTo(10 / a.cycle, 9);
    expect(a.callsPerSec).toBeCloseTo(5 * a.reqPerSec, 9);
    expect(a.thr).toBeCloseTo(a.reqPerSec * a.Otask, 9);
    // waiting for tools takes users out of the writing batch
    const slowTools = run("llama-3.3-70b", "h100-sxm", 4, { ...base, agentSteps: 5, stepOut: 300, toolMs: 10000 });
    expect(slowTools.Bd).toBeLessThan(a.Bd);
    expect(slowTools.cycle).toBeGreaterThan(a.cycle);
  });
});
