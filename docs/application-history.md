# Application History: a copy of every file you sent

Every application keeps a frozen copy of the files that went with it, so you
can always see exactly what a company received, even after CV Studio writes
a newer CV for the same posting.

| How you applied | Stored with the application |
| --- | --- |
| Scheduled email (Email Outbox) | The CV, the cover letter (if any) and the sent email itself as an `.eml` file, byte for byte what the recipient got. Also the sender address. |
| Online form (`npm run fill-forms`, you type `s`) | The CV and cover letter the filler attached, and a full-page screenshot of the page right after you pressed Submit. |
| Added manually, or sent outside the app | Whatever you attach with **Attach file** (PDF, Word, text, images, `.eml`, up to 10 MB each). |

## Where to find them

Open **Application History**. Each application shows how it was sent and a
button per file. PDFs and images open in a new tab; `.eml` files download and
open in Outlook, Thunderbird or Apple Mail. Links are signed and expire after
five minutes.

## Where they are stored

Private Supabase Storage bucket `application-files`, under
`<your user id>/applications/<folder>/`. Only you can read them. The
`application_files` table lists each copy with its type, size and SHA-256
checksum. Deleting an application deletes its copies too.

Copies are made right after a successful send. If storing a copy fails, the
email still counts as sent and the run log shows `history_copies_missing`.
Files you upload by hand inside a form during `fill-forms` are not known to
the filler; attach them afterwards with **Attach file**.
