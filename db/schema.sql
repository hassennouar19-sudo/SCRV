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
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS is_broadcast boolean NOT NULL DEFAULT false;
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

-- Pricing configuration: vehicle type × subscriber status × duration
CREATE TABLE IF NOT EXISTS pricing (
  id         serial PRIMARY KEY,
  vt         text NOT NULL,          -- camion, bus, car
  subscriber boolean NOT NULL,       -- true = abonné, false = non abonné
  days       integer NOT NULL,       -- 1, 15, 30
  amount     integer NOT NULL,       -- price in DA
  UNIQUE (vt, subscriber, days)
);

-- Seed default prices (do nothing if rows already exist)
INSERT INTO pricing (vt, subscriber, days, amount) VALUES
  ('camion', true, 1, 500),  ('camion', true, 15, 5000),  ('camion', true, 30, 9000),
  ('bus',    true, 1, 400),  ('bus',    true, 15, 4000),  ('bus',    true, 30, 7000),
  ('car',    true, 1, 250),  ('car',    true, 15, 2500),  ('car',    true, 30, 5000),
  ('camion', false, 1, 3000), ('camion', false, 15, 0),    ('camion', false, 30, 0),
  ('bus',    false, 1, 2500), ('bus',    false, 15, 0),    ('bus',    false, 30, 0),
  ('car',    false, 1, 2000), ('car',    false, 15, 0),    ('car',    false, 30, 0)
ON CONFLICT DO NOTHING;

-- Vehicle types used by the customer request form; keep legacy 'camion' rows for compatibility.
INSERT INTO pricing (vt, subscriber, days, amount) VALUES
  ('truck', true, 1, 500), ('truck', true, 15, 5000), ('truck', true, 30, 9000),
  ('truck', false, 1, 3000), ('truck', false, 15, 0), ('truck', false, 30, 0),
  ('suv', true, 1, 250), ('suv', true, 15, 2500), ('suv', true, 30, 5000),
  ('suv', false, 1, 2000), ('suv', false, 15, 0), ('suv', false, 30, 0),
  ('van', true, 1, 250), ('van', true, 15, 2500), ('van', true, 30, 5000),
  ('van', false, 1, 2000), ('van', false, 15, 0), ('van', false, 30, 0)
ON CONFLICT (vt, subscriber, days) DO NOTHING;

