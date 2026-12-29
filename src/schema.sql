CREATE TABLE IF NOT EXISTS admins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'held', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES admins (id),
  name text NOT NULL,
  state text NOT NULL CHECK (state IN ('verifying', 'verified', 'removing', 'removed')),
  brevo_authenticated boolean NOT NULL DEFAULT false,
  brevo_verified boolean NOT NULL DEFAULT false,
  dev_dns_ok boolean NOT NULL DEFAULT false,
  dkim_selector text NOT NULL DEFAULT 'mtnmail',
  dkim_public text NOT NULL,
  dkim_private_pem text NOT NULL,
  brevo_records jsonb NOT NULL DEFAULT '[]'::jsonb,
  dns_observed text NOT NULL DEFAULT '',
  stalwart_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE domains ADD COLUMN IF NOT EXISTS ownership_token text;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS ownership_verified_at timestamptz;
UPDATE domains SET ownership_verified_at = created_at WHERE state = 'verified' AND ownership_verified_at IS NULL;
DROP INDEX IF EXISTS domains_name_live;
CREATE UNIQUE INDEX IF NOT EXISTS domains_name_owned ON domains (name)
  WHERE state <> 'removed' AND ownership_verified_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS domains_admin_name_pending ON domains (admin_id, name) WHERE state <> 'removed';
CREATE INDEX IF NOT EXISTS domains_admin ON domains (admin_id);
CREATE INDEX IF NOT EXISTS domains_live_by_name ON domains (name) WHERE state <> 'removed';

CREATE TABLE IF NOT EXISTS brevo_domain_registrations (
  name text PRIMARY KEY,
  records jsonb NOT NULL,
  managed boolean NOT NULL,
  next_cleanup_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE brevo_domain_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE brevo_domain_registrations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mtnmail_brevo_registrations_scope ON brevo_domain_registrations;
CREATE POLICY mtnmail_brevo_registrations_scope ON brevo_domain_registrations
  USING (current_setting('mtnmail.system', true) = '1')
  WITH CHECK (current_setting('mtnmail.system', true) = '1');
INSERT INTO brevo_domain_registrations (name, records, managed)
SELECT name, brevo_records, true FROM domains
WHERE state <> 'removed' AND ownership_verified_at IS NOT NULL AND jsonb_array_length(brevo_records) > 0 AND NOT dev_dns_ok
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS mailboxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES admins (id),
  domain_id uuid NOT NULL REFERENCES domains (id),
  address text NOT NULL,
  local_part text NOT NULL,
  disk_quota_bytes bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'disabled', 'deleted')),
  api_access text NOT NULL DEFAULT 'allowed' CHECK (api_access IN ('allowed', 'locked')),
  stalwart_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  purge_at timestamptz
);

ALTER TABLE domains ADD COLUMN IF NOT EXISTS stalwart_id text;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS stalwart_id text;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS native_disabled_at timestamptz;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS sender_name text;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS native_sender_name_synced boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_-]{1,64}$'),
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on)
);
ALTER TABLE promo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE promo_codes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mtnmail_promo_management ON promo_codes;
CREATE POLICY mtnmail_promo_management ON promo_codes
  USING (current_setting('mtnmail.system', true) = '1')
  WITH CHECK (current_setting('mtnmail.system', true) = '1');
DROP POLICY IF EXISTS mtnmail_promo_redemption ON promo_codes;
CREATE POLICY mtnmail_promo_redemption ON promo_codes FOR SELECT
  USING (NULLIF(current_setting('mtnmail.admin_id', true), '') IS NOT NULL
    AND code = current_setting('mtnmail.promo_code', true));
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS promo_code_id uuid REFERENCES promo_codes (id);

CREATE UNIQUE INDEX IF NOT EXISTS mailboxes_address_live ON mailboxes (address) WHERE status <> 'deleted';
CREATE INDEX IF NOT EXISTS mailboxes_domain ON mailboxes (domain_id);

CREATE TABLE IF NOT EXISTS directory_accounts (
  address text PRIMARY KEY,
  password_hash text NOT NULL,
  disabled boolean NOT NULL DEFAULT false,
  quota_bytes bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id uuid NOT NULL REFERENCES mailboxes (id),
  creator text NOT NULL CHECK (creator IN ('admin', 'mailbox')),
  secret_hash text NOT NULL,
  prefix text NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_keys_mailbox ON api_keys (mailbox_id);
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS description text;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('admin', 'mailbox', 'superadmin')),
  admin_id uuid REFERENCES admins (id) ON DELETE CASCADE,
  mailbox_id uuid REFERENCES mailboxes (id) ON DELETE CASCADE,
  csrf text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mailbox_promo_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_hash text NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
  admin_id uuid NOT NULL REFERENCES admins (id) ON DELETE CASCADE,
  domain_id uuid NOT NULL REFERENCES domains (id) ON DELETE CASCADE,
  code text NOT NULL REFERENCES promo_codes (code),
  expires_at timestamptz NOT NULL,
  UNIQUE (session_hash, domain_id)
);
ALTER TABLE mailbox_promo_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE mailbox_promo_grants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mtnmail_mailbox_promo_scope ON mailbox_promo_grants;
CREATE POLICY mtnmail_mailbox_promo_scope ON mailbox_promo_grants
  USING (current_setting('mtnmail.system', true) = '1' OR admin_id::text = current_setting('mtnmail.admin_id', true))
  WITH CHECK (current_setting('mtnmail.system', true) = '1' OR admin_id::text = current_setting('mtnmail.admin_id', true));

