# Form filler: online applications, you press Submit

Postings that publish no application email are marked **Apply via online form**.
`scripts/fill-application-forms.mjs` opens those forms on your own computer, fills
what it knows, attaches the tailored CV, and stops. You check the form and press
Submit yourself. Each application then takes a short review instead of retyping
everything.

## What it fills

| Field | From |
| --- | --- |
| Name, email, phone, city, country, LinkedIn, GitHub, website, school, degree, start date | `.form-filler/profile.json` (you review it once) |
| CV and cover letter uploads | The latest tailored CV (and cover letter) for that posting in CV Studio, or `default_cv_path` |
| Repeated questions ("Will you require sponsorship?", "How did you hear about us?") | Answers you saved in `profile.json` |

Everything else stays empty and is outlined in **orange** in the browser.
Filled fields are outlined in green. When you type an answer into an orange
field, the filler offers to save it, so the same question is filled next time.

## What it never does

- Press Submit, Send, Confirm or any button that sends the application.
- Type a password, sign in, or create an account. On a sign-in page it pauses
  and you sign in yourself in the same window; the browser profile in
  `.form-filler/browser` keeps you signed in for next time.
- Touch a CAPTCHA or "are you human" check. It pauses; you solve it or skip.
- Open job boards whose terms forbid bots (LinkedIn, Indeed, Glassdoor,
  ReKrute, Welcome to the Jungle and others in `BLOCKED_HOSTS`).
- Overwrite a field that already has a value, tick a consent box, or answer
  gender, race, veteran, disability, salary or citizenship questions unless
  you saved that answer yourself.
- Invent text for open questions ("Why do you want to join us?").

## Supported forms

Greenhouse (including company career sites that embed it), Lever, Ashby,
SmartRecruiters and Workday, plus most plain HTML forms. Multi-step forms
(Workday, SmartRecruiters) are filled one step at a time: move to the next
step yourself and type `f` to fill it.

## Setup (once)

1. `npm install` (installs `playwright-core`; it drives the Microsoft Edge or
   Google Chrome already on your computer, nothing else is downloaded).
2. Add to `.env` in the repository folder (never committed):
   ```
   SUPABASE_URL=https://cjwsyitmoussjnjjgdsv.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=...
   ```
3. `npm run fill-forms -- --init` writes `.form-filler/profile.json` from your
   master CV. Correct every value, fill the answers you want reused, and set
   `"reviewed": true`. The filler refuses to run until you do.

## Use

```
npm run fill-forms                    # next 5 postings, best match first
npm run fill-forms -- --limit 10
npm run fill-forms -- --id <opportunity id>
npm run fill-forms -- --url <form url> --cv path/to/cv.pdf   # any form, no database
npm run fill-forms -- --browser chrome
```

For each posting the terminal shows what was filled and what is left. After
reviewing in the browser, type:

- `s` when you pressed Submit: the posting is marked **sent**, and the application is saved in **Application History** with a copy of the CV and cover letter it attached and a screenshot of the page after Submit.
- `f` to fill again (after moving to the next step, or signing in).
- `n` to go to the next posting without marking anything.
- `q` to stop.

Closed postings (Greenhouse `?error=true`, "no longer available" pages) are
skipped and reported.
