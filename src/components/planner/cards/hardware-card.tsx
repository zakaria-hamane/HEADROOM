"use client";

import * as React from "react";
import { Card, CardTitle } from "@/components/ui/card";
import { Hint } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { usePlanner } from "@/components/planner/context";
import { Disclosure, NumberField, NumberInput, SpecGrid } from "@/components/planner/inputs";
import { Picker } from "@/components/planner/picker";
import { GPUS, SEGMENT_LABEL } from "@/lib/catalog";
import { HOSTS, migProfiles, NETS, RAM_SIZES, single, SSD_SIZES, SSD_SPEEDS, type Gpu, type HostTier } from "@/lib/engine";
import { CUSTOM_GPU_FIELDS, GPU_COUNTS } from "@/lib/planner/defaults";
import { gb, migGpuText, nf, size } from "@/lib/planner/format";
import { gpuSpecs, gpuSub } from "@/lib/planner/specs";
import { currentGpu } from "@/lib/planner/state";

const GPU_FILTERS: [string, string][] = [
  ["all", "All"],
  ["datacenter", "Data center"],
  ["workstation", "Workstation"],
  ["consumer", "Consumer"],
  ["soc", "Apple & SoC"],
  ["other", "TPU / Gaudi"],
];

export function HardwareCard() {
  const { state, gpu, results, set, patch, update, fid } = usePlanner();
  const inf = results.inf,
    ft = results.ft;
  const T = inf ? inf.T : ft!.T;
  const G = inf ? inf.T.G : ft!.G;
  const fitN = inf ? inf.fitN : ft!.fitN;

  const items = React.useMemo<Gpu[]>(
    () => (state.customGpu ? [...GPUS, { ...state.customGpu, id: "custom", vendor: "Custom", segment: "custom" }] : GPUS),
    [state.customGpu],
  );

  const editGpu = (key: keyof Gpu, v: number | null) =>
    update((s) => {
      const src = currentGpu(s);
      const base: Gpu = s.gpuId === "custom" && s.customGpu ? { ...s.customGpu } : { ...src, id: "custom", name: `${src.name} (custom)` };
      (base as unknown as Record<string, unknown>)[key] = v;
      return { ...s, customGpu: base, gpuId: "custom" };
    });

  const profiles = inf && state.hw === "single" ? migProfiles(gpu) : [];
  const mig = inf ? inf.mig : null;
  let hint = "";
  if (mig) {
    hint = state.autoN
      ? fitN
        ? `Auto picked ${G}: the smallest count that fits`
        : "The model doesn't fit in one slice: pick a larger slice or the whole GPU"
      : fitN
        ? fitN === G
          ? "The smallest count that fits"
          : `Smallest count that fits: ${fitN}`
        : "The model doesn't fit in one slice";
  } else if (state.hw === "single") {
    if (inf) {
      hint = state.autoN
        ? fitN
          ? `Auto picked ${G}: the smallest count that fits`
          : "Needs more than 16 GPUs: try a cluster"
        : fitN
          ? fitN === G
            ? "The smallest count that fits"
            : `Smallest count that fits: ${fitN}`
          : "Does not fit even on 16 GPUs";
    } else if (state.autoN) hint = fitN ? `Auto picked ${G}: the smallest count that fits` : "Needs more than 16 GPUs";
  }

  const counts = single(gpu) && !(inf && inf.mig) ? [1] : [...GPU_COUNTS];

  return (
    <Card>
      <CardTitle step={3}>Hardware</CardTitle>
      <div className="mt-3 grid gap-1.5">
        <span className="text-xs font-semibold text-muted">GPU or accelerator</span>
        <Picker<Gpu>
          ariaLabel="GPU"
          items={items}
          value={state.gpuId}
          getKey={(g) => g.id}
          label={(g) => g.name}
          right={(g) => `${nf(g.memGB || 0, 0)} GB`}
          sub={gpuSub}
          group={(g) => `${g.vendor || "Other"} · ${(SEGMENT_LABEL[g.segment || ""] || g.segment || "").toLowerCase()}`}
          text={(g) => [g.name, g.vendor, g.arch, g.id, g.memType].join(" ")}
          filters={GPU_FILTERS}
          filter={(g, f) => {
            if (f === "all" || g.id === "custom") return true;
            if (f === "soc") return g.segment === "apple" || g.segment === "edge" || !!g.unified;
            if (f === "other") return g.segment === "accelerator";
            return g.segment === f;
          }}
          onPick={(g) => set("gpuId", g.id)}
          placeholder="Search GPUs: H100, L40S, 4090, MI300X, M4…"
          buttonLabel={gpu.name}
          buttonSub={gpuSub(gpu)}
        />
      </div>
      <SpecGrid items={gpuSpecs(gpu)} />
      <Disclosure summary="Customize this GPU" defaultOpen={state.gpuId === "custom"}>
        <div className="grid grid-cols-2 gap-x-3 gap-y-2.5 sm:grid-cols-4">
          {CUSTOM_GPU_FIELDS.map((f) => (
            <div key={f.key} className="grid min-w-0 content-start gap-1.5">
              <label htmlFor={fid(`cg-${f.key}`)} className="text-xs font-semibold text-muted">
                {f.label}
              </label>
              <NumberInput
                id={fid(`cg-${f.key}`)}
                value={typeof gpu[f.key] === "number" ? (gpu[f.key] as number) : null}
                nullable
                onCommit={(v) => editGpu(f.key, v)}
              />
            </div>
          ))}
        </div>
        <p className="mt-2.5 text-xs text-muted">Editing a value creates a custom GPU, kept with the plan.</p>
      </Disclosure>

      <div className="mt-3 grid gap-1.5">
        <span className="text-xs font-semibold text-muted">Setup</span>
        <Segmented<"single" | "cluster">
          label="Setup"
          value={state.hw}
          onChange={(v) => set("hw", v)}
          options={[
            { value: "single", label: "Single server" },
            { value: "cluster", label: "Cluster" },
          ]}
        />
      </div>

      {profiles.length ? (
        <div className="mt-3 grid gap-1.5">
          <label htmlFor={fid("mig")} className="text-xs font-semibold text-muted">
            Split each GPU into slices (NVIDIA MIG)
          </label>
          <Select id={fid("mig")} value={profiles.some((p) => p.name === state.mig) ? state.mig : ""} onChange={(e) => set("mig", e.target.value)}>
            <option value="">{`Whole GPU, not split · ${nf(gpu.memGB || 0, 0)} GB · all of the compute`}</option>
            {profiles.map((p) => (
              <option key={p.name} value={p.name}>
                {`${p.name} · ${nf((gpu.memGB || 0) * p.mem, 0)} GB · ${p.smText} of the compute · up to ${p.max} per GPU`}
              </option>
            ))}
          </Select>
          <Hint>
            Each slice has its own memory, bandwidth and compute, and runs its own copy of the model. Cost and power count your share of each
            GPU.
          </Hint>
          {mig && inf && inf.st.gpuMem > 0 ? (
            <div className="mt-1.5 grid gap-1.5">
              <span className="text-xs font-semibold text-muted">RAG &amp; agent models</span>
              <Segmented<"shared" | "own">
                label="Where the RAG and agent models run"
                value={state.migRag}
                onChange={(v) => set("migRag", v)}
                options={[
                  { value: "shared", label: "In the LLM's slice" },
                  { value: "own", label: "A slice of their own" },
                ]}
              />
              <Hint>
                {state.migRag === "shared"
                  ? "They run next to the LLM, so the plan uses only the LLM's slices. With several copies, each slice keeps room for them."
                  : "They get the smallest slice that holds them, so they don't take memory from the LLM."}
              </Hint>
            </div>
          ) : null}
          {mig ? (
            <p className="font-mono text-[12.5px] text-muted">
              <b className="text-fg">
                {mig.slices} × {mig.profile.name}
              </b>{" "}
              for the LLM{mig.shared ? " and the RAG & agent models" : ""}
              {mig.rag ? (
                <>
                  {" "}
                  + <b className="text-fg">1 × {mig.rag.name}</b> for the RAG &amp; agent models
                </>
              ) : mig.ragShare ? (
                <> + a whole GPU for the RAG &amp; agent models</>
              ) : null}{" "}
              ≈ <b className="text-fg">{migGpuText(mig)}</b>
            </p>
          ) : null}
        </div>
      ) : null}

      {state.hw === "single" ? (
        <div className="mt-3 grid gap-1.5">
          <div className="flex items-center justify-between gap-2.5">
            <span className="text-xs font-semibold text-muted">{mig ? "Model copies (one per slice)" : "Number of GPUs"}</span>
            <Hint className={fitN ? "" : "text-red"}>{hint}</Hint>
          </div>
          <Segmented<number | "auto">
            label={mig ? "Model copies" : "Number of GPUs"}
            value={state.autoN ? "auto" : state.n}
            onChange={(v) => (v === "auto" ? set("autoN", true) : patch({ autoN: false, n: v }))}
            options={[
              { value: "auto", label: "Auto" },
              ...counts.map((n) => ({ value: n, label: String(n), picked: state.autoN && n === G })),
            ]}
          />
        </div>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <NumberField id={fid("nodes")} label="Nodes" value={state.nodes} integer min={1} onCommit={(v) => v != null && set("nodes", v)} />
            <NumberField id={fid("perNode")} label="GPUs per node" value={state.perNode} integer min={1} onCommit={(v) => v != null && set("perNode", v)} />
            <NumberField id={fid("tp")} label="Tensor parallel (TP)" value={state.tp} integer min={1} onCommit={(v) => v != null && set("tp", v)} />
            <NumberField id={fid("pp")} label="Pipeline parallel (PP)" value={state.pp} integer min={1} onCommit={(v) => v != null && set("pp", v)} />
          </div>
          <div className="mt-3 grid gap-1.5">
            <label htmlFor={fid("net")} className="text-xs font-semibold text-muted">
              Network between nodes
            </label>
            <Select id={fid("net")} value={state.net} onChange={(e) => set("net", e.target.value)}>
              {Object.entries(NETS).map(([k, n]) => (
                <option key={k} value={k}>
                  {n.l}
                </option>
              ))}
            </Select>
          </div>
          <p className="mt-2.5 flex flex-wrap gap-1.5 font-mono text-[12.5px] text-muted">
            <span>
              Total <b className="text-fg">{T.G} GPUs</b>
            </span>
            <span>
              · grid <b className="text-fg">{`${T.tp} TP × ${T.pp} PP × ${T.dp} DP`}</b>
            </span>
            {inf ? <span>· {inf.link.kind} inside a TP group</span> : null}
            {T.idle ? <span className="text-red">· {T.idle} idle</span> : null}
          </p>
        </>
      )}

      <ServerMemory />
    </Card>
  );
}

