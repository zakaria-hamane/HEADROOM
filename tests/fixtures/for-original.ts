/**
 * The model handed to the original engine (tests/fixtures/original-engine.cjs) so that its memory can be compared with
 * the port's exactly. Intended differences 1 and 5 in tests/engine.parity.test.ts.
 */
import { GiB, normModel, weightsGiB, WQ, type Model } from "@/lib/engine";

export function forOriginal(m: Model, s?: { wq?: string; keep16?: boolean }): Model {
  // 1: the catalog's embedParams already holds input table + LM head; the original doubles it for untied models
  const half = m.tied || m.embedParams == null ? m : { ...m, embedParams: m.embedParams / 2 };
  if (!s) return half;
  // 5: published builds keep more than the embeddings at higher precision (vision encoder, MTP layer, attention in
  // some MoE and hybrid models). The original, which keeps only the embeddings, is given the embedding total that
  // gives the same weights.
  const q = WQ[s.wq as string] || WQ.bf16,
    keep16 = s.keep16 !== false;
  if (!(keep16 && q.keep16) || q.b >= 16) return half;
  const nm = normModel(m),
    W = weightsGiB(nm, q, keep16);
  if (W === weightsGiB({ ...nm, encoderParams: 0, mtpParams: 0 }, { b: q.b, keep16: true }, true)) return half;
  const emb = ((W * 8 * GiB) / 1e9 - nm.params * q.b) / (16 - q.b);
  return { ...m, embedParams: m.tied ? emb : emb / 2 };
}
