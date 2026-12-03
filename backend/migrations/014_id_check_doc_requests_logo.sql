-- 1. Guest documents remember the result of the automatic ID check:
--      ok        = reads like an ID          not_id   = a photo with no ID on it (guest asked to send it again)
--      unchecked = PDF / check switched off   pending  = WhatsApp photo still being checked
--      override  = desk saved a file that did not pass the check (who and why is in the activity log)
ALTER TABLE guest_documents ADD COLUMN id_check TEXT CHECK (id_check IN ('ok','not_id','unchecked','pending','override'));
ALTER TABLE guest_documents ADD COLUMN id_check_note TEXT;

-- 2. "Ask on WhatsApp" remembers which guest / booking asked, so the photo the guest sends back is saved on that
--    guest even when several guests share the phone number (family, travel agent, a test phone).
CREATE TABLE document_requests (
  id          BIGSERIAL PRIMARY KEY,
  hotel_id    BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  guest_id    BIGINT NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  booking_id  BIGINT REFERENCES bookings(id) ON DELETE SET NULL,
  phone       TEXT NOT NULL,                -- normalised, e.g. 919876543210
  requested_by BIGINT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX document_requests_phone_idx ON document_requests (right(phone, 10), created_at DESC);

-- 3. Hotel logo (Setup → Hotel & tax), printed on invoices. Kept out of the hotels row so it is not loaded on every request.
CREATE TABLE hotel_logos (
  hotel_id    BIGINT PRIMARY KEY REFERENCES hotels(id) ON DELETE CASCADE,
  mime_type   TEXT NOT NULL,
  data        BYTEA NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