/** RAM and SSD of the server: size (Auto = the smallest that holds the plan) and speed. */
function ServerMemory() {
  const { state, gpu, results, set, fid } = usePlanner();
  const inf = results.inf;
  const ram = inf ? inf.host.ram : results.ft!.ram,
    ssd = inf ? inf.host.ssd : null;
  const servers = state.hw === "cluster" && state.nodes > 1;
  const per = servers ? " per server" : "";
  const speed = SSD_SPEEDS.find((x) => x.bw === state.nvme);

  const note = (t: HostTier, k: number) => {
    if (!t.fits)
      return <Hint className="text-red">{`Too small: the plan needs ${gb(t.used)} and only ${gb(t.usable)} is usable. Pick ${size(t.need, k)} or more.`}</Hint>;
    const use = `the plan uses ${nf(t.used, 1)} of ${gb(t.usable)} usable`;
    return <Hint>{t.auto ? `Auto picked ${size(t.size, k)}${t.size > t.need ? " to have room to load the model" : ""}: ${use}.` : `${use[0].toUpperCase()}${use.slice(1)}.`}</Hint>;
  };
  const sizes = (list: number[], value: number | null, k: number) =>
    (value != null && !list.includes(value) ? [...list, value].sort((a, b) => a - b) : list).map((x) => (
      <option key={x} value={x}>
        {size(x, k)}
      </option>
    ));

  return (
    <div className="mt-4 grid gap-3 border-t border-line pt-3">
      {gpu.unified ? (
        <div className="grid gap-1.5">
          <span className="text-xs font-semibold text-muted">RAM</span>
          <Hint className={ram.fits ? "" : "text-red"}>
            {`This device has one ${nf(gpu.memGB || 0, 0)} GB memory for the CPU and the GPU. Moving data to RAM frees nothing here; only the SSD does.`}
          </Hint>
        </div>
      ) : (
        <div className="grid gap-1.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1.5">
              <label htmlFor={fid("ramGB")} className="text-xs font-semibold text-muted">
                {`RAM${per}`}
              </label>
              <Select id={fid("ramGB")} value={state.ramGB ?? ""} onChange={(e) => set("ramGB", e.target.value ? +e.target.value : null)}>
                <option value="">{ram.auto ? `Auto · ${size(ram.size)}` : "Auto"}</option>
                {sizes(RAM_SIZES, state.ramGB, 1024)}
              </Select>
            </div>
            <div className="grid min-w-0 gap-1.5">
              <label htmlFor={fid("host")} className="text-xs font-semibold text-muted">
                RAM speed
              </label>
              <Select id={fid("host")} value={state.host} onChange={(e) => set("host", e.target.value)}>
                {Object.entries(HOSTS).map(([k, h]) => (
                  <option key={k} value={k}>
                    {h.l} · ≈ {nf(h.bw, 0)} GB/s
                  </option>
                ))}
              </Select>
            </div>
          </div>
          {note(ram, 1024)}
        </div>
      )}
      {ssd ? (
        <div className="grid gap-1.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1.5">
              <label htmlFor={fid("ssdGB")} className="text-xs font-semibold text-muted">
                {`SSD${per}`}
              </label>
              <Select id={fid("ssdGB")} value={state.ssdGB ?? ""} onChange={(e) => set("ssdGB", e.target.value ? +e.target.value : null)}>
                <option value="">{ssd.auto ? `Auto · ${size(ssd.size, 1000)}` : "Auto"}</option>
                {sizes(SSD_SIZES, state.ssdGB, 1000)}
              </Select>
            </div>
            <div className="grid min-w-0 gap-1.5">
              <label htmlFor={fid("ssdSpeed")} className="text-xs font-semibold text-muted">
                SSD speed
              </label>
              <Select id={fid("ssdSpeed")} value={state.nvme} onChange={(e) => set("nvme", +e.target.value)}>
                {speed ? null : <option value={state.nvme}>{`Custom · ${nf(state.nvme, 1)} GB/s`}</option>}
                {SSD_SPEEDS.map((x) => (
                  <option key={x.bw} value={x.bw}>
                    {`${x.l} · ${x.bw} GB/s`}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          {note(ssd, 1000)}
        </div>
      ) : null}
    </div>
  );
}
