-- S.C.R.V database schema (PostgreSQL 13+).
-- Safe to run many times: the server runs it on every start.

CREATE TABLE IF NOT EXISTS settings (
  key   text PRIMARY KEY,
  value text NOT NULL
);

CREATE TABLE IF NOT EXISTS drivers (
  id            uuid PRIMARY KEY,
  nm            text NOT NULL,
  ph            text NOT NULL UNIQUE,
  active        boolean NOT NULL DEFAULT true,
  salt          text NOT NULL,
  pin_hash      text NOT NULL,
  token_version integer NOT NULL DEFAULT 0,   -- bumped on PIN change / deactivation: old sessions stop working
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz
);

CREATE TABLE IF NOT EXISTS subscribers (
  id           uuid PRIMARY KEY,
  code         text NOT NULL UNIQUE,
  nm           text NOT NULL,
  ph           text NOT NULL,
  pl           text NOT NULL,
  vt           text NOT NULL,
  pack         text NOT NULL,
  days         integer NOT NULL,
  amount       integer NOT NULL,
  pay_method   text NOT NULL,
  pay_amount   integer NOT NULL,
  pay_status   text NOT NULL CHECK (pay_status IN ('pending', 'paid', 'failed')),
  consent      jsonb NOT NULL,
  status       text NOT NULL CHECK (status IN ('pending', 'active', 'suspended')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  expires_at   timestamptz,
  updated_at   timestamptz
);

-- Numbers behind the public reference R00001, R00002, ...
CREATE SEQUENCE IF NOT EXISTS request_ref_seq;

CREATE TABLE IF NOT EXISTS requests (
  id            text PRIMARY KEY,                -- random, unguessable (used by the customer tracking screen)
  seq           bigint NOT NULL UNIQUE,          -- sort order; ref is built from it
  ref           text NOT NULL UNIQUE,
  status        text NOT NULL CHECK (status IN ('new', 'assigned', 'enroute', 'arrived', 'done', 'cancelled')),
  eta_min       integer CHECK (eta_min BETWEEN 0 AND 600),
  note          text NOT NULL DEFAULT '',
  driver_id     uuid REFERENCES drivers(id),
  fault         text NOT NULL,
  lang          text NOT NULL DEFAULT 'fr',
  lat           double precision,
  lng           double precision,
  acc           integer,
  payer_type    text NOT NULL CHECK (payer_type IN ('guest', 'subscriber')),
  subscriber_id uuid REFERENCES subscribers(id),
  payer_code    text,
  payer_nm      text NOT NULL,
  payer_ph      text NOT NULL,
  payer_pl      text NOT NULL,
  payer_vt      text NOT NULL,
  payer_consent jsonb,
  pay_method    text,
  pay_amount    integer,
  pay_status    text CHECK (pay_status IN ('pending', 'paid', 'failed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS requests_status_idx     ON requests (status);
CREATE INDEX IF NOT EXISTS requests_driver_idx     ON requests (driver_id);
CREATE INDEX IF NOT EXISTS requests_subscriber_idx ON requests (subscriber_id);
CREATE INDEX IF NOT EXISTS requests_created_idx    ON requests (created_at);

CREATE TABLE IF NOT EXISTS request_history (
  id         bigserial PRIMARY KEY,
  request_id text NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  status     text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  by         text
);
CREATE INDEX IF NOT EXISTS request_history_request_idx ON request_history (request_id, id);

-- ===== v2.1 (27/11/2026): customer feedback, history keys, online payments =====

-- Customer feedback, given on the tracking screen once the job is finished (scale set in server.js, max 10)
ALTER TABLE requests ADD COLUMN IF NOT EXISTS fb_rating  smallint CHECK (fb_rating BETWEEN 1 AND 10);
ALTER TABLE requests ADD COLUMN IF NOT EXISTS fb_comment text;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS fb_at      timestamptz;
CREATE INDEX IF NOT EXISTS requests_fb_idx ON requests (fb_at) WHERE fb_at IS NOT NULL;

-- Normalised phone and plate, to find every request of the same person or the same car
-- (0555 12 34 56, +213 555123456 and 00213555123456 all become 0555123456; "12345-120-16" becomes 1234512016)
ALTER TABLE requests ADD COLUMN IF NOT EXISTS ph_key text GENERATED ALWAYS AS (
  CASE WHEN regexp_replace(payer_ph, '\D', '', 'g') ~ '^(00)?213[0-9]{9}$'
       THEN '0' || right(regexp_replace(payer_ph, '\D', '', 'g'), 9)
       ELSE regexp_replace(payer_ph, '\D', '', 'g') END) STORED;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS pl_key text GENERATED ALWAYS AS (
  upper(regexp_replace(payer_pl, '[^A-Za-z0-9]', '', 'g'))) STORED;
CREATE INDEX IF NOT EXISTS requests_ph_key_idx ON requests (ph_key);
CREATE INDEX IF NOT EXISTS requests_pl_key_idx ON requests (pl_key);

-- Online card payments (SATIM / Chargily / test)
CREATE SEQUENCE IF NOT EXISTS payment_order_seq;
CREATE TABLE IF NOT EXISTS payments (
  id               text PRIMARY KEY,                 -- random; appears in the return URL
  provider         text NOT NULL,                    -- satim | chargily | test
  kind             text NOT NULL CHECK (kind IN ('request', 'subscription')),
  request_id       text REFERENCES requests(id),
  subscriber_id    uuid REFERENCES subscribers(id),
  amount           integer NOT NULL,                 -- DZD
  method           text NOT NULL,                    -- dahabia | cib
  status           text NOT NULL CHECK (status IN ('created', 'pending', 'paid', 'failed', 'canceled', 'error')),
  order_number     text NOT NULL UNIQUE,             -- our order number sent to the provider
  provider_ref     text,                             -- Transaction ID: SATIM orderId / Chargily checkout id
  payment_url      text,
  approval_code    text,
  provider_message text,
  raw              jsonb,                            -- last answer of the provider (audit)
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  checked_at       timestamptz,
  paid_at          timestamptz,
  CHECK ((kind = 'request') = (request_id IS NOT NULL) AND (kind = 'subscription') = (subscriber_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS payments_ref_idx ON payments (provider, provider_ref);
CREATE INDEX IF NOT EXISTS payments_created_idx ON payments (created_at);

-- ===== v2.4 (28/11/2026): admin accounts, subscription validation, code lookup =====

-- Named admin accounts (the main account "admin" logs in with ADMIN_TOKEN and is not stored here)
CREATE TABLE IF NOT EXISTS admins (
  id            uuid PRIMARY KEY,
  username      text NOT NULL UNIQUE,              -- lower case
  nm            text NOT NULL,
  salt          text NOT NULL,
  pass_hash     text NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  token_version integer NOT NULL DEFAULT 0,        -- bumped on password change / deactivation
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz,
  last_login_at timestamptz
);

-- Every new subscription waits for an admin to validate it; the code is shown to the customer only then
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS ticket       text;          -- secret the app uses to follow the validation
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS validated_at timestamptz;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS validated_by text;
CREATE UNIQUE INDEX IF NOT EXISTS subscribers_ticket_idx ON subscribers (ticket) WHERE ticket IS NOT NULL;
-- same normalisation as requests, to find a subscription again by name + phone + plate
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS ph_key text GENERATED ALWAYS AS (
  CASE WHEN regexp_replace(ph, '\D', '', 'g') ~ '^(00)?213[0-9]{9}$'
       THEN '0' || right(regexp_replace(ph, '\D', '', 'g'), 9)
       ELSE regexp_replace(ph, '\D', '', 'g') END) STORED;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS pl_key text GENERATED ALWAYS AS (
  upper(regexp_replace(pl, '[^A-Za-z0-9]', '', 'g'))) STORED;
CREATE INDEX IF NOT EXISTS subscribers_lookup_idx ON subscribers (ph_key, pl_key);

-- v2.5: intervention stations (positions), station chosen for each request, reason when an intervenant cancels
CREATE TABLE IF NOT EXISTS stations (
  id          uuid PRIMARY KEY,
  nm          text NOT NULL,
  lat         double precision NOT NULL,
  lng         double precision NOT NULL,
  place       text NOT NULL DEFAULT '',
  ph          text NOT NULL DEFAULT '',
  available   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS stations_nm_idx ON stations (lower(nm));
ALTER TABLE requests ADD COLUMN IF NOT EXISTS station_id uuid REFERENCES stations(id);
CREATE INDEX IF NOT EXISTS requests_station_idx ON requests (station_id);
ALTER TABLE requests ADD COLUMN IF NOT EXISTS cancel_reason text;
ALTER TABLE request_history ADD COLUMN IF NOT EXISTS note text;

-- v2.6: station of attribution for intervenants and admin accounts (an account with a station only sees that station)
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS station_id uuid REFERENCES stations(id);
ALTER TABLE admins ADD COLUMN IF NOT EXISTS station_id uuid REFERENCES stations(id);
CREATE INDEX IF NOT EXISTS drivers_station_idx ON drivers (station_id);

-- v2.7: proof of payment sent by the customer (Baridi Mob, Dahabia, CIB), checked by an admin
CREATE TABLE IF NOT EXISTS payment_proofs (
  id            text PRIMARY KEY,
  request_id    text REFERENCES requests(id) ON DELETE CASCADE,
  subscriber_id uuid REFERENCES subscribers(id) ON DELETE CASCADE,
  mime          text NOT NULL,
  size          int NOT NULL,
  data          bytea NOT NULL,
  status        text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'accepted', 'refused')),
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  reviewed_at   timestamptz,
  reviewed_by   text,
  CHECK ((request_id IS NULL) <> (subscriber_id IS NULL))
);
CREATE INDEX IF NOT EXISTS payment_proofs_req_idx ON payment_proofs (request_id, created_at);
CREATE INDEX IF NOT EXISTS payment_proofs_sub_idx ON payment_proofs (subscriber_id, created_at);
-- v2.7: the intervenant accepts (or refuses) an assigned mission
ALTER TABLE requests ADD COLUMN IF NOT EXISTS accepted_at timestamptz;

-- ===== v2.11: an intervenant PROPOSES himself for a request; an admin accepts or refuses =====
-- One row per (request, intervenant). The row itself is the intervenant's "initiative": it counts in his record
-- whatever the admin decides (accepted, refused, or the request went to someone else). Only a withdrawn offer does not count.
CREATE TABLE IF NOT EXISTS request_offers (
  id         bigserial PRIMARY KEY,
  request_id text NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  driver_id  uuid NOT NULL REFERENCES drivers(id),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'refused', 'withdrawn', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by text,                                  -- 'admin:<username>' | 'driver:<name>'
  note       text,
  UNIQUE (request_id, driver_id)
);
CREATE INDEX IF NOT EXISTS request_offers_driver_idx  ON request_offers (driver_id, status);
CREATE INDEX IF NOT EXISTS request_offers_pending_idx ON request_offers (request_id) WHERE status = 'pending';
