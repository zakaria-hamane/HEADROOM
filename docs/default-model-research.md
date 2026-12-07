# Choosing Headroom's default plan (November 2026, LLM updated December 2026)

**Goal:** the smallest, most accurate LLM and agentic RAG models that run smoothly on **half an H100** with a fast first token.

**Pick: everything on one MIG 3g.40gb slice of an H100.**

- **LLM:** Qwen4-35B-A3B at 4-bit (NVFP4), served by vLLM with thinking off. Its 20.5B n-gram table stays in the server's RAM. It replaced Qwen3.6-35B-A3B on 7 December 2026: see the next section.
- **Embedding:** Qwen3-Embedding-0.6B.
- **Reranker:** BGE Reranker v2 M3.
- The embedding model and the reranker run inside the LLM's slice.

The default plan, as Headroom computes it:

| Setting | Value |
|---|---|
| Users | 16 asking at once |
| Context | 8K tokens per conversation |
| Memory | 88% of the slice (30.0 of 34.0 GB usable), plus 19.1 GB of n-gram table in the server's RAM |
| Speed | 74 tok/s per user |
| Question to first word | 0.36 s, retrieval included |
| LLM load | 12% busy |
| Cost | $0.83 per 1M tokens ($2.03/h: half an H100) |

The default was 25 users until Headroom counted the layers 4-bit builds keep at higher precision (28 Nov 2026: NVIDIA's Qwen3.6 file is 21.8 GB, not 20.2 GB). That took 25 users past the planner's 90% limit for a default plan (91% with Qwen3.6, 92% with Qwen4), so the default is now 16.

## December 2026: Qwen4-35B-A3B replaces Qwen3.6-35B-A3B

[Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) came out on 3 December 2026 under Apache-2.0. It is the first open model of the Qwen4 series.

**Why it is the new default:**
- **More accurate.** Artificial Analysis gives it an Intelligence Index of 25, first of 17 open models between 4B and 40B (median 11; scored at `xhigh` reasoning). Qwen says it is "comparable to the much larger Qwen 3.8 Flash Next" (AA 28).
- **Same shape and speed.** It keeps Qwen3.6's 40 layers, 256 experts, 3B active parameters and 3:1 linear-to-attention layout. On the default plan it gives 74 tok/s per user and a 0.27 s LLM first word, against 76 tok/s and 0.27 s for Qwen3.6.
- **Longer context and sparse attention.** The attention layers are now Qwen Sparse Attention: each token reads up to 2,048 chosen tokens. This allows a 1M-token context natively.
- **The extra 20.5B parameters don't need the GPU.** The 57B checkpoint adds a 20.5B n-gram embedding table, which a token reads only a few rows of. vLLM keeps it in host RAM by default: 20.5 GB in FP8, 41 GB in BF16. Headroom now counts such tables in the server's RAM, not on the GPU (catalog field `hostParams`).

**Watch:**
- **No official 4-bit build yet.** Qwen publishes BF16 and FP8. The FP8 build is 39.7 GB on the GPU, so it needs a whole H100.
  - The best-documented 4-bit build is [RadixArk/Qwen4-35B-A3B-NVFP4](https://huggingface.co/RadixArk/Qwen4-35B-A3B-NVFP4). It was made with NVIDIA Model Optimizer and matches BF16 on AIME 2025 (88.3%) and GSM8K (98.5 vs 99.0%).
  - It is validated only on Blackwell with SGLang. On H100, vLLM runs NVFP4 experts through Marlin kernels, as it did for Qwen3.6.
  - INT4 W4A16 builds (AWQ, GPTQ, AutoRound) are the other Hopper route. None publish accuracy yet.
- **The community files differ from Headroom's count.** Headroom counts Qwen4's NVFP4 weights the way NVIDIA builds its hybrid models: feed-forward and LM head in NVFP4, attention and DeltaNet in FP8, vision encoder and MTP layer in BF16. That is 22.2 GiB. The community builds keep the DeltaNet and attention layers and the shared experts in BF16. The GPU part of each file, and the slice at 16 users:
  - RadixArk NVFP4: 26.4 GB (24.6 GiB), about 95% of the planner's budget (99% at 25 users).
  - Most INT4 W4A16 builds: about 25 GB (23.3 GiB), about 92%.
  - Leanest AutoRound W4A16 build: 21.8 GB (20.3 GiB), about 83%.
  - Cutting users barely helps, since each one adds only 0.14 GB of KV cache.
  - For headroom, use a lean W4A16 build, or run the reranker on the CPU (frees 1.8 GB).
- **Server RAM.** Plan at least 20 GB of RAM for the n-gram table, per vLLM instance.
- **Thinking off.** As with Qwen3.6, set `reasoning_effort` per request when agent accuracy matters more than the first word.

The rest of this document is the November 2026 study that picked Qwen3.6-35B-A3B. Its comparisons still hold for the other models.

The previous default was 2× L40S for 50 users. It is still the "Team assistant on 2× L40S" template.

The new Hardware option **"RAG & agent models: in the LLM's slice"** is what makes this a half-GPU plan. Before, MIG plans always gave the RAG models a slice of their own (1g.10gb here), which took the plan to 5/8 of the GPU.

## The LLM

**Why Qwen3.6-35B-A3B on half an H100:**
- **Fast first word.** Only about 3B of its 36B parameters work per token. On 3/7 of an H100's compute, the LLM's share of the first word for an 8K-token prompt is about 0.27 s, with other users' prompts arriving at the same time.
- **Accurate.** It has the strongest tool use and long-context scores of the models that keep the first word under half a second there. It scores 95 / 85 on Artificial Analysis's τ²-Telecom (thinking on / off) and 72 / 64 on AA-LCR.
- **A near-lossless 4-bit build.** The FP8 build (37.5 GB) doesn't fit a 40 GB slice. NVIDIA's NVFP4 build does:
  - It lists Hopper support, with `vllm serve nvidia/Qwen3.6-35B-A3B-NVFP4 --quantization modelopt --reasoning-parser qwen3`.
  - NVIDIA's BF16 → NVFP4 results: τ²-Telecom 95.5 → 94.7, AA-LCR 62.0 → 62.0, IFBench 62.3 → 62.8.
  - It is the most downloaded 4-bit build (3.5M).
  - H100 has no FP4 tensor cores, so vLLM runs the 4-bit experts with Marlin kernels (16-bit compute) and its attention layers in FP8.
  - Headroom now picks vLLM, not TensorRT-LLM, for NVFP4 on GPUs without FP4.
- **Tiny KV cache.** 30 of its 40 layers are linear attention, so 16 users at 8K take only 2.2 GB (25 users: 3.5 GB).

**Shortlist on the default plan.** Each row is the same plan (half an H100, RAG models inside, 25 users, 8K context) with only the LLM changed:

| Model | Weights | Memory | First word | Speed per user | LLM busy | AA τ³-Banking (thinking / off) | AA-LCR (thinking / off) |
|---|---|---|---|---|---|---|---|
| **Qwen3.6-35B-A3B, NVFP4** | 20.2 GB | 86% | **0.36 s** | 56 tok/s | 16% | 9.3 / 5.4 | 71.7 / 64.3 |
| Qwen3.8-27B, INT4 | 16.9 GB | 96% | 2.10 s | 10 tok/s | 86% | **48.0 / 20.0** | **82.0 / 69.3** |
| gpt-oss-20b, MXFP4 | 11.9 GB | 59% | 0.37 s | 63 tok/s | 14% | not listed | 35 / 31 |
| Gemma 4 26B-A4B, INT4 | 13.5 GB | 75% | 0.43 s | 48 tok/s | 19% | not listed | 66 |
| Qwen3.5-9B, FP8 | 10.9 GB | 62% | 0.50 s | 51 tok/s | 17% | 7.0 (thinking) | 70 / 46 |

**Why the others lost:**
- **Qwen3.8-27B** (August 2026, dense, Apache-2.0) is the most accurate small model that fits: AA Intelligence Index v5 20.1, IFBench 79.5, and 82% of AA-Omniscience answers not hallucinated with thinking off.
  - It is dense, so it reads prompts about 8× slower than a 3B-active model. On half an H100 the first word takes 2.1 s, and 25 users keep it 86% busy.
  - Run it on a whole H100 or more when long multi-step agent tasks matter more than the first word.
  - vLLM issue #69190: INT4 builds can drop tool calls with thinking on.
- **gpt-oss-20b** is the cheapest and fastest, but its reasoning can't be switched off and its long-context scores are weak.
- **Gemma 4 26B-A4B** has the lowest hallucination rate (Vectara 5.2%), but weaker tool calling, and vLLM's tool path for it has open bugs.
- **Qwen3.5-9B** has strong tool scores for its size but weak long context with thinking off (AA-LCR 46).
- **Not run in Headroom:**
  - **Inkling-2-Mini** (17 Nov 2026, 3.4B active, AA index 20.1, Apache-2.0) would be the pick for accuracy and speed, but its vLLM support isn't ready on H100. The image lacks sm90 kernels (#69046), tool calls go missing (#70298), and its reasoning can't be fully turned off.
  - **Nanbeige4.3-33B** (AA index 20.4) is dense, with full attention in all 52 layers. Its 22.6 GB INT4 build leaves no room for KV cache on the slice.

**Watch:**
- **Thinking off costs agent accuracy.** On AA's τ³-Banking, Qwen3.6-35B-A3B falls from 9.3 to 5.4 with thinking off. For agents that must follow long policies, allow `enable_thinking` or `reasoning_effort` per request, and measure the first word in that mode.
- **The real file is larger than Headroom counted.** Headroom counted the NVFP4 weights at 20.2 GB. NVIDIA's file is 23.4 GB (21.8 GiB), because it keeps attention in FP8 and the vision encoder and MTP layer in BF16.
  - Fixed on 28 Nov 2026: Headroom now counts 21.8 GB (docs/accuracy-review.md, "Quantized MoE and hybrid checkpoints"). The shortlist table above still shows the old count, at 25 users.
  - With the real file, 25 users fill about 91% of the planner's 85% budget, so the default is now 16 users (87%).
- **Prefix caching** for the linear-attention layers is still experimental in vLLM.

## The RAG models

**How these were ranked:**
- Embedding scores were computed from the official [mteb/results](https://huggingface.co/datasets/mteb/results) data. The method reproduces Qwen3-Embedding-0.6B's card (MMTEB v2 retrieval 64.65 vs 64.64).
- "MMTEB-13" drops the five retrieval tasks that several models trained on (SpartQA, TempReasonL1, WinoGrande, Statcan, MIRACL).
- Arabic and French scores are the per-language parts of MMTEB tasks.
- Only commercially usable licenses count.

**Embedding.** Qwen3-Embedding-0.6B is the default. pplx-embed v1 0.6B (added to the catalog) is the pick for Arabic or French corpora.

| Model | Params | License | MMTEB retrieval (18 / 13 tasks) | English MTEB v2 retrieval | Arabic MLQA / MIRACL | French MIRACL |
|---|---|---|---|---|---|---|
| **Qwen3-Embedding-0.6B** | 0.6B | Apache-2.0 | 64.7 / **77.4** | **61.8** | 58.3 / 70.5 | 55.0 |
| pplx-embed v1 0.6B | 0.6B | MIT | **65.4** / 75.8 | partial | **67.0 / 77.9** | **59.9** |
| jina-embeddings-v5-text-small | 0.6B | CC-BY-NC-4.0 | 64.9 / 75.7 | 60.1 | 66.4 / 74.8 | 58.6 |
| BGE-M3 (old default) | 0.57B | MIT | 54.6 / 64.7 | partial | 62.9 / 78.9 | 59.4 |

Higher scores from microsoft/harrier-oss-v1-0.6b and nvidia/Nemotron-3-Embed-1B come from tasks they were trained on.

**Reranker.** BGE Reranker v2 M3 stays the default.

| Model | Params | License | MIRACL Arabic / French | Same-language ranking (XQuAD nDCG@1) | Notes |
|---|---|---|---|---|---|
| **BGE Reranker v2 M3** | 0.57B | Apache-2.0 | **79.2** / 58.7 | **84.7** | TEI, Infinity, vLLM. MIRACL is partly in its training data |
| Qwen3-Reranker-0.6B | 0.6B | Apache-2.0 | 76.5 / 55.7 | 61.7 | Better for English and long documents (32K context) |
| jina-reranker-v3.5 | 0.6B | **CC-BY-NC-4.0** | — | — | Most accurate (BEIR 63.2), but not for commercial use without a license |

Arabic, French and XQuAD figures are from the third-party evaluation on nlpai-lab/LAMAR-600m's card. To try next: LAMAR-600m (MIT, same architecture as BGE, better French; self-reported).

**Document parser.** It is not in the default plan, because parsing runs at ingestion and doesn't fit next to the LLM on half an H100. With OvisOCR3 the slice reaches 97%. The **"Agentic RAG + parsing"** and **"Arabic / French RAG"** presets add OvisOCR3 (added to the catalog). Give it a slice of its own, or a whole GPU, while you ingest.

| Model | Params | License | OmniDocBench v1.6 | MDPBench overall / Arabic / French |
|---|---|---|---|---|
| **OvisOCR3** | 0.85B | Apache-2.0 | **96.74** | **88.8 / 93.2** / 79.6 |
| PaddleOCR-VL-1.6 | 0.96B | Apache-2.0 | 96.34 | 78.9 / 76.2 / 78.6 |
| MinerU2.5-Pro | 1.16B | Apache-2.0 | 95.75 | 71.0 / 56.6 / 67.4 |
| GLM-OCR | 1.33B | MIT | 95.22 | 67.3 / 21.7 / 76.2 |

OvisOCR3's card pins vLLM 0.22.1. PaddleOCR-VL-1.6 has an official vLLM recipe, if that matters more.

## Caveats

- **Every speed, first-word time and memory figure here is computed by Headroom's engine, not measured on a MIG slice.**
- **Leaderboards disagree.** BFCL's public data stops at late-2025 models. Vectara doesn't list Qwen3.6, Qwen3.8 or Inkling. AA replaced τ²-Telecom with τ³-Banking for new models.
- **Thinking mode delays the first visible word** by the length of the reasoning. Measure the mode you'll ship.
- **Arabic:** MTEB has no Arabic benchmark of its own. Test your own documents.

## Sources

Read 28 November 2026. Web search was unavailable, so pages and raw data were fetched directly.

**Models:**
- Qwen: [Qwen3.6-35B-A3B](https://huggingface.co/Qwen/Qwen3.6-35B-A3B), [nvidia/Qwen3.6-35B-A3B-NVFP4](https://huggingface.co/nvidia/Qwen3.6-35B-A3B-NVFP4), [Qwen3.8-27B](https://huggingface.co/Qwen/Qwen3.8-27B), [RedHatAI/Qwen3.8-27B-INT4](https://huggingface.co/RedHatAI/Qwen3.8-27B-INT4), [Qwen3.5-9B](https://huggingface.co/Qwen/Qwen3.5-9B)
- Other LLMs: [thinkingmachines/Inkling-2-Mini](https://huggingface.co/thinkingmachines/Inkling-2-Mini), [Nanbeige/Nanbeige4.3-33B](https://huggingface.co/Nanbeige/Nanbeige4.3-33B), [google/gemma-4-26B-A4B-it](https://huggingface.co/google/gemma-4-26B-A4B-it), [openai/gpt-oss-20b](https://huggingface.co/openai/gpt-oss-20b)
- Embedding: [Qwen/Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), [perplexity-ai/pplx-embed-v1-0.6b](https://huggingface.co/perplexity-ai/pplx-embed-v1-0.6b)
- Rerankers: [BAAI/bge-reranker-v2-m3](https://huggingface.co/BAAI/bge-reranker-v2-m3), [Qwen/Qwen3-Reranker-0.6B](https://huggingface.co/Qwen/Qwen3-Reranker-0.6B), [nlpai-lab/LAMAR-600m](https://huggingface.co/nlpai-lab/LAMAR-600m), [jinaai/jina-reranker-v3.5](https://huggingface.co/jinaai/jina-reranker-v3.5)
- Parsers: [ATH-MaaS/OvisOCR3](https://huggingface.co/ATH-MaaS/OvisOCR3), [PaddlePaddle/PaddleOCR-VL-1.6](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6)

**Benchmarks:**
- [Artificial Analysis](https://artificialanalysis.ai/leaderboards/models)
- [mteb/results](https://huggingface.co/datasets/mteb/results)
- [OmniDocBench](https://github.com/opendatalab/OmniDocBench) (updated 23 November 2026)
- [MDPBench leaderboard](https://huggingface.co/spaces/Delores-Lin/MDPBench-leaderboard)
- [Vectara hallucination leaderboard](https://github.com/vectara/hallucination-leaderboard)

**Serving:**
- [vLLM recipes](https://recipes.vllm.ai)
- vLLM issues #69190 (Qwen3.8 INT4 tool calls), #69046 and #70298 (Inkling-2-Mini), #57680 (Qwen3.6 FP8 decode speed)
- [NVIDIA MIG profiles](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/supported-mig-profiles.html)
