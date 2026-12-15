# CV Tailor training (Google Colab Pro)

`cvtailor.py` is the Python twin of `dist/cv-core.js`: the same LaTeX form
parser, prompt, JSON schema and fact guard (`tests/cv_core.test.mjs` checks
they give identical results). `cv_tailor_colab.ipynb` uses it to:

1. parse your master CV into the form,
2. have a large open teacher model (Qwen3 32B via Ollama) write tailoring
   plans for your saved opportunities, keeping only plans that pass the fact guard,
3. LoRA fine-tune Qwen3 4B Instruct with Unsloth, evaluate it on held-out jobs,
4. export a GGUF for Ollama and test it the way the GitHub runner will use it.

Job descriptions and your master CV are not stored in this public repository;
the training kit zip in the project files contains them.

To use the result, upload the GGUF to Hugging Face and set the repository
variable `CV_MODEL_GGUF_URL` (plus secret `HF_TOKEN` for a private repo).
See [docs/cv-studio.md](../docs/cv-studio.md).