CREATE TABLE IF NOT EXISTS login_limits (
  bucket text NOT NULL,
  window_at timestamptz NOT NULL,
  attempts integer NOT NULL,
  PRIMARY KEY (bucket, window_at)
);
CREATE INDEX IF NOT EXISTS login_limits_window ON login_limits (window_at);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS subscriptions (
  admin_id uuid PRIMARY KEY REFERENCES admins (id),
  quantity integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'canceled')),
  trial_ends_at timestamptz,
  past_due_since timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_reservations (
  queue_id text PRIMARY KEY,
  mailbox_id uuid NOT NULL REFERENCES mailboxes (id),
  admin_id uuid NOT NULL REFERENCES admins (id),
  channel text NOT NULL CHECK (channel IN ('external', 'internal')),
  external_recipients integer NOT NULL DEFAULT 0,
  body_hash text,
  state text NOT NULL CHECK (state IN ('held', 'spent', 'released', 'uncertain', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE usage_reservations DROP CONSTRAINT IF EXISTS usage_reservations_state_check;
ALTER TABLE usage_reservations ADD CONSTRAINT usage_reservations_state_check
  CHECK (state IN ('held', 'spent', 'released', 'uncertain', 'rejected'));
CREATE INDEX IF NOT EXISTS usage_mailbox_time ON usage_reservations (mailbox_id, created_at);
CREATE INDEX IF NOT EXISTS usage_external_time ON usage_reservations (created_at)
  WHERE channel = 'external' AND state IN ('held', 'spent', 'uncertain');

CREATE TABLE IF NOT EXISTS abuse_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid REFERENCES admins (id),
  event_type text NOT NULL,
  brevo_event_id text UNIQUE,
  sender text,
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  object_id text,
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  platform_domain text NOT NULL,
  disk_bytes bigint NOT NULL,
  circuit_open boolean NOT NULL DEFAULT false,
  brevo_daily_ceiling integer,
  webhook_secret text NOT NULL
);

ALTER TABLE domains ADD COLUMN IF NOT EXISTS mx_host text;
UPDATE domains
SET mx_host = 'mx.' || platform_settings.platform_domain
FROM platform_settings
WHERE platform_settings.id = 1 AND domains.mx_host IS NULL;

CREATE TABLE IF NOT EXISTS superadmins (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  password_hash text NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id uuid NOT NULL REFERENCES mailboxes (id),
  folder text NOT NULL CHECK (folder IN ('inbox', 'sent')),
  from_address text NOT NULL,
  recipients text NOT NULL,
  subject text NOT NULL DEFAULT '',
  body_text text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS messages_mailbox ON messages (mailbox_id, created_at DESC);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS seen boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_id text;
CREATE UNIQUE INDEX IF NOT EXISTS messages_external ON messages (mailbox_id, external_id) WHERE external_id IS NOT NULL;
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_folder_check;
ALTER TABLE messages ADD CONSTRAINT messages_folder_check CHECK (folder IN ('inbox', 'sent', 'draft'));

CREATE TABLE IF NOT EXISTS events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id uuid NOT NULL REFERENCES mailboxes (id),
  title text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  cancelled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS events_mailbox ON events (mailbox_id, starts_at);

ALTER TABLE admins ADD COLUMN IF NOT EXISTS identity_subject text;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS admins_identity ON admins (identity_subject) WHERE identity_subject IS NOT NULL;

ALTER TABLE domains ADD COLUMN IF NOT EXISTS checked_at timestamptz;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS dns_verified boolean NOT NULL DEFAULT false;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS dns_api_published_at timestamptz;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS dns_record_checks jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_customer_id text;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_mode text NOT NULL DEFAULT 'test' CHECK (stripe_mode IN ('test', 'live'));
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'subscriptions'::regclass AND conname = 'subscriptions_pkey' AND array_length(conkey, 1) = 1) THEN
    ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_pkey, ADD PRIMARY KEY (admin_id, stripe_mode);
  END IF;
END $$;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS stripe_mode text CHECK (stripe_mode IN ('test', 'live'));
UPDATE mailboxes m SET stripe_mode = s.stripe_mode
FROM subscriptions s
WHERE m.admin_id = s.admin_id AND m.promo_code_id IS NULL AND m.stripe_mode IS NULL
  AND NOT EXISTS (SELECT 1 FROM subscriptions other WHERE other.admin_id = s.admin_id AND other.stripe_mode <> s.stripe_mode);
ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS stripe_mode text CHECK (stripe_mode IN ('test', 'live'));
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_stripe_id ON subscriptions (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS stripe_events (
  id text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS stripe_checkout_attempts (
  admin_id uuid PRIMARY KEY REFERENCES admins (id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL DEFAULT gen_random_uuid(),
  return_path text NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE stripe_checkout_attempts ADD COLUMN IF NOT EXISTS stripe_mode text NOT NULL DEFAULT 'test' CHECK (stripe_mode IN ('test', 'live'));
ALTER TABLE stripe_checkout_attempts ADD COLUMN IF NOT EXISTS branded_checkout boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'stripe_checkout_attempts'::regclass AND conname = 'stripe_checkout_attempts_pkey' AND array_length(conkey, 1) = 1) THEN
    ALTER TABLE stripe_checkout_attempts DROP CONSTRAINT stripe_checkout_attempts_pkey, ADD PRIMARY KEY (admin_id, stripe_mode);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS account_deletions (
  admin_id uuid PRIMARY KEY REFERENCES admins (id) ON DELETE CASCADE,
  reason text NOT NULL,
  stage text NOT NULL DEFAULT 'stalwart' CHECK (stage IN ('stalwart', 'identity', 'billing', 'brevo', 'database')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mailbox_cleanup (
  mailbox_id uuid PRIMARY KEY REFERENCES mailboxes (id) ON DELETE CASCADE,
  address text NOT NULL UNIQUE,
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE events ADD COLUMN IF NOT EXISTS rsvp text;
ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS gate_down_since timestamptz;

CREATE TABLE IF NOT EXISTS service_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id uuid NOT NULL REFERENCES domains (id),
  recipient text NOT NULL,
  from_address text NOT NULL,
  subject text NOT NULL DEFAULT '',
  body_text text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS admin_id uuid;
UPDATE api_keys k SET admin_id = m.admin_id FROM mailboxes m WHERE m.id = k.mailbox_id AND k.admin_id IS NULL;
ALTER TABLE api_keys ALTER COLUMN admin_id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS mailboxes_id_admin ON mailboxes (id, admin_id);
ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_mailbox_owner;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_mailbox_owner FOREIGN KEY (mailbox_id, admin_id) REFERENCES mailboxes (id, admin_id);
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_hash_unique ON api_keys (secret_hash);

ALTER TABLE domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE domains FORCE ROW LEVEL SECURITY;
ALTER TABLE mailboxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE mailboxes FORCE ROW LEVEL SECURITY;
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mtnmail_admin_scope ON domains;
CREATE POLICY mtnmail_admin_scope ON domains
  USING (current_setting('mtnmail.system', true) = '1' OR admin_id::text = current_setting('mtnmail.admin_id', true))
  WITH CHECK (current_setting('mtnmail.system', true) = '1' OR admin_id::text = current_setting('mtnmail.admin_id', true));

DROP POLICY IF EXISTS mtnmail_mailbox_scope ON mailboxes;
CREATE POLICY mtnmail_mailbox_scope ON mailboxes
  USING (
    current_setting('mtnmail.system', true) = '1'
    OR admin_id::text = current_setting('mtnmail.admin_id', true)
    OR id::text = current_setting('mtnmail.mailbox_id', true)
    OR address = current_setting('mtnmail.login_address', true)
    OR EXISTS (SELECT 1 FROM api_keys k WHERE k.mailbox_id = mailboxes.id AND k.secret_hash = current_setting('mtnmail.key_hash', true) AND k.revoked_at IS NULL)
  )
  WITH CHECK (current_setting('mtnmail.system', true) = '1' OR admin_id::text = current_setting('mtnmail.admin_id', true));

DROP POLICY IF EXISTS mtnmail_key_scope ON api_keys;
CREATE POLICY mtnmail_key_scope ON api_keys
  USING (
    current_setting('mtnmail.system', true) = '1'
    OR admin_id::text = current_setting('mtnmail.admin_id', true)
    OR mailbox_id::text = current_setting('mtnmail.mailbox_id', true)
    OR secret_hash = current_setting('mtnmail.key_hash', true)
  )
  WITH CHECK (
    current_setting('mtnmail.system', true) = '1'
    OR admin_id::text = current_setting('mtnmail.admin_id', true)
    OR mailbox_id::text = current_setting('mtnmail.mailbox_id', true)
  );

DROP POLICY IF EXISTS mtnmail_message_scope ON messages;
CREATE POLICY mtnmail_message_scope ON messages
  USING (current_setting('mtnmail.system', true) = '1' OR mailbox_id::text = current_setting('mtnmail.mailbox_id', true))
  WITH CHECK (current_setting('mtnmail.system', true) = '1' OR mailbox_id::text = current_setting('mtnmail.mailbox_id', true));

DROP POLICY IF EXISTS mtnmail_event_scope ON events;
CREATE POLICY mtnmail_event_scope ON events
  USING (current_setting('mtnmail.system', true) = '1' OR mailbox_id::text = current_setting('mtnmail.mailbox_id', true))
  WITH CHECK (current_setting('mtnmail.system', true) = '1' OR mailbox_id::text = current_setting('mtnmail.mailbox_id', true));
