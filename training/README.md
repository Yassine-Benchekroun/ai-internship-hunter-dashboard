# CV Tailor training (Google Colab Pro)

`cvtailor.py` is the Python twin of `dist/cv-core.js`: the same LaTeX form
parser, prompt, JSON schema, fact guard and one-page optimizer
(`tests/cv_core.test.mjs` checks they give identical results).
`jobsources.py` collects and samples job postings. `cv_tailor_colab.ipynb`:

1. parses your master CV into the form,
2. collects job postings: your saved opportunities plus public job-posting
   datasets on Hugging Face (old and expired postings are fine), sampled across
   fields, languages and lengths, with about 10% held out for testing,
3. has a large open teacher model (Qwen3 32B via Ollama) write a scored
   tailoring plan for each posting, keeping only plans that pass the fact guard,
4. fine-tunes Qwen3 14B (QLoRA, main model) and Qwen3 4B Instruct (LoRA,
   fallback) with Unsloth on the same examples and tests both,
5. exports two GGUFs and tests them the way the GitHub runner will use them.

Job descriptions and your master CV are not stored in this public repository;
the training kit zip in the project files contains them.

To use the result, upload the GGUFs to Hugging Face and set the repository
variables `CV_MODEL_GGUF_URL` (14B) and `CV_FALLBACK_GGUF_URL` (4B), plus the
secret `HF_TOKEN` for a private repo. See [docs/cv-studio.md](../docs/cv-studio.md).
