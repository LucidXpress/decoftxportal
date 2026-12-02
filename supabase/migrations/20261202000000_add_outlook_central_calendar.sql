-- Central Outlook calendar support
-- Run in Supabase SQL Editor before deploying the central-calendar code.
-- microsoft_account_email: which Microsoft account (e.g. schedule@decoftexas.com)
--   the stored Outlook tokens actually belong to.
-- outlook_event_id: the Graph event id on the central calendar for this
--   appointment, so edits/cancels can update/delete it and backfills
--   don't create duplicates.

ALTER TABLE users ADD COLUMN IF NOT EXISTS microsoft_account_email TEXT;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS outlook_event_id TEXT;

CREATE INDEX IF NOT EXISTS idx_users_microsoft_account_email ON users(microsoft_account_email);
CREATE INDEX IF NOT EXISTS idx_appointments_outlook_event_id ON appointments(outlook_event_id);
