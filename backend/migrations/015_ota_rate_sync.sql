-- 015: OTA rate sync. One rate change in Wayinn goes to every OTA (MakeMyTrip, Goibibo, Booking.com, Agoda…)
-- through a channel manager (Channex, white label: Wayne E Solutions' account, one "property" per hotel).
-- OTA bookings come back from the channel manager into Wayinn.
-- Brands like OYO and Treebo set the hotel's price in their own apps: they are listed as "watch only" channels,
-- Rate Guard keeps an eye on their price and alerts the owner when it falls below the room's minimum.

CREATE TABLE ota_sync (
  hotel_id             BIGINT PRIMARY KEY REFERENCES hotels(id) ON DELETE CASCADE,
  enabled              BOOLEAN NOT NULL DEFAULT FALSE,     -- owner: "send my rates to the OTAs"
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','live','paused')), -- super admin
  provider             TEXT NOT NULL DEFAULT 'channex' CHECK (provider IN ('channex')),
  property_id          TEXT,                               -- the hotel's property at the channel manager
  push_availability    BOOLEAN NOT NULL DEFAULT TRUE,      -- rooms left to sell (needs booking import to be safe)
  import_bookings      BOOLEAN NOT NULL DEFAULT TRUE,
  sync_days            INT NOT NULL DEFAULT 365 CHECK (sync_days BETWEEN 30 AND 500),
  last_sync_at         TIMESTAMPTZ,
  last_error           TEXT,
  last_booking_poll_at TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One channel manager property belongs to one hotel only (else one hotel could read another's bookings).
CREATE UNIQUE INDEX ota_sync_property_uq ON ota_sync (provider, property_id) WHERE property_id IS NOT NULL;

-- Which room type and rate plan at the channel manager each Wayinn room type is.
CREATE TABLE ota_sync_rooms (
  room_type_id     BIGINT PRIMARY KEY REFERENCES room_types(id) ON DELETE CASCADE,
  hotel_id         BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  cm_room_type_id  TEXT NOT NULL,
  cm_rate_plan_id  TEXT NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ota_sync_rooms_hotel_idx ON ota_sync_rooms (hotel_id);

-- What the channel manager was last told per room type and night, so only changes are sent.
CREATE TABLE ota_sync_state (
  hotel_id      BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  room_type_id  BIGINT NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  date          DATE NOT NULL,
  rate_paise    BIGINT,
  min_stay      INT,
  stop_sell     BOOLEAN,
  available     INT,
  sent_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_type_id, date)
);
CREATE INDEX ota_sync_state_hotel_idx ON ota_sync_state (hotel_id, date);

CREATE TABLE ota_sync_log (
  id          BIGSERIAL PRIMARY KEY,
  hotel_id    BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                  -- rates | availability | bookings | test
  status      TEXT NOT NULL CHECK (status IN ('sent','failed','dry_run')),
  items       INT NOT NULL DEFAULT 0,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ota_sync_log_hotel_idx ON ota_sync_log (hotel_id, created_at DESC);

-- Every booking revision from the channel manager (new / modified / cancelled) and what Wayinn did with it.
CREATE TABLE ota_booking_imports (
  revision_id    TEXT PRIMARY KEY,
  hotel_id       BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  cm_booking_id  TEXT NOT NULL,
  booking_id     BIGINT REFERENCES bookings(id) ON DELETE SET NULL,
  ota            TEXT,
  ota_code       TEXT,
  action         TEXT NOT NULL,               -- new | modified | cancelled
  status         TEXT NOT NULL CHECK (status IN ('imported','needs_attention','waiting')),
  note           TEXT,
  attempts       INT NOT NULL DEFAULT 1,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ota_booking_imports_hotel_idx ON ota_booking_imports (hotel_id, created_at DESC);
CREATE INDEX ota_booking_imports_cm_idx ON ota_booking_imports (hotel_id, cm_booking_id);

-- The sites the hotel sells on. auto = rates go there through the channel manager;
-- watch = the brand / site sets the price itself (OYO, Treebo): Wayinn only watches it.
CREATE TABLE ota_channels (
  hotel_id    BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  channel     TEXT NOT NULL,                  -- key as in Rate Guard: makemytrip, goibibo, oyo, treebo…
  name        TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('auto','watch')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hotel_id, channel)
);

-- One alert per watched site and stay date, so the owner is not told the same thing every price check.
CREATE TABLE ota_watch_alerts (
  hotel_id    BIGINT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  channel     TEXT NOT NULL,
  stay_date   DATE NOT NULL,
  rate_paise  BIGINT NOT NULL,                -- pre-tax price seen
  floor_paise BIGINT NOT NULL,
  alerted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hotel_id, channel, stay_date)
);
