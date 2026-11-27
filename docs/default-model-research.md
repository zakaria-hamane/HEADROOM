# Choosing Headroom's default LLM (November 2026)

The goal was a small, fast open-weight model that is good at RAG, tool calling and agentic RAG, is ready for production, and has a fast first token.

**Pick: Qwen3.6-35B-A3B in FP8, served with thinking off.** It replaces Gemma 4 31B as the planner's default.

## Why

- **Tool use.** It scores 85 on Artificial Analysis's τ²-Telecom with thinking off (95 with thinking on). The Qwen3.5 version of the same architecture reports BFCL-V4 67.3 and τ² 81.2 on its model card.
- **Long context.** It scores 64 on AA's long-context reasoning test with thinking off (72 with it on). Gemma 4 26B-A4B scores 66 and gpt-oss-20b 31–35.
- **Fast first token.** Only about 3B of its 36B parameters are used per token, so it reads prompts about 5× faster than a dense 31B model.
  - In Headroom's engine, an 8K-token prompt takes 0.11 s on one H100 and 0.37 s on L40S. Gemma 4 31B takes 0.63 s and 1.55 s.
  - Its KV cache is tiny: 30 of its 40 layers are linear attention.
- **Production fit.**
  - Apache-2.0 license, with an official FP8 checkpoint.
  - Mature vLLM and SGLang support: tool parser `qwen3_coder`, reasoning parser `qwen3`.
  - vLLM can enforce the exact tool-call format, and a draft-token head (MTP) is built in.
- **Default plan.** Two L40S comfortably serve 50 people asking at once:
  - 63% of memory;
  - 17.5 tok/s per user;
  - 1.15 s from question to first word, retrieval included;
  - the LLM 49% busy;
  - $1.75 per 1M tokens.

  With Gemma 4 31B the same hardware handled 25 people.

**Watch:**
- **Thinking mode.** Thinking is on by default in Qwen3.6; send `enable_thinking: false` for chat and RAG.
- **Hallucinations.** On Vectara's hallucination leaderboard the 3.5 version sits mid-pack at 10.5% (3.6 isn't listed yet). If grounding matters most, see Gemma 4 26B-A4B below.
- **Arabic.** The cards claim 201 languages but don't name Arabic: test your languages.
- **Prefix caching** for its linear-attention layers is still experimental in vLLM.

## Shortlist

**Columns:**
- **Tool use (AA τ²-Telecom):** Artificial Analysis scores, thinking off / on where both exist.
- **Hallucination:** Vectara HHEM-2.3 hallucination rate. Lower is better.
- **First token:** Headroom engine, 8K prompt, FP8 (MXFP4 for gpt-oss), on one H100 / on L40S.
- **Cells marked "not in the catalog" or "not listed":** not measured.

| Model | Active / total | License | Tool use (AA τ²-Telecom) | Vendor tool scores | Hallucination (Vectara) | Long context (AA LCR) | First token, H100 / L40S | Thinking off? |
|---|---|---|---|---|---|---|---|---|
| **Qwen3.6-35B-A3B** | 3B / 36B | Apache-2.0 | 85 / 95 | TAU3 67.2, MCP-Atlas 62.8 | not listed (3.5: 10.5%) | 64 / 72 | 0.11 s / 0.37 s | yes |
| Qwen3.5-35B-A3B | 3B / 36B | Apache-2.0 | 86 / 89 | BFCL-V4 67.3, τ² 81.2 | 10.5% | 63 / 72 | 0.11 s / 0.37 s | yes |
| Gemma 4 26B-A4B | 3.8B / 26B | Apache-2.0 | 44 (thinking on) | τ² 68.2 | **5.2%** | 66 | 0.11 s / 0.25 s | off by default |
| gpt-oss-20b | 3.6B / 21B | Apache-2.0 | 50 (low) / 60 (high) | τ-bench retail 35–55 | not listed (120b: 14.2%) | 31 / 35 | 0.14 s / 0.32 s | no (low effort only) |
| Qwen3.5-9B | 9.7B dense | Apache-2.0 | 85 / 87 | BFCL-V4 66.1, τ² 79.1 | not listed | 46 / 70 | 0.19 s / 0.47 s | yes |
| Granite 4.2 30B / 8B | dense | Apache-2.0 | — | τ³ 62.0 / 58.1, BFCL v4 61.4 / 52.4 | not listed (4.0-H Small: 5.2%) | RULER 128K 81.4 / 71.4 | not in the catalog | yes |
| Nemotron 3.5 Lightning | 3B / 32B | OpenMDW-1.1 | — (τ³-Banking 9) | Terminal-Bench 2.1 24.6 | not listed (3 Nano: 9.6%) | 60 | 0.10 s / 0.30 s | yes |
| GLM-4.7-Flash | 3.9B / 31B | MIT | 92 / 99 | τ² 79.5 | 9.3% (declines 8.4%) | 20 / 42 | 0.13 s / 0.38 s | yes |
| Gemma 4 31B (old default) | 31B dense | Apache-2.0 | 60 (thinking on) | τ² 76.9 | 7.4% | 70 | 0.63 s / 1.55 s | off by default |

