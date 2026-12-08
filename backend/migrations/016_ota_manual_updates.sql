-- 016: OTA rates updated by hand ("manual" sites). Free, no channel manager:
-- when a rate changes in Wayinn, Wayinn writes a to-do per site (room, dates, new rate), WhatsApps the owner,
-- and the hotel types it into that site's extranet (opened from Wayinn, the hotel's own login).

ALTER TABLE ota_channels DROP CONSTRAINT IF EXISTS ota_channels_mode_check;
ALTER TABLE ota_channels ADD CONSTRAINT ota_channels_mode_check CHECK (mode IN ('auto','manual','watch'));
ALTER TABLE ota_channels ADD COLUMN extranet_url TEXT;

ALTER TABLE ota_sync ADD COLUMN last_todo_alert_at TIMESTAMPTZ;

-- What each manual site was last told to show, per room type and night (so only changes become to-dos).
CREATE TABLE ota_manual_state (
  hotel_id      BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  channel       TEXT NOT NULL,
  room_type_id  BIGINT NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  date          DATE NOT NULL,
  rate_paise    BIGINT NOT NULL,
  min_stay      INT NOT NULL,
  stop_sell     BOOLEAN NOT NULL,
  told_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hotel_id, channel, room_type_id, date)
);

CREATE TABLE ota_update_tasks (
  id            BIGSERIAL PRIMARY KEY,
  hotel_id      BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  channel       TEXT NOT NULL,
  room_type_id  BIGINT NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  date_from     DATE NOT NULL,
  date_to       DATE NOT NULL,                -- inclusive
  rate_paise    BIGINT NOT NULL,              -- before GST
  min_stay      INT NOT NULL,
  stop_sell     BOOLEAN NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','replaced')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at       TIMESTAMPTZ,
  done_by       BIGINT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX ota_update_tasks_open_idx ON ota_update_tasks (hotel_id, status, channel);
