/** NVIDIA MIG slices: profile tables (NVIDIA MIG User Guide) and planning on slices. */
import { describe, expect, it } from "vitest";
import { MIG_PROFILES, sliceGpu, sliceShare, smallestSlice } from "@/lib/engine";
import { GPU_INDEX } from "@/lib/catalog";
import { defaultState } from "@/lib/planner/defaults";
import { runInference, scalingSweep } from "@/lib/planner/compute";

describe("MIG profile tables", () => {
  it("cover catalog GPUs, and each profile's name matches its share of the GPU's memory", () => {
    for (const [id, profiles] of Object.entries(MIG_PROFILES)) {
      const g = GPU_INDEX[id];
      expect(g, id).toBeTruthy();
      for (const p of profiles) {
        const gb = Number(/\.(\d+)gb$/.exec(p.name)?.[1]);
        expect(Math.abs((g.memGB || 0) * p.mem - gb), `${id} ${p.name}`).toBeLessThanOrEqual(1.5);
        expect(p.sm).toBeGreaterThan(0);
        expect(p.sm).toBeLessThan(1);
        expect(p.max * p.mem).toBeLessThanOrEqual(1);
      }
    }
  });

  it("H100 NVL 94GB matches NVIDIA's table", () => {
    expect(MIG_PROFILES["h100-nvl"].map((p) => `${p.name}×${p.max}`)).toEqual(["1g.12gb×7", "1g.24gb×4", "2g.24gb×3", "3g.47gb×2", "4g.47gb×1"]);
  });

  it("a slice is a smaller GPU: memory and bandwidth by memory share, compute by SM share, no NVLink", () => {
    const g = GPU_INDEX["h100-nvl"],
      p = MIG_PROFILES["h100-nvl"][3]; // 3g.47gb
    const s = sliceGpu(g, p);
    expect(s.memGB).toBeCloseTo(47, 6);
    expect(s.bwGBs).toBeCloseTo((g.bwGBs || 0) / 2, 6);
    expect(s.fp8).toBeCloseTo(((g.fp8 || 0) * 3) / 7, 6);
    expect(s.priceHr).toBeCloseTo((g.priceHr || 0) * sliceShare(p), 6);
    expect(s.nvlinkGBs).toBe(0);
    expect(smallestSlice(g, 8, 0.85)?.name).toBe("1g.12gb");
    expect(smallestSlice(g, 200, 0.85)).toBeNull();
  });
});

describe("planning on MIG slices", () => {
  // pinned to a 31B dense model in INT8 so the slice counts below do not depend on the planner default
  const base = { ...defaultState(), modelId: "gemma-4-31b", wq: "int8", gpuId: "h100-nvl", users: 10, mig: "", migRag: "own" as const };

  it("runs one model copy per slice and gives the RAG models their own slice", () => {
    const r = runInference({ ...base, mig: "3g.47gb" });
    expect(r.mig?.profile.name).toBe("3g.47gb");
    expect(r.T.tp).toBe(1);
    expect(r.T.dp).toBe(r.mig?.slices);
    expect(r.fits).toBe(true);
    expect(r.fitN).toBe(r.mig?.slices);
    expect(r.mig?.rag?.name).toBe("1g.12gb");
    expect(r.other).toBe(0); // the RAG models are not in the LLM slices
    // 2 × 3g.47gb fill the memory of one GPU, so the RAG slice needs a second one
    expect(r.mig?.gpus).toBe(2);
    expect(r.st.rows.length).toBeGreaterThan(0);
  });

  it("can run the RAG models inside the LLM's slice: no extra slice, their memory kept free in it", () => {
    const own = runInference({ ...base, mig: "3g.47gb", users: 4, autoN: false, n: 1 });
    const shared = runInference({ ...base, mig: "3g.47gb", users: 4, autoN: false, n: 1, migRag: "shared" });
    expect(shared.mig?.shared).toBe(true);
    expect(shared.mig?.rag).toBeNull();
    expect(shared.other).toBeCloseTo(shared.st.gpuMem, 9);
    expect(shared.st.gpuMem).toBeGreaterThan(0);
    expect(shared.used).toBeCloseTo(own.used + shared.st.gpuMem, 6);
    // one half-GPU slice and nothing else: half a GPU, priced as half
    expect(shared.mig?.used).toBeCloseTo(0.5, 9);
    expect(shared.mig?.gpus).toBe(1);
    expect(shared.costHr).toBeLessThan(own.costHr);
    // without GPU-side RAG models there is nothing to share
    expect(runInference({ ...base, mig: "3g.47gb", migRag: "shared", stack: [] }).mig?.shared).toBe(false);
  });

  it("ignores the setting on GPUs without MIG and in fine-tuning or cluster setups", () => {
    const l40s = { ...defaultState(), gpuId: "l40s", mig: "3g.47gb" };
    expect(runInference(l40s).mig).toBeNull();
    expect(runInference({ ...base, mig: "3g.47gb", hw: "cluster" }).mig).toBeNull();
    expect(runInference({ ...base, mig: "no-such-profile" }).mig).toBeNull();
  });

  it("reports a model that does not fit in one slice", () => {
    const r = runInference({ ...base, mig: "1g.12gb" });
    expect(r.fitN).toBeNull();
    expect(r.fits).toBe(false);
  });

  it("capacity charts use the slices", () => {
    const sweep = scalingSweep({ ...base, mig: "3g.47gb" }, 2);
    expect(sweep[0].speed).toBeGreaterThan(sweep[sweep.length - 1].speed);
    const whole = scalingSweep(base, 1);
    expect(sweep[0].speed).toBeLessThan(whole[0].speed); // a slice is slower than the whole GPU
  });
});
