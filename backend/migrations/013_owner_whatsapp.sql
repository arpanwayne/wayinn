-- Owner on WhatsApp: live alerts (new booking, check-in, check-out, cancel / no-show, payment, discount, void,
-- refund, urgent maintenance), the morning and night summaries, and commands the owner sends (STATUS, ROOMS…).
-- Settings live in hotels.settings.owner_alerts. This table only remembers what has already been sent, so an
-- event or a day's summary goes out once even with several API processes running.
--   key: 'audit:<audit_logs.id>', 'maint:<maintenance_requests.id>', 'summary:morning:<YYYY-MM-DD>', 'summary:night:<YYYY-MM-DD>'
CREATE TABLE owner_alert_log (
  hotel_id    BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  queued      INT NOT NULL DEFAULT 0,   -- messages queued (0 = event seen but that alert is switched off)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hotel_id, key)
);
CREATE INDEX owner_alert_log_time_idx ON owner_alert_log (created_at);
