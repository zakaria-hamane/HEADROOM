# How accurate is Headroom? A review against published measurements

*November 2026. Every "engine" number below was run through the shipped engine (`src/lib/engine/index.ts`) using the same runtime and settings as the benchmark it is compared with.*

> **Status:** fixes 1–4 are implemented, and `tests/engine.calibration.test.ts` now checks the engine against these measurements. After the fixes, compared with the scorecard below:
>
> - **Time per token:** within −22% to +27% (was +2% to +148%).
> - **First word for FP8 models:** within −1% to +13% (was +66% to +84%).
> - **Weights:** within 1% of real checkpoints. Since 28 Nov 2026 that includes quantized MoE and hybrid builds, which keep more layers at higher precision. Group-32 AWQ builds are the exception, at −3% (see "Quantized MoE and hybrid checkpoints" below).
>
> The scorecard and the "What this means for the article" table describe the engine **before** the fixes. Fixes 5–9 are still open:
> - bandwidth efficiency and AMD prompt efficiency;
> - speech-model scaling and batching;
> - encoder parameters;
> - runtime memory defaults;
> - Docling.

## Verdict

| Area | How close it is today | Main cause |
|---|---|---|
| Memory: does it fit? | Within a few % for BF16. 3–30% too high for quantized models. | Embedding weights counted twice (bug) |
| Speed per user at 1–4 GPUs | 2–38% too slow | Bandwidth efficiency too low on NVIDIA |
| Speed per user at 8 GPUs | About 2.5× too slow | GPU-to-GPU communication model |
| Time to first word, BF16 | Within 6% | — |
| Time to first word, FP8 | 66–84% too slow | FP8 models are timed at FP16 compute speed |
| Throughput and cost per token, long prompts | **3–5× too optimistic** | Prompt processing is never charged to the GPUs |
| Embeddings, reranker, Whisper, Docling | Off by 25–60%, in both directions | Parameter count, GPU scaling, concurrency |
| Text-to-speech share of a GPU | Probably 3–5× too high | A single-stream RTX 4090 figure is reused on every GPU |

The core method holds up: a roofline with an efficiency factor, KV cache from the model config, and memory checked against usable memory. The same structure is used by published models such as GenZ, LLM-Viewer and Vidur. Most of the error comes from two things: the prompt-processing load is missing, and a handful of constants and one bug skew the numbers.

## Scorecard: engine vs measured

| Setup | Source | Measured | Engine | Error |
|---|---|---|---|---|
| Llama 3.1 8B FP8, 1× H100, 1 user, time per token | NVIDIA NIM docs (TRT-LLM) | 4.53 ms | 5.7 ms | +26% |
| Llama 3.1 8B BF16, 1× H100, 1 user | NIM docs | 6.52 ms | 8.6 ms | +32% |
| Llama 3.3 70B FP8, 2× H100, 1 user | NIM docs | 18.67 ms | 20.8 ms | +12% |
| Llama 3.3 70B FP8, 4× H100, 1 user | NIM docs | 13.99 ms | 15.0 ms | +7% |
| Llama 3.3 70B FP8, 1× H200, 4 users | InferenceMAX (TRT-LLM) | 20.12 ms | 26.7 ms | +33% |
| Llama 3.3 70B FP8, **8× H200**, 4 users | InferenceMAX (TRT-LLM) | 6.28 ms | 15.6 ms | **+148%** |
| Llama 3.3 70B FP8, 2× H100, 4 users | InferenceMAX (vLLM) | 17.44 ms | 24.0 ms | +38% |
| Llama 3.3 70B FP8, 2× H100, 64 users | InferenceMAX (vLLM) | 29.4 ms | 29.8 ms | +2% |
| Llama 3.3 70B FP8, 1× MI300X, 4 users | InferenceMAX (vLLM) | 26.64 ms | 27.9 ms | +5% |
| First token, 8B FP8, 1× H100, 20k prompt | NIM docs | 403 ms | 743 ms | **+84%** |
| First token, 70B FP8, 2× H100, 20k prompt | NIM docs | 1,833 ms | 3,051 ms | **+66%** |
| First token, 70B FP8, 4× H100, 5k prompt | NIM docs | 215 ms | 390 ms | **+81%** |
| First token, 70B BF16, 4× H100, 5k prompt | NIM docs | 368 ms | 390 ms | +6% |
| BGE-M3-class encoder, 512-token chunks, H100 | NIM (same 303M body) | 1,124/s | 570/s | −49% |
| Same, A100 80GB | NIM | 466/s | 180/s | −61% |
| One query embedding, H100 | NIM (end to end) | 5.1 ms | 2.6 ms | −49% |
| Whisper large-v3, H100, 32 streams | NVIDIA Riva docs | 370× real time | 463× | +25% |
| Whisper large-v3, L4, 32 streams | Riva docs | 77× real time | 57× | −26% |
| Granite-Docling, L40S | Docling GPU guide (64 pages in flight) | 8,640 pages/h | 11,553 (8 in flight) | +34% |

