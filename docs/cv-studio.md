# CV Studio: a tailored CV for each opportunity (free, open model)

Import your master CV as LaTeX once. For each opportunity, an open model picks
the most relevant projects and experiences, rewords their bullets, rewrites the
summary and orders your skills. The design never changes and nothing is invented.
The PDF is attached to the matching email in the Email Outbox, together with a
cover letter when the posting asks for one (see *Cover letters*).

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

## Cover letters

Some postings ask for a cover letter. The worker reads the posting's
description and requirements for that request in English, French, German,
Spanish, Italian and Dutch ("cover letter", "motivation letter", "lettre de
motivation", "Anschreiben", ...), and ignores postings that say no letter is
needed. In CV Studio you choose, next to the model:

| Choice | What happens |
| --- | --- |
| Only when the posting asks (default) | A letter is written for postings that ask for one. |
| For every CV | A letter is written for every tailored CV, unless the posting says not to send one. |
| Never | No letters. |

1. **Same model, same facts.** After the CV, the model that made it writes the
   letter: 3 or 4 short paragraphs (200 to 320 words) in the posting's language
   (French for French postings, otherwise English). It sees the same master CV
   view and job text as the CV plan and answers with JSON paragraphs.
2. **Fact check.** Every sentence that names a number, tool or name that is not
   in your master CV (or in the job's own organization, position and place) is
   removed. Placeholders like `[Name]` are removed too. If fewer than two
   paragraphs or 80 words are left, the letter fails.
3. **PDF.** The greeting, date, organization, *Application for <position>*,
   closing and your name and contact line are added around the paragraphs, using
   your CV's own preamble (same fonts and margins), or a plain one if that does
   not compile. It goes to `application-files` as `<id>-cover-letter.pdf`.
4. **Email.** The letter is attached to the same scheduled email as the CV, and
   the sender attaches both files.

**When it fails.** If the posting asked for a letter and it cannot be made, the
whole CV job fails (*The posting asks for a cover letter, and it could not be
made*) so the email is never sent without the letter; press *Redo*. A letter
made only because you chose *For every CV* may fail alone: the CV is still
delivered and CV Studio says the letter could not be made.

Each letter reserves one more model credit. On the GitHub runner it adds about
3 to 5 minutes with the 4B (`CV_LETTER_TIMEOUT_MIN`, default 15). CV Studio
shows a *Cover letter* button for each CV that has one, and the Email Outbox
shows it under the CV. In the Outbox you can also attach your own cover letter
PDF to any email.


## Application emails

With each tailored CV, the same model writes the application email: two short
paragraphs on why the role fits and which CV projects matter for it. It reads
the tailored CV (what is attached), so it never names a project the CV left
out, and the cover letter's fact check drops any sentence that names a tool,
number or name the CV does not state. The code, not the model, writes the
greeting, the sentence that names the attachments ("Please find my CV and
cover letter attached." or just the CV), the closing and the signature (name,
email and phone from the CV header). French postings get a French email.

The email becomes the posting's current AI draft, and an email that waits for
this CV in the outbox takes it too, but only while its text is still the
draft's own words: an email you edited is never changed. If the model's text
does not pass the check, a plain version (role, attachments, closing) is used
instead. Discovery never replaces these drafts with its template.

CVs made before this existed get their email after the queued CVs, at most
15 per runner per run (`CV_EMAIL_BACKFILL`), for postings you have not applied
to whose deadline has not passed.

## Where the model runs

`.github/workflows/cv-tailor.yml` runs every 15 minutes on GitHub's free runner
(4 CPU cores, 16 GB memory, no GPU). If nothing is queued it stops after one
database call. Otherwise it installs Ollama, Tectonic and fonts, downloads the
models the queued CVs need and tailors them one at a time for up to 80 minutes.

**Big queues (Tailor all).** The queued CVs are shared between parallel
runners, about one per 10 queued CVs and at most 8 (`CV_MAX_WORKERS`, up to
20). Each runner claims one CV at a time, so two runners never work on the
same CV. When CVs are still queued at the end of a run, the run starts the
next one itself instead of waiting for the schedule, which GitHub often skips
when it is busy. It does so only if the run made progress, so a broken setup
cannot loop. Each CV still uses one AI credit from your monthly limit; CVs
past the limit fail with "Monthly AI credits used up".

**Which model.** You pick the model for new CVs in CV Studio, next to the
Tailor buttons. The choice is saved with your CV Studio settings and used by
Tailor, Tailor all, Redo, the Email Outbox and automatic CVs.

| Model | On the GitHub runner (4 CPU cores, no GPU) | Time limit per CV |
| --- | --- | --- |
| 4B (default) | about 7 to 9 minutes per CV | 25 minutes (`CV_4B_TIMEOUT_MIN`) |
| 14B | about 11 to 13 minutes per CV, plus about 3 minutes more setup | 40 minutes (`CV_14B_TIMEOUT_MIN`) |

An answer is capped at 2,000 tokens (real ones take 650 to 1,200), so a model
that starts repeating itself is stopped early and retried within its limit.

The 14B is downloaded only when a queued CV asked for it, and a 14B CV is only
started while its time limit still fits in the run (otherwise it waits for the
next run). The 4B redoes a 14B CV when:

| When | For |
| --- | --- |
| the 14B gives no answer within its time limit | the rest of the run |
| the 14B is missing or fails to load (for example out of memory) | the rest of the run |
| the 14B answers with broken JSON or is cut off at the token limit twice, or names no entry of the CV | that CV only |

A 4B CV the 4B cannot answer fails and can be redone. CV Studio shows which
model made each CV and, for a 14B CV made by the 4B, why. Each model call
reserves its own credit, so a CV redone by the 4B uses two.

**Job match.** After the model answers, its relevance scores are blended with
how many of the job's exact tools and skills (English or French: Python,
pandas, SQL, statistics, dashboards, ...) each project, bullet and skill shows.
A project the model left out comes back when it matches the job, and the
skills groups that cover the job best are kept, with the matching skills
first. Only your master CV's own content is picked or reordered, so the fact
check still applies. The report records how many job terms matched and which
entries came back.

| Setting | Where | Default |
| --- | --- | --- |
| `CV_MODEL` | repository variable | `qwen3:14b` (the 14B) |
| `CV_FALLBACK_MODEL` | repository variable | `qwen3:4b-instruct-2507-q4_K_M` (the 4B) |
| `CV_MODEL_GGUF_URL`, `CV_FALLBACK_GGUF_URL` | repository variables | empty. Your fine-tuned 14B and 4B GGUFs from Colab; they replace the tags. |
| `CV_14B_TIMEOUT_MIN`, `CV_4B_TIMEOUT_MIN` | repository variables | `40`, `25` |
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
