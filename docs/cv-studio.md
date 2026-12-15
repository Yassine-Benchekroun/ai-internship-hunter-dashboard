# CV Studio: a tailored CV for each opportunity (free, open model)

Import your master CV as LaTeX once. For each opportunity, an open model picks
the most relevant projects and experiences, rewords their bullets, rewrites the
summary and orders your skills. The design never changes and nothing is invented.
The PDF is attached to the matching email in the Email Outbox.

## How it works

1. **Form.** `dist/cv-core.js` cuts the LaTeX into fields: each summary line,
   entry (`\projectheading`, `\resumeSubheading`, ...), bullet and skills group.
   Everything between fields (preamble, header, macros, colours, spacing,
   `projectblock` wrappers) is kept as raw text, so `render(form)` returns the
   original file byte for byte.
2. **Plan, not LaTeX.** The model receives a plain-text view of the form and the
   job, and must answer with a JSON plan that matches a schema whose ids are
   limited to your real entries and skills groups:
   `{summary: {id: text}, entries: [{id, bullets: [{n, text}]}], skills: [{group, items}]}`.
3. **Fact check.** Every reworded bullet or summary line is checked against the
   master CV: a number, tool or name that is not there reverts that field to the
   original. Unknown ids, bullets and skills are dropped. Spoken languages, soft
   skills and interests are never changed. Forced page breaks are removed.
4. **One page.** The model picks at most 2 experiences and 2 projects (3 in a
   projects-only CV) with 2 bullets each. The worker compiles with Tectonic
   (XeTeX, so `fontspec` works) and counts the pages. While the CV is longer
   than one page it cuts, in this order: skills groups the model did not pick,
   long skills lists, sections kept as written (interests, then certifications),
   extra skills groups, second bullets of the least relevant entries, then whole
   entries, compiling again after each cut. If it still does not fit, the job
   fails with *Could not fit on one page* instead of sending two pages
   (`CV_PAGE_LIMIT` changes the limit). The PDF goes to the private
   `application-files` bucket under your user id.
5. **Email.** In the Email Outbox, *Attach the CV tailored for this opportunity*
   uses the ready PDF, or queues one; the email then waits for it
   (`wait_for_cv`) and is never sent without it. If tailoring fails, the email
   fails with *Tailored CV could not be made*.

Every model call first reserves one model credit with
`automation_reserve_model_credits` (invited members, monthly limits).

## Where the model runs

`.github/workflows/cv-tailor.yml` runs every 15 minutes on GitHub's free runner.
If nothing is queued it stops after one database call. Otherwise it installs
Ollama, Tectonic and fonts (cached), and tailors up to 8 CVs per run (about 1 to
3 minutes each on the CPU runner).

| Setting | Where | Default |
| --- | --- | --- |
| `CV_MODEL` | repository variable | `qwen3:4b-instruct-2507-q4_K_M` (any Ollama tag, e.g. `qwen3:8b`) |
| `CV_MODEL_GGUF_URL` | repository variable | empty. Set it to your fine-tuned GGUF from Colab; it replaces `CV_MODEL`. |
| `HF_TOKEN` | repository secret | only if the Hugging Face repo with the GGUF is private |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | repository secrets | already set for the Email Outbox |

## Fine-tuning (optional)

`training/cv_tailor_colab.ipynb` builds a dataset with a large open teacher
(Qwen3 32B on a Colab A100), keeps only plans that pass the same fact check,
LoRA fine-tunes Qwen3 4B with Unsloth and exports a GGUF. `training/cvtailor.py`
is the Python twin of `dist/cv-core.js`; `tests/cv_core.test.mjs` checks they
give identical prompts, forms and results.

## Setup

1. Apply `supabase/migrations/20261215180000_cv_studio.sql`.
2. Dashboard → **CV Studio** → import your `.tex`, check the fields, **Save master CV**.
   Optional: turn on *Make a tailored CV automatically for every new AI draft*.
3. Tailor one opportunity and wait for the next run (or run *CV tailor* by hand
   in the Actions tab).