-- Per-fault non-subscriber intervention pricing. Existing vehicle-only prices are
-- copied as initial defaults for every fault; administrators can then customize each cell.
CREATE TABLE IF NOT EXISTS non_subscriber_fault_pricing (
  vt text NOT NULL CHECK (vt IN ('car','suv','van','truck','bus')),
  fault text NOT NULL CHECK (fault IN ('flat','batt','fuel','mech','elec','tow','other')),
  amount integer NOT NULL CHECK (amount >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (vt, fault)
);
INSERT INTO non_subscriber_fault_pricing (vt, fault, amount)
SELECT v.vt, f.fault, COALESCE((SELECT p.amount FROM pricing p WHERE p.vt=v.vt AND p.subscriber=false AND p.days=1 ORDER BY p.id DESC LIMIT 1), 2000)
FROM (VALUES ('car'),('suv'),('van'),('truck'),('bus')) AS v(vt)
CROSS JOIN (VALUES ('flat'),('batt'),('fuel'),('mech'),('elec'),('tow'),('other')) AS f(fault)
ON CONFLICT (vt, fault) DO NOTHING;

-- Unified subscription formulas: each formula has its own price for every vehicle and duration.
CREATE TABLE IF NOT EXISTS subscription_formulas (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO subscription_formulas (id,name) VALUES
  (1,'Dépannage uniquement'),
  (2,'Dépannage + pièces au prix d’achat'),
  (3,'Dépannage + pièces au prix d’achat + remorquage')
ON CONFLICT (id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('subscription_formulas','id'), GREATEST((SELECT COALESCE(MAX(id),3) FROM subscription_formulas),3), true);

CREATE TABLE IF NOT EXISTS subscription_pack_pricing (
  formula integer NOT NULL REFERENCES subscription_formulas(id),
  vt text NOT NULL DEFAULT 'car',
  days integer NOT NULL CHECK (days IN (1,7,30)),
  amount integer NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (formula, vt, days)
);
ALTER TABLE subscription_pack_pricing ADD COLUMN IF NOT EXISTS vt text NOT NULL DEFAULT 'car';
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='subscription_pack_pricing'::regclass AND contype='c' AND pg_get_constraintdef(oid) ILIKE '%formula%' LOOP
    EXECUTE format('ALTER TABLE subscription_pack_pricing DROP CONSTRAINT %I',c.conname);
  END LOOP;
END $$;
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='subscription_pack_pricing'::regclass AND contype='p' LOOP
    EXECUTE format('ALTER TABLE subscription_pack_pricing DROP CONSTRAINT %I',c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='subscription_pack_pricing'::regclass AND contype='p') THEN
    ALTER TABLE subscription_pack_pricing ADD PRIMARY KEY (formula,vt,days);
  END IF;
END $$;
-- Copy legacy formula prices to every vehicle type, preserving the old values as the starting defaults.
INSERT INTO subscription_pack_pricing (formula,vt,days,amount)
SELECT f.formula,v.vt,f.days,f.amount
FROM (VALUES (1,1,150),(1,7,750),(1,30,3000),(2,1,200),(2,7,1000),(2,30,4000),(3,1,250),(3,7,1250),(3,30,5000)) AS f(formula,days,amount)
CROSS JOIN (VALUES ('car'),('suv'),('van'),('truck'),('bus')) AS v(vt)
ON CONFLICT (formula,vt,days) DO NOTHING;

-- ===== v2.13: Broadcast categories — group intervenants by specialty =====
-- A broadcast sends a request to every intervenant in a category (like assignment, but to all members).
CREATE TABLE IF NOT EXISTS broadcast_categories (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nm   text NOT NULL UNIQUE,
  ord  integer NOT NULL DEFAULT 0           -- display order
);
-- Seed default categories (do nothing if rows already exist)
INSERT INTO broadcast_categories (nm, ord) VALUES
  ('Car electrical', 1), ('Car Mechanical', 2), ('Lord Mechanical', 3),
  ('Dépannage', 4), ('Pièce de rechange', 5)
ON CONFLICT DO NOTHING;

-- Junction: which intervenants belong to which categories
CREATE TABLE IF NOT EXISTS driver_categories (
  driver_id   uuid NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  category_id uuid NOT NULL REFERENCES broadcast_categories(id) ON DELETE CASCADE,
  PRIMARY KEY (driver_id, category_id)
);
CREATE INDEX IF NOT EXISTS driver_categories_cat_idx ON driver_categories (category_id);

-- A request can be broadcast to a category (nullable — when set, all members see it)
ALTER TABLE requests ADD COLUMN IF NOT EXISTS broadcast_category_id uuid REFERENCES broadcast_categories(id) ON DELETE SET NULL;

-- Idempotent legacy-name migration. Older installations may already contain both
-- the legacy name and the canonical name. Merge links before removing duplicates
-- so worker specialties and requests keep their category assignment.
DO $$
DECLARE
  pair record;
  old_id uuid;
  new_id uuid;
BEGIN
  FOR pair IN
    SELECT * FROM (VALUES
      ('car electrical', 'Auto electric'),
      ('car mechanical', 'Car mechanic'),
      ('lord mechanical', 'Heavy mechanic')
    ) AS names(old_nm, new_nm)
  LOOP
    SELECT id INTO old_id FROM broadcast_categories WHERE lower(nm) = pair.old_nm LIMIT 1;
    IF old_id IS NULL THEN CONTINUE; END IF;

    SELECT id INTO new_id FROM broadcast_categories WHERE lower(nm) = lower(pair.new_nm) AND id <> old_id LIMIT 1;
    IF new_id IS NOT NULL THEN
      INSERT INTO driver_categories (driver_id, category_id)
      SELECT driver_id, new_id FROM driver_categories WHERE category_id = old_id
      ON CONFLICT DO NOTHING;
      UPDATE requests SET broadcast_category_id = new_id WHERE broadcast_category_id = old_id;
      DELETE FROM driver_categories WHERE category_id = old_id;
      DELETE FROM broadcast_categories WHERE id = old_id;
    ELSE
      UPDATE broadcast_categories SET nm = pair.new_nm WHERE id = old_id;
    END IF;
    old_id := NULL;
    new_id := NULL;
  END LOOP;
END $$;



-- v2.14.6: evidence and technician notes required before an intervention can be marked finished
CREATE TABLE IF NOT EXISTS job_completion_proofs (
  id text PRIMARY KEY,
  request_id text NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  driver_id uuid REFERENCES drivers(id) ON DELETE SET NULL,
  mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size int NOT NULL CHECK (size > 0 AND size <= 6291456),
  data bytea NOT NULL,
  note text,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','refused')),
  review_note text,
  reviewed_at timestamptz,
  reviewed_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE job_completion_proofs ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'new';
ALTER TABLE job_completion_proofs ADD COLUMN IF NOT EXISTS review_note text;
ALTER TABLE job_completion_proofs ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE job_completion_proofs ADD COLUMN IF NOT EXISTS reviewed_by text;
CREATE INDEX IF NOT EXISTS job_completion_proofs_req_idx ON job_completion_proofs(request_id, created_at);

-- v2.14.13: settings edited in the admin panel (company details)
CREATE TABLE IF NOT EXISTS app_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- v2.14.14: per-account page and action permissions
ALTER TABLE admins ADD COLUMN IF NOT EXISTS permissions jsonb NOT NULL DEFAULT '{}'::jsonb;

-- v2.14.19: intervention vs service categories, and the administrator's broadcast message
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'broadcast_categories' AND column_name = 'kind') THEN
    ALTER TABLE broadcast_categories ADD COLUMN kind text NOT NULL DEFAULT 'intervention' CHECK (kind IN ('intervention','service'));
    -- first run only, so later choices made by the administrator are never overwritten
    UPDATE broadcast_categories SET kind = 'service' WHERE nm ~* '(pi[eè]ce|rechange|pneu|tyre|tire|vulcanis)';
  END IF;
END $$;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS broadcast_note text;

-- v2.14.20: service accounts answer "available / not available" (with note and photo) instead of volunteering
ALTER TABLE requests ADD COLUMN IF NOT EXISTS broadcast_at timestamptz;
CREATE TABLE IF NOT EXISTS broadcast_replies (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id text NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  driver_id  uuid NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  available  boolean NOT NULL,
  note       text,
  mime       text,
  photo      bytea,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, driver_id)
);
-- proposals that service accounts made before this version can no longer be accepted
UPDATE request_offers o SET status = 'expired', decided_at = now(), decided_by = 'system'
  FROM drivers d, requests r, broadcast_categories bc
 WHERE o.status = 'pending' AND d.id = o.driver_id AND d.is_broadcast AND r.id = o.request_id AND bc.id = r.broadcast_category_id AND bc.kind = 'service';

-- v2.14.21: public "join our team" requests from Broadcast intervenants / services, reviewed by an administrator
CREATE TABLE IF NOT EXISTS broadcast_applications (
  id            uuid PRIMARY KEY,
  ticket        text NOT NULL UNIQUE,            -- lets the applicant follow the decision, never shown to the admin
  kind          text NOT NULL CHECK (kind IN ('intervention','service')),
  nm            text NOT NULL,
  company       text,
  ph            text NOT NULL,
  email         text,
  address       text,
  message       text,
  categories    uuid[] NOT NULL DEFAULT '{}',    -- specialities asked for (the admin may change them when approving)
  salt          text,                            -- the PIN chosen by the applicant, hashed; cleared once the request is decided
  pin_hash      text,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reject_reason text,
  reviewed_by   text,
  reviewed_at   timestamptz,
  driver_id     uuid REFERENCES drivers(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS broadcast_applications_pending_ph ON broadcast_applications (ph) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS broadcast_applications_status_idx ON broadcast_applications (status, created_at DESC);
CREATE TABLE IF NOT EXISTS broadcast_application_docs (
  id             text PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES broadcast_applications(id) ON DELETE CASCADE,
  label          text NOT NULL DEFAULT 'other',
  mime           text NOT NULL,
  size           integer NOT NULL,
  data           bytea NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS broadcast_application_docs_app_idx ON broadcast_application_docs (application_id);

-- v2.14.30: team subscription (intervenants / services who joined through /join.html) and the admin-set service area
-- Plans and prices are edited by the administrator (Tarifs tab). The seed below only runs once, so plans the administrator deletes never come back.
CREATE TABLE IF NOT EXISTS team_sub_plans (
  id      serial PRIMARY KEY,
  kind    text NOT NULL CHECK (kind IN ('intervention','service')),
  nm      text NOT NULL,
  days    integer NOT NULL CHECK (days BETWEEN 1 AND 3660),
  amount  integer NOT NULL CHECK (amount >= 0),
  active  boolean NOT NULL DEFAULT true,
  ord     integer NOT NULL DEFAULT 0
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'team_sub_seeded') THEN
    INSERT INTO team_sub_plans (kind, nm, days, amount, ord) VALUES
      ('intervention', '1 mois',   30,  3000, 1), ('intervention', '3 mois',   90,  8000, 2), ('intervention', '12 mois', 365, 28000, 3),
      ('service',      '1 mois',   30,  2000, 1), ('service',      '3 mois',   90,  5500, 2), ('service',      '12 mois', 365, 20000, 3);
    INSERT INTO app_settings (key, value) VALUES ('team_sub_seeded', 'true'::jsonb);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS team_subscriptions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id  uuid NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  plan_id    integer REFERENCES team_sub_plans(id) ON DELETE SET NULL,
  plan_nm    text NOT NULL,                       -- copied, so the history survives a change of plans
  days       integer NOT NULL,
  amount     integer NOT NULL,
  method     text NOT NULL CHECK (method IN ('cash','baridi','forfait')),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','refused')),
  starts_at  timestamptz,
  ends_at    timestamptz,
  decided_by text,
  decided_at timestamptz,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS team_subscriptions_driver_idx ON team_subscriptions (driver_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS team_subscriptions_one_pending ON team_subscriptions (driver_id) WHERE status = 'pending';
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS team_sub_required boolean NOT NULL DEFAULT false;   -- true for members approved from a join request
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS team_sub_until    timestamptz;                       -- paid or granted until this moment

/* ---- v2.14.31: SMS notifications + the applicant's language ---- */
ALTER TABLE broadcast_applications ADD COLUMN IF NOT EXISTS lang text;
CREATE TABLE IF NOT EXISTS sms_log (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  event       text NOT NULL,                       -- app_approved | app_rejected | sub_validated | sub_refused | test
  ref         text,                                -- application or subscription id
  to_ph       text,
  body        text,
  provider    text,
  status      text NOT NULL CHECK (status IN ('sent','failed','skipped')),
  error       text,
  provider_id text
);
CREATE INDEX IF NOT EXISTS sms_log_ref_idx ON sms_log (ref, id DESC);

-- v2.14.32: proof of payment (photo / PDF of the transfer receipt) attached to a team subscription request
CREATE TABLE IF NOT EXISTS team_sub_proofs (
  id         text PRIMARY KEY,
  sub_id     uuid NOT NULL REFERENCES team_subscriptions(id) ON DELETE CASCADE,
  mime       text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size       int NOT NULL,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS team_sub_proofs_sub_idx ON team_sub_proofs (sub_id, created_at);

-- ---- Journal (audit trail): append-only, one line per action ----
CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL,          -- admin | intervenant | broadcast | client | system
  actor_id   text,
  actor_name text,
  method     text NOT NULL,
  path       text NOT NULL,          -- ids replaced by :id
  action     text NOT NULL,          -- readable label (French source text)
  target     text,                   -- id taken from the address
  status     integer NOT NULL,
  ip         text,
  detail     jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON audit_log (actor_type, at DESC);
CREATE OR REPLACE FUNCTION audit_log_readonly() RETURNS trigger AS $f$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $f$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_readonly();

ALTER TABLE drivers ADD COLUMN IF NOT EXISTS inactive_reason text;
