begin;

-- Allow up to three dedicated sender accounts (slots 1, 2 and 3).
-- Each slot's mailbox password lives only in the GitHub secret
-- SENDER_<slot>_APP_PASSWORD, bound to SENDER_<slot>_ADDRESS.
alter table public.email_sender_accounts drop constraint if exists email_sender_accounts_slot_check;
alter table public.email_sender_accounts add constraint email_sender_accounts_slot_check check (slot between 1 and 3);

alter table public.scheduled_emails drop constraint if exists scheduled_emails_sender_slot_check;
alter table public.scheduled_emails add constraint scheduled_emails_sender_slot_check check (sender_slot between 1 and 3);

commit;
