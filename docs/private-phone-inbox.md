# Private GitHub Phone Inbox & Interactive Application Pack

This feature keeps all opportunities, tailored CVs, cover letters, and email drafts **100% private** inside your private repository (`Yassine-Benchekroun/ai-internship-inbox`) while keeping the heavy Ollama AI runner free on the public repo.

## What arrives on your phone (GitHub Mobile)
When `auto_send_enabled` is **OFF** (or for any online-form posting):
1. The worker commits three files into your private repo under `reviews/<opportunity-id>/`:
   - `CV.pdf` (tailored CV)
   - `Cover_Letter.pdf` (tailored cover letter)
   - `apply.html` (self-contained interactive workspace)
2. It opens a private Issue mentioning you (`@Yassine-Benchekroun`) so **GitHub Mobile** sends a push notification.
3. For **email-apply** issues: reply **`approve`** to schedule and send (balanced 50/50 across Sender 1 & Sender 2), or **`reject`** to skip.
4. For **form-apply** issues: download/open `apply.html` in your browser to launch the form side-by-side, **rename** your CV & Cover Letter filenames, and **drag each PDF pill** straight into its upload box (or click Download). Reply **`done`** when submitted.

## One-time API / Token Setup (30 seconds)
Only one secret needs to be created manually in GitHub's web UI (GitHub does not allow minting Personal Access Tokens via CLI):

1. Open [GitHub Fine-Grained Tokens → New Token](https://github.com/settings/personal-access-tokens/new).
2. Set:
   - **Token name:** `ai-internship-inbox-writer`
   - **Expiration:** 90 days or 1 year
   - **Repository access:** **Only select repositories** → pick **`ai-internship-inbox`** (private)
   - **Repository permissions:**
     - **Contents:** Read and write
     - **Issues:** Read and write
3. Click **Generate token** and copy the token (`github_pat_...`).
4. Add it as a secret named **`INBOX_TOKEN`** on **`Yassine-Benchekroun/ai-internship-hunter-dashboard`** (Settings → Secrets and variables → Actions → New repository secret). (`INBOX_REPO` is already configured.)
5. In the **GitHub Mobile** app, open `Yassine-Benchekroun/ai-internship-inbox` → tap **Watch** → select **All Activity**.
