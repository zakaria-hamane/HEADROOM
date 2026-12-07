/**
 * The model handed to the original engine (tests/fixtures/original-engine.cjs) so that its memory can be compared with
 * the port's exactly. Intended differences 1, 5 and 6 in tests/engine.parity.test.ts.
 */
import { GiB, normModel, weightsGiB, WQ, type Model } from "@/lib/engine";

export function forOriginal(m: Model, s?: { wq?: string; keep16?: boolean }): Model {
  // 6: lookup tables the runtimes keep in host RAM are not on the GPU; the original gets only the GPU-held parameters
  const gpu = m.hostParams ? { ...m, params: m.params - m.hostParams, hostParams: null } : m;
  // 1: the catalog's embedParams already holds input table + LM head; the original doubles it for untied models
  const half = gpu.tied || gpu.embedParams == null ? gpu : { ...gpu, embedParams: gpu.embedParams / 2 };
  if (!s) return half;
  // 5: published builds keep more than the embeddings at higher precision (vision encoder, MTP layer, attention in
  // some MoE and hybrid models). The original, which keeps only the embeddings, is given the embedding total that
  // gives the same weights.
  const q = WQ[s.wq as string] || WQ.bf16,
    keep16 = s.keep16 !== false;
  if (!(keep16 && q.keep16) || q.b >= 16) return half;
  const nm = normModel(gpu),
    W = weightsGiB(nm, q, keep16);
  if (W === weightsGiB({ ...nm, encoderParams: 0, mtpParams: 0 }, { b: q.b, keep16: true }, true)) return half;
  const emb = ((W * 8 * GiB) / 1e9 - nm.params * q.b) / (16 - q.b);
  return { ...gpu, embedParams: gpu.tied ? emb : emb / 2 };
}
