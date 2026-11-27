/* NVIDIA Multi-Instance GPU (MIG): hardware slices of one GPU, each with its own memory, memory bandwidth and SMs.
   Profiles from the NVIDIA MIG User Guide, "Supported MIG Profiles" (docs.nvidia.com/datacenter/tesla/mig-user-guide,
   updated Nov 2026). The full-GPU profile (7g / 4g / 2g = the whole card) is left out: that is the whole GPU. */

import type { Gpu } from "./types";

export interface MigProfile {
  /** nvidia-smi profile name, e.g. "3g.47gb" */
  name: string;
  /** fraction of the GPU's memory (and of its memory bandwidth and L2) */
  mem: number;
  /** fraction of the GPU's SMs */
  sm: number;
  /** SM fraction as NVIDIA writes it, e.g. "3/7" */
  smText: string;
  /** most instances of this profile on one GPU */
  max: number;
}

/** Hopper / Blackwell data-center and A100 layout: 8 memory slices, 7 compute slices. */
function layout7(names: [string, string, string, string, string]): MigProfile[] {
  return [
    { name: names[0], mem: 1 / 8, sm: 1 / 7, smText: "1/7", max: 7 },
    { name: names[1], mem: 2 / 8, sm: 1 / 7, smText: "1/7", max: 4 },
    { name: names[2], mem: 2 / 8, sm: 2 / 7, smText: "2/7", max: 3 },
    { name: names[3], mem: 4 / 8, sm: 3 / 7, smText: "3/7", max: 2 },
    { name: names[4], mem: 4 / 8, sm: 4 / 7, smText: "4/7", max: 1 },
  ];
}
const RTX_PRO_6000: MigProfile[] = [
  { name: "1g.24gb", mem: 1 / 4, sm: 1 / 4, smText: "1/4", max: 4 },
  { name: "2g.48gb", mem: 1 / 2, sm: 1 / 2, smText: "1/2", max: 2 },
];
const H100_80 = layout7(["1g.10gb", "1g.20gb", "2g.20gb", "3g.40gb", "4g.40gb"]);
const H200 = layout7(["1g.18gb", "1g.35gb", "2g.35gb", "3g.71gb", "4g.71gb"]);

/** Catalog GPU id → MIG profiles. */
export const MIG_PROFILES: Record<string, MigProfile[]> = {
  "a100-sxm-40gb": layout7(["1g.5gb", "1g.10gb", "2g.10gb", "3g.20gb", "4g.20gb"]),
  "a100-sxm-80gb": H100_80,
  "a100-pcie-80gb": H100_80,
  a30: [
    { name: "1g.6gb", mem: 1 / 4, sm: 1 / 4, smText: "1/4", max: 4 },
    { name: "2g.12gb", mem: 2 / 4, sm: 2 / 4, smText: "2/4", max: 2 },
  ],
  "h100-sxm": H100_80,
  "h100-pcie": H100_80,
  "h100-nvl": layout7(["1g.12gb", "1g.24gb", "2g.24gb", "3g.47gb", "4g.47gb"]),
  "gh200-96gb": layout7(["1g.12gb", "1g.24gb", "2g.24gb", "3g.48gb", "4g.48gb"]),
  "h200-sxm": H200,
  "h200-nvl": H200,
  b200: layout7(["1g.23gb", "1g.45gb", "2g.45gb", "3g.90gb", "4g.90gb"]),
  gb200: layout7(["1g.23gb", "1g.47gb", "2g.47gb", "3g.93gb", "4g.93gb"]),
  b300: layout7(["1g.34gb", "1g.67gb", "2g.67gb", "3g.135gb", "4g.135gb"]),
  "rtx-pro-6000-server": RTX_PRO_6000,
  "rtx-pro-6000": RTX_PRO_6000,
  "rtx-pro-6000-maxq": RTX_PRO_6000,
  "rtx-pro-5000": [{ name: "1g.24gb", mem: 1 / 2, sm: 1 / 2, smText: "1/2", max: 2 }],
  "rtx-pro-4500": [{ name: "1g.16gb", mem: 1 / 2, sm: 1 / 2, smText: "1/2", max: 2 }],
};

export function migProfiles(g: Gpu | null | undefined): MigProfile[] {
  return (g && g.id && MIG_PROFILES[g.id]) || [];
}

/** Share of the GPU a slice takes up (its larger share of memory or SMs): used for price and power. */
export function sliceShare(p: MigProfile): number {
  return Math.max(p.mem, p.sm);
}

/** A slice as a GPU of its own. Slices don't share NVLink with each other: each one runs its own model copy. */
export function sliceGpu(g: Gpu, p: MigProfile): Gpu {
  const share = sliceShare(p);
  const by = (x: number | null | undefined, f: number) => (x == null ? x : x * f);
  return {
    ...g,
    id: `${g.id}#${p.name}`,
    name: `${g.name} · MIG ${p.name}`,
    memGB: by(g.memGB, p.mem),
    bwGBs: by(g.bwGBs, p.mem),
    fp16: by(g.fp16, p.sm),
    fp8: by(g.fp8, p.sm),
    int8: by(g.int8, p.sm),
    fp4: by(g.fp4, p.sm),
    tdpW: by(g.tdpW, share),
    priceHr: by(g.priceHr, share),
    nvlinkGBs: 0,
    linkDomain: 1,
  };
}

/** Smallest slice (by share of the GPU) whose usable memory holds `gb`, or null if only a whole GPU will do. */
export function smallestSlice(g: Gpu, gb: number, usable: number): MigProfile | null {
  const fits = migProfiles(g).filter((p) => (g.memGB || 0) * p.mem * usable >= gb);
  return fits.sort((a, b) => sliceShare(a) - sliceShare(b) || a.mem - b.mem)[0] || null;
}
