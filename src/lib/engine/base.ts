/* Constants and helpers shared by the engine's modules. Imports nothing, so load order never matters. */

export const GiB = 1073741824;

export const STD_RAM = [16, 32, 64, 128, 256, 512, 768, 1024, 1536, 2048, 3072, 4096];

export function num(x: unknown, d: number): number {
  return typeof x === "number" && isFinite(x) ? x : d;
}

/** The first size in `list` that is at least x; past the end, a multiple of the largest. */
export function roundUp(x: number, list: number[]): number {
  for (let i = 0; i < list.length; i++) if (list[i] >= x - 1e-9) return list[i];
  const l = list[list.length - 1];
  return Math.ceil(x / l) * l;
}
