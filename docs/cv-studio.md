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
   `{summary: {id: text}, entries: [{id, score, bullets: [{n, score, text}]}], skills: [{group, items}]}`.
   Scores (0 to 10) say how relevant each entry and bullet is to the job; the
   model may list a couple more candidates than the CV keeps. The schema also
   caps every text (601 characters for a summary line, 401 for a bullet) and
   every list, so a model that starts repeating itself has to close its
   answer in time; a text at the cap is reverted to the original. An answer
   cut off at the token limit (3,000) is retried once with repetition
   penalised, then counts as a failed answer.
3. **Fact check.** Every reworded bullet or summary line is checked against the
   master CV: a number, tool or name that is not there reverts that field to the
   original. Unknown ids, bullets and skills are dropped. Spoken languages, soft
   skills and interests are never changed. Forced page breaks are removed.
4. **One page (optimizer).** A small knapsack optimizer (`optimize` in
   `cv-core.js`) chooses which candidate entries and how many of their bullets
   to keep: it maximises the relevance scores within a line budget, keeps at
   most 2 experiences and 2 projects (3 in a projects-only CV) with up to 2
   bullets each, and at least one of each (two projects in a projects-only CV).
   The worker compiles with Tectonic (XeTeX, so `fontspec` works) and counts the
   pages. While the CV is longer than one page it first shortens the layout
   (skills groups the model did not pick, long skills lists, sections kept as
   written such as interests and certifications, extra skills groups), then
   lowers the line budget so the optimizer drops the least relevant bullet or
   entry, compiling again after each step. If it still does not fit, the job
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

`.github/workflows/cv-tailor.yml` runs every 15 minutes on GitHub's free runner
(4 CPU cores, 16 GB memory, no GPU). If nothing is queued it stops after one
database call. Otherwise it installs Ollama, Tectonic and fonts, downloads the
main model and tailors queued CVs one at a time for up to 50 minutes (at most 8
per run; the rest stay queued for the next run).

**Which model.** With your fine-tuned GGUFs set (`CV_MODEL_GGUF_URL` and
`CV_FALLBACK_GGUF_URL`), the fine-tuned 4B makes every CV on its own. The
GitHub runner has no GPU: on it the 14B could not finish one answer within its
8 minutes, so every run lost 8 minutes before the 4B took over. The 4B takes
about 6.5 minutes per CV there, PDF included. A CV the 4B cannot answer fails
and can be queued again.

On a faster machine, set the repository variable `CV_USE_14B` to `true` to put
the 14B first again. Without the GGUFs, the stock Qwen3 14B tag answers first.
In both cases Qwen3 4B takes over:

| When | For |
| --- | --- |
| the 14B gives no answer within 8 minutes (`CV_PRIMARY_TIMEOUT_MIN`) | the rest of the run |
| the 14B is missing or fails to load (for example out of memory) | the rest of the run |
| the 14B answers with broken JSON or is cut off at the token limit twice, or names no entry of the CV | that CV only |
| less than 12 minutes are left in the run | the remaining CVs |

The 4B is downloaded only when it is first needed. CV Studio shows which model
made each CV and, for the 4B, why (for example *fallback: main model too slow*).
A 14B answer on the CPU runner can take several minutes, so expect the 4B to be
used on some runs. Each model call reserves its own credit, so a CV redone by
the 4B uses two.

| Setting | Where | Default |
| --- | --- | --- |
| `CV_MODEL` | repository variable | `qwen3:14b` |
| `CV_FALLBACK_MODEL` | repository variable | `qwen3:4b-instruct-2507-q4_K_M` (`none` turns the fallback off) |
| `CV_MODEL_GGUF_URL`, `CV_FALLBACK_GGUF_URL` | repository variables | empty. Your fine-tuned 14B and 4B GGUFs from Colab; they replace the tags. |
| `CV_USE_14B` | repository variable | empty. `true` puts the fine-tuned 14B first again |
| `CV_PRIMARY_TIMEOUT_MIN` | repository variable | `8` |
| `HF_TOKEN` | repository secret | only if the Hugging Face repo with the GGUFs is private |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | repository secrets | already set for the Email Outbox |

## Fine-tuning (optional)

`training/cv_tailor_colab.ipynb` builds one dataset and trains both models on
it. Job postings come from your saved opportunities plus public job-posting
datasets on Hugging Face (`training/jobsources.py`: old and expired postings
are fine; they are sampled across vision, NLP, data, backend, embedded,
security, research and some poor matches, in English and French, short and
long). A large open teacher (Qwen3 32B on a Colab A100) writes a scored plan
for each posting, only plans that pass the same fact check are kept, and about
10% of the postings are held out for testing. Unsloth then fine-tunes Qwen3 14B
(QLoRA) and Qwen3 4B Instruct (LoRA) on the same examples, tests both, and
exports two GGUFs. `training/cvtailor.py` is the Python twin of
`dist/cv-core.js`; `tests/cv_core.test.mjs` checks they give identical prompts,
forms, results and optimizer choices.

## Setup

1. Apply `supabase/migrations/20261215180000_cv_studio.sql`.
2. Dashboard → **CV Studio** → import your `.tex`, check the fields, **Save master CV**.
   Optional: turn on *Make a tailored CV automatically for every new AI draft*.
3. Tailor one opportunity and wait for the next run (or run *CV tailor* by hand
   in the Actions tab).