**When to pick something else:**
- **Gemma 4 26B-A4B** when grounded answers matter most. It has the lowest hallucination rate of the small fast models, thinking is off by default, and it fits on one L40S.
  - Its tool calling is weaker.
  - Its vLLM tool path has open bugs: named `tool_choice` is ignored, and there's no strict tool-call format.
- **gpt-oss-20b** for the smallest footprint and lowest cost: 16 GB in MXFP4, and $0.66 per 1M tokens on one H100 in Headroom.
  - Reasoning can't be switched off.
  - Long-context scores are weak.
- **Qwen3.5-9B** for one small GPU. It has strong tool scores for its size but no official quantized checkpoint.
- **Granite 4.2** when Arabic and French must be officially supported. It's the only one here that names both, and it ships the widest set of quantized checkpoints. It's dense, so it costs more per token. It isn't in Headroom's catalog yet.

**Not recommended:**
- **Nemotron 3.5 Lightning:** the fastest on hosted APIs, but it has weak agent scores and no Arabic.
- **GLM-4.7-Flash:**
  - BF16 only.
  - Tool calls can be silently dropped when `response_format` is set.
  - About 15 s first token on hosted APIs.
- **Ministral 3:** 19–22% hallucination and τ² 27.
- **Mistral Small 4:** 119B total parameters.
- **Kimi-Linear:** no usable agent results.

## Caveats

- **Most leaderboards are stale.** BFCL (data from April 2026), Galileo's agent leaderboard and the official τ²-bench board include none of the 2026 models above. Vendor scores use different test setups (τ² vs τ³, BFCL v3 vs v4, custom prompts), so compare them within a vendor rather than across vendors.
- **Hosted-API first-token times are not your GPU's.** Artificial Analysis measures them on hosted APIs, where queueing and network dominate; that's why it shows about 3 s for the Qwen models. The Headroom numbers above are for your own GPUs.
- **Thinking mode changes everything.** It delays the first visible word by the length of the reasoning. Measure the mode you'll ship.

## Sources

Read 27 November 2026. Web search was unavailable, so pages and raw data were fetched directly.

**Model cards** (Hugging Face):
- [Qwen/Qwen3.6-35B-A3B](https://huggingface.co/Qwen/Qwen3.6-35B-A3B) · [Qwen/Qwen3.5-35B-A3B](https://huggingface.co/Qwen/Qwen3.5-35B-A3B) · [Qwen/Qwen3.5-9B](https://huggingface.co/Qwen/Qwen3.5-9B)
- [google/gemma-4-26B-A4B-it](https://huggingface.co/google/gemma-4-26B-A4B-it) · [openai/gpt-oss-20b](https://huggingface.co/openai/gpt-oss-20b) (and [arXiv 2508.10925](https://arxiv.org/abs/2508.10925))
- [ibm-granite/granite-4.2-30b](https://huggingface.co/ibm-granite/granite-4.2-30b) · [nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16) · [zai-org/GLM-4.7-Flash](https://huggingface.co/zai-org/GLM-4.7-Flash)

**Leaderboards:**
- [Artificial Analysis](https://artificialanalysis.ai/leaderboards/models)
- [Vectara hallucination leaderboard](https://github.com/vectara/hallucination-leaderboard) (updated 24 November 2026)
- [BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html)
- [τ²-bench](https://github.com/sierra-research/tau2-bench)
- [Galileo agent leaderboard](https://huggingface.co/spaces/galileo-ai/agent-leaderboard)

**Serving:**
- [vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html) (v0.34.0)
- [vLLM recipes](https://github.com/vllm-project/recipes)
- [SGLang cookbook](https://github.com/sgl-project/sglang/tree/main/docs/cookbook)
- Known issues: vLLM #50477 and #66430 (Gemma 4 tools), SGLang #42269 and #47167 (GLM tools with `response_format`)