The 64-user vLLM row looks right, but only because two errors cancel. The measured 29.4 ms includes the prompts being processed alongside decoding, which the engine leaves out. The engine's bandwidth efficiency is too low, and the two roughly offset.

## Fixes, ranked by impact

### 1. Charge prompt processing to the GPUs (biggest error, for RAG especially)

**What's wrong.** "Users" are treated as sequences that decode all the time. Prompt processing only feeds the time to first word. It never reduces throughput, never raises cost per token and never appears in GPU load (`index.ts:539-570`). The stack "load" covers only the companion models (`index.ts:979-980`).

**Why it matters.** A RAG prompt has 10–30× more input than output tokens, so prompt processing is most of the work.
- In the article's setup (Llama 3.3 70B FP8, 4× H100, 64 users, 16K prompt, 512 output):
  - prompt processing is **96% of the FLOPs**;
  - at 1 question per user per minute (the stack's own `qpm` default), reading prompts alone needs **139%** of the 4 GPUs;
  - the app shows it fitting at 24.6 tok/s.
- The voice-agent template on 2× L4 needs 49%.
- Papers that model this: Sarathi-Serve, DistServe and Vidur. vLLM V1 always mixes chunked prefill into decode steps.

**Fix.** These formulas follow Sarathi-Serve and Vidur, with the M/D/1 queue from DistServe.
- Average context `L̄ = I + O/2`, used for KV reads (keep `S = I + O` for the memory check).
- Prompt tokens per decode step needed to keep `B` users fed: `c = B·I_new/O`, where `I_new` excludes prefix-cache hits.
- Step time = `max[(W + B·L̄·kv)/BW, (B·f_dec + c·f_pre)/P] + comm(B + c) + overhead`.
- Output throughput `Θ = B/step`. Requests/s `λ = Θ/O`. Cost per 1M output tokens = cost per hour / (3600·U·Θ). Also show cost per request.
- First word under load: replace "5% of users at once" with the M/D/1 queue from DistServe, `TTFT = D + λD²/(2(1−λD))`.
- Concurrency from the question rate (Little's law): `C = λ·(TTFT + O·TPOT)`. This connects the stack card's "questions per user per minute" to the LLM.

**Effect on the article's case.**
- Today: $4.77 per 1M output tokens and 24.6 tok/s per user.
- With prompts counted:
  - with today's FP16 compute assumption: **≈ $22.7 per 1M output tokens**, 5.2 tok/s per user, 0.65 requests/s;
  - with fix 2 (FP8 compute) as well: ≈ $12.8.
- At 16 users instead of 64, almost the same throughput comes with 53 ms per token. For prompt-heavy work, more concurrency buys latency, not throughput.
- Validate against `vllm bench serve` at 16k/512 before changing defaults.

### 2. FP8, INT8 and FP4 models should use their own compute speed

**What's wrong.** The compute precision defaults to FP16 for every weight format (`defaults.ts:185`, `tflopsFor` at `index.ts:394`). An FP8 W8A8 model on an H100 is timed at 989 TFLOPS instead of 1,979.

**Evidence.** In NVIDIA's NIM measurements, FP8 reads prompts **1.44–1.71× faster** than BF16, not 2×. That makes the engine's FP8 first-token times 66–84% too slow, while its BF16 times are within 6%.

**Fix.**
- When the GPU has tensor cores for the weight format, pick that precision by default (`eight` for fp8/int8 on Hopper, Ada, Blackwell and MI300; `four` for nvfp4/mxfp4 on Blackwell).
- Lower mfu for those formats to about 0.85–0.9× the BF16 value.
- On Blackwell, FP4 prompt processing measured only about 0.3–0.36 of FP4 peak.

**Effect on the article.** First word drops from 1.51 s to about 0.86 s (70B on 4× H100), and from 1.46 s to about 0.87 s (voice agent on 2× L4).

### 3. Bug: embedding weights counted twice on 101 of 138 models

**What's wrong.**
- The catalog's `embedParams` already holds input embedding plus LM head (2 × vocab × hidden) for every untied model.
- `weightsGiB` then doubles it again (`index.ts:271`), so 4 × vocab × hidden gets counted at 16-bit.
- BF16 and GGUF are unaffected, because they don't keep embeddings at 16-bit.
- The original HTML engine had the same issue (`tests/fixtures/original-engine.cjs:95`), which is why the parity tests pass.

**Effect.**

| Model | FP8 | AWQ / NVFP4 |
|---|---|---|
| Llama 3.1 8B | 9.4 → 8.5 GB (+12%) | 6.8 → 5.4 GB (+27%) |
| Qwen3 8B | +13% | +30% |
| Llama 3.3 70B | 69.6 → 67.7 GB (+3%) | +8% |

The fixed values match real checkpoint sizes:
- hugging-quants Llama 3.1 8B AWQ is 5.73 GB (5.33 GiB);
- the 70B NVFP4 checkpoint matches to within 4.5 KB.

**Fix.**
- Treat `embedParams` as the total over both matrices.
- Default it in `normModel` to `vocab × hidden × (tied ? 1 : 2)`.
- Update the parity fixture on purpose.

While there:
- Leave the input embedding out of the bytes read and the FLOPs per token. It's a lookup, not a matmul. That's about 3% for a 70B and 7% for an 8B.
- Set AWQ/GPTQ to **4.156** bits per weight (group 128, 16-bit scale + 4-bit zero), not 4.25.

### 4. GPU-to-GPU communication at 4–8 GPUs

**What's wrong.** Each all-reduce costs `2(n−1) × 5 µs` of latency (`index.ts:391-392`). At 8 GPUs that's 70 µs. For a 70B model that adds 11.2 ms per token, which is more than the whole measured step (6.3 ms on 8× H200).

**Evidence.**
- Custom and one-shot all-reduce kernels in vLLM, TRT-LLM and SGLang measure **7 µs at TP2, 10–15 µs at TP4 and 6–14 µs at TP8** for decode-sized messages:
  - vLLM PR #24111;
  - SGLang PR #22734;
  - NVIDIA's MultiShot design.
- NCCL alone is 17–21 µs at TP8.
- Latency is roughly flat in GPU count, not linear.

**Fix.**
- Use a fixed latency per all-reduce of about 7 / 10 / 12 µs (TP 2 / 4 / 8) plus the bandwidth term.
- Over PCIe with 2 GPUs (L4, L40S), use about 6–8 µs and about 13–15 GB/s effective for messages up to 1 MB, not 80% of x16.

**Effect.** The 8× H200 case drops from 15.6 ms to about 6.2 ms, against 6.3 ms measured. The article's "5.36 ms of NVLink traffic" becomes about 2–3 ms.

### 5. Efficiency constants

- **Bandwidth efficiency (`eta`, `index.ts:73-80`).**
  - Measured MBU at low batch is 0.69–0.73 on H200 and about 0.61 on H100 TP2, with about 0.54–0.61 at batch 1 for Llama 3.1 8B.
  - The engine's 0.55 (vLLM) to 0.62 (TRT-LLM) is low for NVIDIA. It's right for AMD with vLLM (0.50–0.56).
  - Suggested values: about 0.68 for vLLM, 0.70 for SGLang and 0.73 for TRT-LLM on Hopper/Blackwell, and 0.55 on MI300-class.
- **Framework spread.** Measured gaps between vLLM, SGLang and TRT-LLM are 6–13% at 1 GPU. The differences show up as step overhead and all-reduce time, not as bandwidth.
- **FP4 decode** reached only 0.37–0.42 lumped MBU on B200 and MI355X, so FP4 doesn't halve the time per token. Give FP4 its own efficiency.
- **Prompt mfu.**
  - BF16: 0.51–0.53 measured, against the engine's 0.50. Keep it.
  - FP8: about 0.45–0.5 of FP8 peak.
  - AMD with vLLM: only 0.22–0.28 at 8k/1k. Add a vendor factor of about 0.5 on ROCm.
- **Per-step overhead.** `0.8 + 0.012 × layers` ms is fine for small dense models. MoE models show a floor of about 2.5–4.5 ms per step (gpt-oss-120b at TP8), so add a per-expert-layer term.

### 6. Speech models

- **Whisper scaling.**
  - The A100 RTFx is scaled by the FP16 TFLOPS ratio (3.17× to H100).
  - Measured H100/A100 for Whisper on Riva/NIM is **1.5–1.6×**; Parakeet is 1.5–2.1×.
  - Scale autoregressive decoders by memory bandwidth (about 1.6×) or use measured ratios.
  - Update the source: the Open ASR Leaderboard now runs on H200 with batch 128–1024 (large-v3 471×, turbo 809×). 146 and 200 are the paper's A100 batch-64 figures.
- **Live Whisper.**
  - Whisper is offline-only (NIM says so) and pads to 30 s, while `N / RTFx` uses large-batch offline throughput.
  - Batch-1 RTFx is 60–90 (A100/H100), and 32 streams give 234–370.
  - For live voice, either model it as segments finalized after silence at small batch, or point to streaming models with published capacity: Parakeet-CTC-1.1B handles 160–770 streams per H100, Nemotron Streaming about 2,000.
- **Text-to-speech.**
  - A published RTF is reused **unscaled on every GPU** (`index.ts:920`). SILMA TTS's "RTF ≈ 0.12 on an RTX 4090", which carries no batch, NFE or framework details, becomes 48% of any GPU for 4 voices, L4 and H100 alike. Kokoro is a fixed 60× guess.
  - Evidence:
    - A100 → H200 at batch 1 is 1.2–2× (Open TTS Leaderboard).
    - Batching 32 requests gives 3–8× more throughput.
    - F5-TTS on TensorRT-LLM is 3.6× faster than PyTorch on the same GPU.
    - Orpheus 3B serves 16–24 real-time streams on half an H100 with TRT-LLM FP8.
  - Fix:
    - Record the GPU, batch and framework with every published figure.
    - Scale flow-matching models by compute and autoregressive ones by bandwidth.
    - Apply a batching factor for several voices.
    - Set autoregressive token rate per model (Orpheus needs about 83 tokens/s, not 75).
    - Kokoro measures 78.5× real time at batch 1 on H200 and 38.9× on A100.
  - A best guess for 4 SILMA voices on an H100 is **about 10–15%** of the GPU. That's an inference, not a measurement.

### 7. Embeddings and rerankers

- **Parameter count.** FLOPs use total parameters (`index.ts:833-835`). For BGE-M3 that includes a 265M-parameter vocabulary table, which is a lookup. NVIDIA lists BGE-M3 at **303M parameters excluding embeddings** (568M total). Use non-embedding parameters for FLOPs. Indexing then lands near the measured 1,124 chunks/s on H100.
- **Per-request floor.** Add about 4–5 ms for one query. NIM measures 5.1 ms on H100, 8 ms on L4 and 11 ms on A10G, and single queries plateau around 420/s per GPU.
- **Efficiency.** Use about 35–40% of peak when batched on H100, 50% on A100 and 30% on L4, and about 20% for a single request.
- **Reranker (20 × 448 tokens, 34 ms on H100).** It's plausible: NVIDIA's 0.5B reranker measures 44 ms for 20 × 512. But it's only right because the parameter error and the efficiency cancel. After the parameter fix, use about 20% efficiency for single requests.

### 8. Memory overheads by runtime

| Setting | Engine today | Evidence / suggested |
|---|---|---|
| Prompt chunk used for activation memory | 2048 for all | vLLM serve: 8192 on H100/H200, 2048 below 70 GB, 16384 at 160 GB+. SGLang: 8192 on 80 GB cards |
| Sampler memory | batch × vocab × 4 B | vLLM profiles `max_num_seqs` (1024 on 70 GB+ cards) × vocab × 4 B × 2–4. Logs show 1–5 GiB non-weight, non-KV memory on 8B models with a 128k vocab |
| CUDA graphs | 0.6 GB (vLLM) | 0.2–0.6 GB is right for an 8B. Use 1.5–3 GB for 70B at TP ≥ 4, MoE, or large capture sizes |
| Usable memory | 85–90% | vLLM ≥ 0.20: 0.92, and ≥ 0.34 sizes KV from free memory after warm-up. SGLang about 0.82–0.835 on 80 GB cards. TRT-LLM 0.9 of what remains after its profiling run |
| KV pages | per token | vLLM ≥ 0.34 uses 64-token blocks, TRT-LLM 32. Round each request up |

The KV-cache formulas match vLLM's source exactly:
- GQA;
- replication when TP is larger than the number of KV heads;
- the MLA latent kept whole on every GPU.

### 9. Smaller items

- **Average vs full context for KV reads.** Under 1% for RAG. About 1.8× too much KV read for reasoning workloads (1k in, 8k out). Comes free with fix 1.
- **Granite-Docling.**
  - Visual tokens: 64 per 512-px tile, so about 1,090 for a US-letter page and 830 for A4, against the engine's 1,200.
  - Measured: 8,640 pages/h on an L40S at 64 pages in flight; the engine says 11,553 at 8.
  - Default to about 64 in flight and give decode steps a fixed-overhead floor.
- **Not modeled yet:**
  - Speculative decoding: EAGLE-3 gives 1.3–1.8× at small batch and close to nothing at large batch. It doesn't help prompt-heavy RAG throughput.
  - Prefix-cache hit rate for RAG: about 50–60% in production traces, but retrieved chunks rarely form a shared prefix.
  - Contention between the LLM and companion models on the same GPU.

## What this means for the Medium article and LinkedIn post

The main argument holds: size the whole stack, because the prompt, not retrieval, dominates. The prompt result actually gets stronger, since it dominates cost as well as latency. Several specific numbers should change.

| Claim | Status | Better wording |
|---|---|---|
| "4 live voices need about 48% of a GPU. Half an H100" (the LinkedIn hook) | **Not supported.** It comes from an RTX 4090 single-stream PyTorch figure, unscaled | "a small TTS model can still cost real GPU time" with a range, or drop the hook |
| Whisper "463× real time", "4 streams ≈ 1%" | Too high. Measured 370× at 32 streams on H100, and Whisper is offline-only | "a few % of an H100 for 4 streams" |
| 1.51 s / 1.56 s to first word | FP8 models read prompts faster | about 0.9 s |
| "$4.77 per million output tokens", "MI350X at $1.77", voice agent "$2.21" | Leave out prompt processing. Several times too low for 16K prompts | recompute after fix 1, or say "decode-only cost" |
| "the stack uses about 13% of the GPUs' compute" | Leaves out the LLM's prompt reading (35–69% at 1 question/min) | include the LLM |
| "5.36 ms of it is just NVLink traffic" | Measured kernels suggest about 2–3 ms | — |
| "69.6 GB of weights" | Embedding bug | 67.7 GB |
| "BGE-M3 indexes ~570 chunks/s, embeds a question in 3 ms" | Indexing is about 2× faster, a single query slower | about 1,100 chunks/s, about 5 ms |
| "Granite-Docling ≈ 19,800 pages/hour" on H100 | Probably too high at 8 in flight | — |

## MoE expert tiers (colibri)

The colibri toggle in the Offloading card models [colibri](https://github.com/JustVugg/colibri) and llama.cpp's `--n-cpu-moe`. The dense part of a MoE model stays on the GPU, and the routed experts are split between GPU, RAM and NVMe. A token reads only the experts it picks. A tier holding a share f of the experts answers √f of the picks when the hottest experts stay on the GPU (colibri's own fit in `c/model_fit.py`), or exactly f when whole layers move. Before this, offloading read every offloaded byte on every token, which was about 7× too slow for MoE models.

| Setup (colibri README) | Measured | Engine | Error |
|---|---|---|---|
| Qwen3.6-35B-A3B Q4_K_M, all on an RTX PRO 4000 SFF (432 GB/s), decode | 104.8 tok/s | 90.3 tok/s | −14% |
| Same, 450-token prompt | 3,491 tok/s | 4,087 tok/s | +17% |
| Qwen3.6-35B-A3B int4, RTX 3070 8 GB, every expert in RAM | 30.0 tok/s | 31.3 tok/s | +4% (fitted) |
| Same with the old offload model (88% of weights) | 30.0 tok/s | 4.1 tok/s | −86% |
| DeepSeek V4 Flash int4, RTX 5080, 24 GB RAM cache, experts from NVMe | 1.5–1.6 tok/s | 1.35 tok/s | −13% |

The RTX 3070 row sets one constant: 0.4 ms per layer for handing tokens from the GPU to the CPU's experts and back (`EXPERT_HANDOFF_MS`). Without it the engine gave about 60 tok/s. The NVMe row isn't fitted. Expert reads use 40% of the drive's rated speed (`NVME_EXPERT_EFF`), in line with the 2–6.4 GB/s colibri measures on 7 GB/s drives. The SFF card's compute isn't published, so the prompt row is a rough check. All of these are in `tests/engine.calibration.test.ts`.

**Fixed on 16 Dec 2026:** with the toggle on and no experts moved, "Auto" still switched to colibri's runtime. A plan that fit on the GPU then looked slower for no reason (Qwen4-35B-A3B on a whole H100: 135 → 79 tok/s per user). "Auto" now picks colibri only once experts leave the GPU. The RAM read per step also lists experts and KV cache apart.

## Server RAM and SSD (17 Dec 2026)

Offloading moves data to the server's RAM or SSD, but the planner only recommended a RAM size and never checked that the data fits. The Hardware card now has a size and a speed for both, and the results show what the plan keeps in each (`src/lib/engine/host.ts`).

**In RAM:** the weights or experts moved there, the KV cache if it is off the GPU, the n-gram tables, the RAG & agent models set to run on the CPU, and 11 GB for the app and the system.

**On the SSD:** every model file, the KV cache if the SSD is the target without colibri, and 50 GB for the system, containers and the app. With the SSD as the target, the part of the LLM read while answering is listed apart. It grows with the share you move; the total doesn't, because those bytes come from the same files.

**Usable:** 90% of each size. A 1 TB drive counts as 931 GB, because the planner's GB are GiB and drives are sold in decimal GB.

**Auto** picks the smallest standard size that holds the plan. For RAM it also leaves room to load the whole model, so it gives the same size as before on every template (the Mac one aside: see unified memory).

**colibri with the SSD:** experts fill the RAM the rest of the plan leaves free, and the others are read from the SSD. If the RAM is sized automatically, the cache stays at 32 GB as before.

**Several copies on one server** (MIG slices, replicas) each keep their own offloaded data and n-gram tables. For a cluster the figures are for one server.

**Unified memory** (Apple, DGX Spark): the CPU and the GPU share one memory, so moving data to RAM frees nothing. The planner now counts both in that memory and says when they don't fit.

The 90%, 11 GB and 50 GB are assumptions, not measurements. All three can be changed in Advanced settings.

## Quantized MoE and hybrid checkpoints (28 Nov 2026)

**What was wrong.** The engine counted every weight except the embeddings and LM head in the 4-bit format. Published builds of MoE and hybrid models keep more than that at higher precision, so Headroom undercounted them by up to 20%. NVIDIA's NVFP4 build of the default model, Qwen3.6-35B-A3B, is 23.4 GB on disk (21.8 GiB); Headroom counted 20.2 GiB.

**What the checkpoints keep.** Read from the tensor headers of 33 quantized checkpoints and their BF16 originals (`https://huggingface.co/api/models/<id>/tree/main`, then each shard's safetensors header):
- **Vision encoder:** BF16 in every quantized build, FP8 included.
- **MTP layer:** BF16 in 4-bit builds; FP8 builds quantize it.
- **NVIDIA NVFP4, hybrid models** (Qwen3.6, Qwen3.8, Nemotron 3.5; `quant_algo: MIXED_PRECISION`): feed-forward and LM head in NVFP4, attention and linear attention in FP8.
- **NVIDIA NVFP4, MLA models** (DeepSeek V3, Kimi K2): attention in BF16.
- **AWQ / GPTQ, hybrid MoE models** (Qwen3.5 / 3.6, Qwen3-Next): only the routed experts in INT4. Dense hybrids such as Qwen3.8-27B are quantized throughout.
- **MXFP4** (gpt-oss): only the routed experts.
- **MoE models with ordinary attention** (Qwen3 30B / 235B, GLM-4.5-Air): every linear layer in the format, as Headroom already assumed.

**Fix.**
- New catalog fields `encoderParams` and `mtpParams`, measured from the checkpoints for the models that have them.
- Each 4-bit format in `WQ` carries the layouts above (`mixed`).
- The expert tiers now move the routed experts' own bytes, not their share of all parameters.
- The vision encoder and MTP layer are no longer read on every decode step: they are loaded, but text decoding without speculative decoding doesn't use them.
- The "Count the layers checkpoints keep at higher precision" switch (Advanced settings) turns all of this off: every weight in the format, as before.

| Checkpoint | File | Before | After |
|---|---|---|---|
| nvidia/Qwen3.6-35B-A3B-NVFP4 | 21.82 GiB | −7.4% | −0.2% |
| nvidia/Qwen3.8-27B-NVFP4 | 20.42 GiB | −12.0% | −0.1% |
| cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit | 23.25 GiB | −19.2% | −3.0% |
| palmfuture/Qwen3.6-35B-A3B-GPTQ-Int4 | 22.74 GiB | −17.4% | −0.8% |
| RedHatAI/Qwen3.8-27B-INT4 | 18.12 GiB | −6.5% | +0.3% |
| openai/gpt-oss-20b (MXFP4) | 12.82 GiB | −6.9% | −0.1% |
| nvidia/DeepSeek-V3-0324-NVFP4 | 394.5 GiB | −8.5% | 0.0% |
| Qwen/Qwen3.6-35B-A3B-FP8 | 34.89 GiB | −1.3% | −0.1% |
| nvidia/Llama-3.3-70B-Instruct-FP4 (dense) | 39.78 GiB | 0.0% | 0.0% |
| nvidia/Qwen3-30B-A3B-NVFP4 (ordinary attention) | 16.85 GiB | −0.2% | −0.2% |

These rows are in `tests/engine.calibration.test.ts`.

**What's left.**
- AWQ builds use group 32 or group 128. cyankiwi's group-32 experts are 4.63 bits where Headroom counts 4.16, hence −3%.
- Other builders and older recipes keep other layouts. Headroom follows the most downloaded build:
  - RedHatAI's NVFP4 Qwen3.6-35B-A3B keeps linear attention and the LM head in BF16, and is 6.6% larger than Headroom's count.
  - NVIDIA's older Qwen3.5-122B-A10B build keeps everything but the experts in BF16: −7%.
- Nemotron's experts have two matrices, not three, so the engine's expert count doesn't fit them. Its NVFP4 build stays 6% low (was 13%).
- vLLM loads the MTP layer only when MTP speculative decoding is on, and can skip the vision encoder for text-only serving. The planner counts the file, so memory is slightly conservative without them.

## Lookup tables in host RAM (n-gram and Engram memory, 7 Dec 2026)

Some new models store large lookup-only tables next to their weights:
- Qwen4-35B-A3B: 20.5B of n-gram embeddings.
- Qwen3.8-Flash-Next: 51B of n-gram embeddings.
- DeepSeek V4.1 Flash: 196.6B of Engram memory.

A token reads only a few rows of these tables. vLLM keeps them in host RAM: by default for the Qwen models, and with `--engram-config cpu_offload` in DeepSeek's recipe.

The catalog's `hostParams` field holds their size. The engine:
- leaves the tables out of GPU memory and weight reads;
- adds them to the server's RAM, at the weights' format but at least 8-bit, since the 4-bit builds keep them in FP8;
- shows them as "N-gram tables in RAM".

Counting them on the GPU overstated Qwen4-35B-A3B's FP8 weights by 19 GB (vLLM's recipe measures 39.7 GB on the GPU plus a 20.5 GB table in host RAM).

The 26 models added on 7 December 2026 have `encoderParams` and `mtpParams` read from their checkpoints' tensor headers, as above. Two are left empty:
- Apertus 1.5 (70B and 8B): the repositories are gated.
- LongCat-2.5: its MTP module holds about 135B of n-gram lookup tables. Where runtimes keep those isn't documented yet, so they count as ordinary weights, as before.

## Method and caveats

- Four research passes covered:
  - published benchmarks: InferenceMAX, MLPerf Inference v5.0/5.1, the TensorRT-LLM performance tables and NVIDIA NIM docs;
  - runtime source code and logs: vLLM v0.34, SGLang v0.5.23, TensorRT-LLM v1.3, llama.cpp;
  - serving papers;
  - speech and embedding benchmarks.
- Web search was unavailable to them, so pages were fetched directly. Some sources returned errors and were skipped (some MLCommons pages, the Neural Magic FP8 blog).
- Figures marked as inferences above (such as the SILMA estimate) are reasoned from related measurements, not measured.
- Benchmarks use specific software versions. Engine defaults move fast: vLLM changed its memory defaults twice in 2026.

## Sources

**Benchmarks**
- InferenceMAX (SemiAnalysis): https://newsletter.semianalysis.com/p/inferencemax-open-source-inference · data API https://inferencex.semianalysis.com/api/v1/benchmarks · configs https://github.com/SemiAnalysisAI/InferenceX
- MLPerf Inference v5.0 / v5.1 results: https://github.com/mlcommons/inference_results_v5.0 · https://github.com/mlcommons/inference_results_v5.1 · rules https://github.com/mlcommons/inference_policies/blob/master/inference_rules.adoc
- TensorRT-LLM performance overview: https://nvidia.github.io/TensorRT-LLM/performance/perf-overview.html
- NVIDIA NIM LLM benchmarks: https://docs.nvidia.com/nim/benchmarking/llm/1.0.0/performance.html · metrics https://docs.nvidia.com/nim/benchmarking/llm/latest/metrics.html
- Databricks, LLM Inference Performance Engineering: https://www.databricks.com/blog/llm-inference-performance-engineering-best-practices
- gpt-fast: https://github.com/pytorch-labs/gpt-fast · Hazy Research "No bubbles": https://hazyresearch.stanford.edu/blog/2025-05-27-no-bubbles

**Serving papers**
- Sarathi-Serve https://arxiv.org/abs/2403.02310 · DistServe https://arxiv.org/abs/2401.09670 · Splitwise https://arxiv.org/abs/2311.18677 · Mooncake https://arxiv.org/abs/2407.00079
- Vidur https://arxiv.org/abs/2405.05465 · GenZ https://arxiv.org/abs/2406.01698 · LLMCompass https://arxiv.org/abs/2312.03134 · LLM-Viewer https://arxiv.org/abs/2402.16363 · Mind the Memory Gap https://arxiv.org/abs/2503.08311
- SGLang RadixAttention https://arxiv.org/abs/2312.07104 · KVCache in the wild https://arxiv.org/abs/2506.02634 · CacheBlend https://arxiv.org/abs/2405.16444 · RAGCache https://arxiv.org/abs/2404.12457
- FlashAttention-3 https://arxiv.org/abs/2407.08608 · FlashInfer https://arxiv.org/abs/2501.01005 · EAGLE-3 https://arxiv.org/abs/2503.01840 · MagicDec https://arxiv.org/abs/2408.11049
- vLLM speculative decoding https://blog.vllm.ai/2024/10/17/spec-decode.html · vLLM V1 https://blog.vllm.ai/2025/01/27/v1-alpha-release.html

**Runtime source and measurements**
- vLLM memory sizing: https://github.com/vllm-project/vllm/blob/v0.34.0/vllm/v1/worker/gpu_worker.py · batch defaults https://github.com/vllm-project/vllm/blob/v0.34.0/vllm/engine/arg_utils.py · PR #38284 · all-reduce benchmarks PR #24111
- SGLang memory defaults: https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/arg_groups/memory_hook.py · MSCCL++ all-reduce PR #22734
- TensorRT-LLM memory: https://github.com/NVIDIA/TensorRT-LLM/blob/v1.3.0/tensorrt_llm/_torch/pyexecutor/_util.py · all-reduce strategy https://github.com/NVIDIA/TensorRT-LLM/blob/v1.3.0/cpp/tensorrt_llm/common/customAllReduceUtils.h
- NCCL small-message latency: https://github.com/NVIDIA/nccl/issues/1259
- Quant formats: NVFP4 https://developer.nvidia.com/blog/introducing-nvfp4-for-efficient-and-accurate-low-precision-inference/ · GGUF https://github.com/ggml-org/llama.cpp/blob/master/tools/quantize/README.md

**Speech, embeddings, parsing**
- Open ASR Leaderboard paper https://arxiv.org/abs/2510.06961 · repo https://github.com/huggingface/open_asr_leaderboard
- NVIDIA Riva ASR/TTS performance: https://docs.nvidia.com/deeplearning/riva/user-guide/docs/asr/asr-performance.html · NIM speech https://docs.nvidia.com/nim/speech/latest/reference/performances/asr/performance.html
- F5-TTS TensorRT-LLM runtime: https://github.com/SWivid/F5-TTS · SILMA TTS https://huggingface.co/silma-ai/silma-tts · Orpheus on Baseten https://www.baseten.co/library/orpheus-tts · Open TTS Leaderboard (hf-audio/open_tts_leaderboard)
- NIM text embedding performance: https://docs.nvidia.com/nim/nemo-retriever/text-embedding/latest/performance.html · Infinity benchmarks https://github.com/michaelfeil/infinity
- Docling GPU guide: https://docling-project.github.io/docling/usage/gpu/ · Granite-Docling config https://huggingface.co/ibm-granite/granite-docling-258M · SmolDocling https://arxiv.org/abs/2503.11576
