/* The server around the GPUs: what a plan keeps in RAM and on the SSD, and whether the sizes chosen hold it.
   Amounts are in GiB (shown as "GB"), like GPU memory. SSDs are sold in decimal GB, so a 1 TB drive counts as 931 GiB. */

import { GiB, num, roundUp, STD_RAM } from "./base";
import type { EngineSettings, InferenceResult, StackResult } from "./index";

/** RAM sizes offered in the planner (GB). "Auto" picks from STD_RAM. */
export const RAM_SIZES = [16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096];
/** SSD sizes offered in the planner (decimal GB, as drives are sold). */
export const SSD_SIZES = [256, 512, 1000, 2000, 4000, 8000, 16000, 32000];
/** Typical sequential read speed of each kind of drive (GB/s). */
export const SSD_SPEEDS: { bw: number; l: string }[] = [
  { bw: 0.55, l: "SATA SSD" },
  { bw: 3.5, l: "NVMe PCIe 3" },
  { bw: 7, l: "NVMe PCIe 4" },
  { bw: 14, l: "NVMe PCIe 5" },
];
/** RAM colibri caches experts in, in front of the SSD, when neither a cache nor a RAM size is set (GB). */
export const DEFAULT_CACHE_GB = 32;

export type HostPartKind = "weights" | "files" | "kv" | "rag" | "app" | "tables" | "gpu";
export interface HostPart {
  kind: HostPartKind;
  name: string;
  value: number;
}

/** RAM or SSD of one server. `size` is as sold (GB of RAM, decimal GB of SSD); the rest is in GiB. */
export interface HostTier {
  size: number;
  /** no size was set: `size` is the smallest standard one that holds the plan */
  auto: boolean;
  total: number;
  usable: number;
  used: number;
  ratio: number;
  fits: boolean;
  /** the smallest size on offer that holds the plan */
  need: number;
  parts: HostPart[];
}

export interface HostPlan {
  ram: HostTier;
  ssd: HostTier;
  fits: boolean;
  /** one memory shared by the CPU and the GPU (Apple, DGX Spark): `ram` is then that memory, GPU part included */
  unified: boolean;
  /** conversations the KV cache has room for when it lives in RAM or on the SSD; null when it is on the GPU */
  maxSeqs: number | null;
}

/** GiB in one GB as each is sold */
const RAM_UNIT = 1;
const SSD_UNIT = 1e9 / GiB;

/** Share of RAM and SSD a plan may fill. */
const usableShareOf = (s: EngineSettings) => Math.min(1, Math.max(0.05, num(s.hostUsable, 0.9)));

/** Replicas' worth of offloaded data each server holds: all of a replica's on one server, half when it spans two. */
export function replicasPerServer(dp: number, servers: number): number {
  return dp >= servers ? Math.ceil(dp / servers) : dp / servers;
}

/** RAM each replica can cache experts in, in front of the SSD. A size the user typed is taken as is. Otherwise: all the
 *  usable RAM the rest of the plan leaves free, or DEFAULT_CACHE_GB when the RAM is sized automatically. */
export function expertCacheGiB(s: EngineSettings, unified: boolean, replicas: number, kvOffGiB: number, tablesGiB: number): number {
  const typed = s.offload && s.offload.cacheGB;
  if (typeof typed === "number" && isFinite(typed)) return Math.max(0, typed);
  // one shared memory: an expert cached in "RAM" takes the same memory as an expert on the GPU
  if (unified) return 0;
  if (typeof s.ramGB !== "number" || !isFinite(s.ramGB)) return DEFAULT_CACHE_GB;
  const copies = Math.max(1, replicas);
  const rest = num(s.appRam, 11) + num(s.cpuRam, 0) + tablesGiB * copies + kvOffGiB * replicas;
  return Math.max(0, s.ramGB * usableShareOf(s) - rest) / replicas;
}

/** `unit`: GiB per GB sold. `sizes` / `autoSizes`: what `need` and an automatic size are picked from. `room`: GiB an
 *  automatic size must also hold in full, headroom included (loading the model). */
function tier(
  parts: HostPart[],
  chosen: number | null | undefined,
  usableShare: number,
  unit: number,
  sizes: number[],
  autoSizes: number[],
  room = 0,
): HostTier {
  const used = parts.reduce((a, p) => a + p.value, 0),
    least = used / (usableShare * unit);
  const auto = !(typeof chosen === "number" && isFinite(chosen) && chosen > 0);
  const size = auto ? roundUp(Math.max(least, room / unit), autoSizes) : (chosen as number);
  const total = size * unit,
    usable = total * usableShare;
  return {
    size, auto, total, usable, used, ratio: used / usable, fits: used <= usable + 1e-9, need: roundUp(least, sizes),
    parts: parts.filter((p) => p.value > 0.005),
  };
}

