"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Hint } from "@/components/ui/input";
import { usePlanner } from "@/components/planner/context";
import { NumberField, RangeInput } from "@/components/planner/inputs";
import { HOSTS } from "@/lib/engine";
import { colibriFewerGpus, colibriRoom, fitExpertShare } from "@/lib/planner/compute";
import type { OffloadState } from "@/lib/planner/defaults";
import { gb, gpuLabel, nf, spd } from "@/lib/planner/format";
import { cn } from "@/lib/utils";

export function OffloadCard() {
  const { state, model, gpu, results, set, patch, fid } = usePlanner();
  const r = results.inf;
  const o = state.offload;
  const layers = model.layers || 1;
  const moe = !!(model.moe && model.moe.experts);
  const tiersOn = o.on && o.experts && moe;
  const t = r?.expertTier;
  const G = r?.T.G ?? 1;
  // on MIG the plan counts slices, not GPUs
  const unit = r?.mig ? `MIG ${r.mig.profile.name}` : gpuLabel(gpu);
  const gpuName = `${G}× ${unit}`;
  const chip = (r?.mig ? "slice" : "GPU") + (G > 1 ? "s" : "");

  // Turning colibri on keeps the GPUs the plan uses and moves only the experts that don't fit on them (none when the
  // model already fits). Fewer GPUs is offered below, with its speed, never applied silently. Off: no offloading.
  const toggleTiers = (v: boolean) => {
    if (!r) return;
    if (!v) return patch({ offload: { ...o, on: false, experts: false } });
    // colibri keeps the KV cache on the card; the count is pinned so "Auto" can't trade GPUs for the moved experts
    patch({
      ...(state.autoN ? { autoN: false, n: r.T.G } : {}),
      offload: { ...o, on: true, experts: true, by: "pct", kv: false, pct: fitExpertShare(state, r.T.G) },
    });
  };
  const fitHere = () => r && patch({ offload: { ...o, by: "pct", kv: false, pct: fitExpertShare(state, r.T.G) } });
  const room = React.useMemo(() => (tiersOn && r ? colibriRoom(state, r) : null), [state, tiersOn, r]);
  const fewer = React.useMemo(() => (tiersOn && r && r.T.G > 1 ? colibriFewerGpus(state, r.T.G) : null), [state, tiersOn, r]);

  return (
    <Card>
      <CardTitle step={5}>Offloading to RAM or NVMe</CardTitle>
      {r ? (
        <>
          <Switch className="mt-3" checked={tiersOn} disabled={!moe} onCheckedChange={toggleTiers}>
            colibri: hot experts on the GPU, the rest in RAM or on NVMe
          </Switch>
          <Hint className="mt-1 block">
            {moe
              ? "For MoE models. Keeps your GPUs and moves only the experts that don't fit on them; the most-used ones stay on the GPU, and a token reads only the experts it picks."
              : `${model.name} is dense: every token reads every weight, so there are no experts to spread out.`}
          </Hint>
          {tiersOn && t ? (
            <div className="mt-2.5 grid gap-2 rounded-xl border border-line bg-panel-2 px-3.5 py-3 text-xs text-muted">
              {r.W_off < 0.01 ? (
                r.kvOff ? (
                  <p>
                    Every expert stays on the {chip}. Only the KV cache ({gb(r.KV_off)}) is in RAM, adding {nf(r.tOff * 1000, 1)} ms per token.
                  </p>
                ) : (
                  <p>
                    {r.fits ? `Everything fits on ${gpuName}, so every expert stays` : "Every expert is"} on the {chip} and the plan runs on {r.E.l}, as
                    without colibri. Move experts with the slider below to free GPU memory; that makes answers slower.
                  </p>
                )
              ) : (
                <p>
                  The GPU keeps {nf(t.fG * 100, 0)}% of the experts and answers {nf(t.hGpu * 100, 0)}% of the expert picks
                  {t.hRam > 0.0005 ? `, RAM ${nf(t.hRam * 100, 0)}%` : ""}
                  {t.hDisk > 0.0005 ? `, NVMe ${nf(t.hDisk * 100, 0)}%` : ""}. Each step reads ≈ {gb(t.bytesRam)} of experts{t.bytesKV > 0 ? ` and ${gb(t.bytesKV)} of KV cache` : ""} from RAM
                  {t.bytesDisk > 0 ? ` and ${gb(t.bytesDisk)} from NVMe` : ""}
                  {r.cpuExec ? ", with the CPU running those experts" : ", copied over PCIe"}, adding {nf(r.tOff * 1000, 1)} ms per token.
                  {t.fG < 0.005 ? ` The ${chip} still holds the other ${gb(r.W_gpu)} of weights (attention, embeddings): colibri only moves experts.` : ""}
                </p>
              )}
              {room ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    {room.pct === 0 ? `Everything fits on ${gpuName} with nothing moved` : `${gpuName} needs only ${room.pct}% of the experts moved`}:{" "}
                    {spd(room.r.speed)} tok/s per user instead of {spd(r.speed)}.
                  </span>
                  <Button size="sm" onClick={() => patch({ autoN: false, n: G, offload: { ...o, by: "pct", kv: false, pct: room.pct } })}>
                    {room.pct === 0 ? `Keep everything on the ${chip}` : `Move only ${room.pct}%`}
                  </Button>
                </div>
              ) : null}
              {r.ratio > 0.9 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>{r.fits ? "GPU memory is tight." : "This doesn't fit yet."}</span>
                  <Button size="sm" onClick={fitHere}>
                    Move the fewest experts that fit {gpuName}
                  </Button>
                </div>
              ) : null}
              {fewer ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    Or run on {fewer.n}× {unit} instead of {G}: {fewer.pct}% of the experts in RAM, {spd(fewer.r.speed)} tok/s per
                    user (now {spd(r.speed)}).
                  </span>
                  <Button size="sm" onClick={() => patch({ autoN: false, n: fewer.n, offload: { ...o, by: "pct", kv: false, pct: fewer.pct } })}>
                    Use {fewer.n} {r.mig ? "slice" : "GPU"}{fewer.n > 1 ? "s" : ""}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          <Switch className="mt-3" checked={o.on} onCheckedChange={(v) => set("offload.on", v)}>
            Move part of the LLM out of GPU memory
          </Switch>
          <div className={cn("transition-opacity", !o.on && "pointer-events-none opacity-45 saturate-50")} aria-disabled={!o.on}>
            <div className="mt-3 grid gap-1.5">
              <span className="text-xs font-semibold text-muted">Target</span>
              <Segmented<OffloadState["target"]>
                label="Offload target"
                value={o.target}
                onChange={(v) => set("offload.target", v)}
                options={[
                  { value: "ram", label: "System RAM" },
                  { value: "nvme", label: "NVMe" },
                ]}
              />
            </div>
            <div className="mt-3 grid gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <span className="text-xs font-semibold text-muted">{tiersOn ? "Experts kept off the GPU" : "Model weights moved"}</span>
                <Segmented<OffloadState["by"]>
                  label="Measure weights moved"
                  size="sm"
                  value={o.by}
                  onChange={(v) => set("offload.by", v)}
                  options={[
                    { value: "layers", label: tiersOn ? "By layers (--n-cpu-moe)" : "By layers" },
                    { value: "pct", label: tiersOn ? "Hottest stay (colibri)" : "By percentage" },
                  ]}
                />
              </div>
              <RangeInput
                label={tiersOn ? "Experts moved" : "Weights moved"}
                min={0}
                max={o.by === "pct" ? 100 : layers}
                value={o.by === "pct" ? o.pct : Math.min(o.layers, layers)}
                onChange={(v) => set(o.by === "pct" ? "offload.pct" : "offload.layers", v)}
              />
              <span className="text-[12.5px] font-semibold tabular-nums">
                {o.by === "pct"
                  ? `${o.pct}% of the ${tiersOn ? "experts" : "weights"}`
                  : `${tiersOn ? "Experts of " : ""}${Math.min(o.layers, layers)} of ${layers} layers`}{" "}
                · {gb(r.W_off)}
              </span>
            </div>
            {tiersOn && o.target === "nvme" ? (
              <NumberField
                className="mt-3"
                id={fid("cacheGB")}
                label="RAM caching experts (GB)"
                hint="Experts that don't fit here are read from the drive when a token picks them."
                value={o.cacheGB}
                min={0}
                max={4096}
                onCommit={(v) => set("offload.cacheGB", v ?? 0)}
              />
            ) : null}
            <Switch className="mt-3" checked={o.kv} onCheckedChange={(v) => set("offload.kv", v)}>
              KV cache (conversation memory) in RAM
            </Switch>
            <div className="mt-3 grid gap-1.5">
              <span className="text-xs font-semibold text-muted">Who works on what sits in RAM</span>
              <Segmented<OffloadState["exec"]>
                label="Who works on offloaded data"
                value={o.exec}
                onChange={(v) => set("offload.exec", v)}
                options={[
                  { value: "cpu", label: "The CPU, in RAM (llama.cpp style)" },
                  { value: "pcie", label: "The GPU, copied over PCIe" },
                ]}
              />
            </div>
            <div className="mt-3 grid gap-1.5">
              <label htmlFor={fid("host")} className="text-xs font-semibold text-muted">
                Server memory
              </label>
              <Select id={fid("host")} value={state.host} onChange={(e) => set("host", e.target.value)}>
                {Object.entries(HOSTS).map(([k, h]) => (
                  <option key={k} value={k}>
                    {h.l} · ≈ {nf(h.bw, 0)} GB/s
                  </option>
                ))}
              </Select>
            </div>
            {!tiersOn && o.on && r.offBytes > 0 ? (
              <p className="mt-2.5 text-xs text-muted">
                {gb(r.offBytes)} lives off the GPU ({gb(r.W_off)} weights{r.KV_off ? `, ${gb(r.KV_off)} KV cache` : ""}). Every new token reads it at ≈ {nf(r.offBw, 0)} GB/s
                {r.cpuExec ? " with the CPU doing that part of the work" : " across PCIe"}, adding {nf(r.tOff * 1000, 1)} ms per token.
              </p>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <Switch className="mt-3" checked={state.ftOffOn} onCheckedChange={(v) => set("ftOffOn", v)}>
            Offload to CPU RAM (DeepSpeed ZeRO-Offload style)
          </Switch>
          <div className={cn("mt-1 grid grid-cols-2 gap-x-3 sm:grid-cols-4", !state.ftOffOn && "pointer-events-none opacity-45 saturate-50")}>
            {(
              [
                ["optim", "Optimizer states"],
                ["grads", "Gradients"],
                ["weights", "Model weights"],
                ["act", "Activations"],
              ] as const
            ).map(([k, label]) => (
              <Switch key={k} className="mt-3" checked={state.ftOff[k]} onCheckedChange={(v) => set(`ftOff.${k}`, v)}>
                {label}
              </Switch>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}
