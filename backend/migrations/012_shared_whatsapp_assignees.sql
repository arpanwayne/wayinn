-- 1. Wayinn's own WhatsApp number, shared by every hotel that has not connected its own number.
--    One row only (id = 1). Filled in by the super admin under Platform → WhatsApp.
CREATE TABLE platform_integrations (
  id                        INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  whatsapp_phone_number_id  TEXT,
  whatsapp_token            TEXT,
  whatsapp_waba_id          TEXT,
  whatsapp_language         TEXT NOT NULL DEFAULT 'en',
  whatsapp_verify_token     TEXT,
  whatsapp_app_secret       TEXT,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO platform_integrations (id) VALUES (1);

-- Per hotel: the WhatsApp Business Account id (needed to create message templates from Wayinn), and whether
-- the hotel may fall back to Wayinn's shared number while it has no number of its own.
ALTER TABLE hotel_integrations ADD COLUMN whatsapp_waba_id TEXT;
ALTER TABLE hotel_integrations ADD COLUMN use_shared_whatsapp BOOLEAN NOT NULL DEFAULT true;

-- Which number a message went out on ('own' or 'shared'). A reply on the shared number is routed to the
-- hotel that last messaged that person.
ALTER TABLE notifications_outbox ADD COLUMN via TEXT;
CREATE INDEX outbox_shared_recipient_idx ON notifications_outbox (recipient, id DESC) WHERE via = 'shared';

-- Housekeeping / maintenance people added in Setup have no login, so a task assigned to one of them keeps
-- their name and WhatsApp number instead of a user id.
ALTER TABLE hk_tasks ADD COLUMN assignee_name TEXT;
ALTER TABLE hk_tasks ADD COLUMN assignee_phone TEXT;
ALTER TABLE maintenance_requests ADD COLUMN assignee_name TEXT;
ALTER TABLE maintenance_requests ADD COLUMN assignee_phone TEXT;