/** RAM and SSD of one server for an inference plan. `st`: the RAG & agent models (those on the CPU live in RAM). */
export function hostPlan(s: EngineSettings, r: InferenceResult, st: Pick<StackResult, "rows" | "ram"> | null): HostPlan {
  const T = r.T,
    servers = Math.max(1, Math.ceil(T.G / Math.max(1, T.perNode))),
    share = replicasPerServer(T.dp, servers),
    copies = Math.max(1, share);
  const unified = !!r.gpu.unified;
  const usableShare = usableShareOf(s);
  const onSsd = !!(s.offload && s.offload.target === "nvme");
  const t = r.expertTier;
  // what left the GPU: experts split between RAM and SSD; without expert tiers everything goes to the target
  const wRam = (t ? t.ramGiB : onSsd ? 0 : r.W_off) * share,
    wSsd = t ? t.diskGiB : onSsd ? r.W_off : 0,
    kvOnSsd = onSsd && !t,
    kvRam = (kvOnSsd ? 0 : r.KV_off) * share,
    kvSsd = (kvOnSsd ? r.KV_off : 0) * share;
  const tables = r.hostGiB * copies,
    ragRam = st ? st.ram : 0,
    ragFiles = st ? st.rows.reduce((a, x) => a + (x.place === "api" ? 0 : x.W), 0) : 0;
  const moved = t ? "LLM experts" : "LLM weights";

  const ramParts = (middle: HostPart): HostPart[] => [
    { kind: "weights", name: moved, value: wRam },
    { kind: "kv", name: "KV cache", value: kvRam },
    middle,
    { kind: "rag", name: "RAG & agent models on the CPU", value: ragRam },
    { kind: "tables", name: "N-gram tables", value: tables },
  ];
  const app = num(s.appRam, 11);
  let ram: HostTier;
  if (unified) {
    // one memory: the GPU's part and the rest share it; the headroom kept on it covers the system and the app
    const total = num(r.gpu.memGB, 24),
      parts = ramParts({ kind: "gpu", name: "GPU part of the plan", value: r.used }),
      used = parts.reduce((a, p) => a + p.value, 0);
    ram = {
      size: total, auto: true, total, usable: r.usablePerGpu, used, ratio: used / r.usablePerGpu, fits: used <= r.usablePerGpu + 1e-9,
      need: total, parts: parts.filter((p) => p.value > 0.005),
    };
  } else {
    // "Auto" also leaves room to hold the model while it loads, as the plan's RAM always has
    const room = app + ragRam + tables + Math.max(r.W - (t ? t.diskGiB : 0) + r.other, wRam + kvRam);
    ram = tier(ramParts({ kind: "app", name: "App and system", value: app }), s.ramGB, usableShare, RAM_UNIT, RAM_SIZES, STD_RAM, room);
  }

  // the SSD holds every model file; with the SSD as the target, part of the LLM's files is also read while answering
  const ssd = tier(
    [
      { kind: "weights", name: `${moved} in use`, value: wSsd },
      { kind: "files", name: wSsd > 0.005 ? "Other LLM files" : "LLM files", value: Math.max(0, r.W + r.hostGiB - wSsd) },
      { kind: "kv", name: "KV cache", value: kvSsd },
      { kind: "app", name: "System, containers and app", value: num(s.appSsd, 50) },
      { kind: "rag", name: "RAG & agent model files", value: ragFiles },
    ],
    s.ssdGB, usableShare, SSD_UNIT, SSD_SIZES, SSD_SIZES,
  );

  // KV cache off the GPU: how many conversations its tier has room for
  let maxSeqs: number | null = null;
  if (r.kvOff && r.KV_off > 0) {
    const home = kvOnSsd ? ssd : ram,
      perSeq = r.kvUserRam * (1 - r.pre / r.S),
      others = home.used - perSeq * r.Br * share;
    maxSeqs = perSeq > 0 ? Math.max(0, Math.floor((home.usable - others) / perSeq + 1e-9)) * servers : Infinity;
  }
  return { ram, ssd, fits: ram.fits && ssd.fits, unified, maxSeqs };
}

/** RAM for a fine-tuning run: what is offloaded to it, plus data loading. "Auto" also holds the 16-bit model while it loads. */
export function finetuneRam(s: EngineSettings, f: { offRam: number; G: number; T: { perNode: number }; model: { params: number } }): HostTier {
  const servers = Math.max(1, Math.ceil(f.G / Math.max(1, f.T.perNode)));
  const load = 32;
  const pow2 = STD_RAM.filter((x) => x >= 64 && Number.isInteger(Math.log2(x)));
  return tier(
    [
      { kind: "weights", name: "Training state offloaded", value: f.offRam / servers },
      { kind: "app", name: "Data loading and system", value: load },
    ],
    s.ramGB, usableShareOf(s), RAM_UNIT, RAM_SIZES, pow2, f.offRam / servers + f.model.params * 2.2 + load,
  );
}
