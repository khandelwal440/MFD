// Ordered, append-only schema migrations. Never edit one that has shipped;
// add a new entry instead. Applied ids are recorded in schema_migrations.

export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_init",
    sql: `
CREATE TABLE users (
  id             uuid PRIMARY KEY,
  login_subject  text NOT NULL,
  display_name   text NOT NULL,
  role           text NOT NULL CHECK (role IN ('investor', 'admin')),
  password_hash  text NOT NULL,
  status         text NOT NULL DEFAULT 'active',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_login_subject_key ON users (lower(login_subject));

CREATE TABLE investor_accounts (
  id                     uuid PRIMARY KEY,
  user_id                uuid NOT NULL REFERENCES users(id),
  provider               text NOT NULL,
  provider_investor_ref  text NOT NULL,
  verified_at            timestamptz,
  status                 text NOT NULL,
  UNIQUE (provider, provider_investor_ref)
);
CREATE INDEX investor_accounts_user_idx ON investor_accounts (user_id);

CREATE TABLE consents (
  id              uuid PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id),
  purpose         text NOT NULL,
  scope           text NOT NULL,
  policy_version  text NOT NULL,
  granted_at      timestamptz NOT NULL,
  withdrawn_at    timestamptz
);
CREATE INDEX consents_user_idx ON consents (user_id);

CREATE TABLE holdings_snapshots (
  id           uuid PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES investor_accounts(id),
  scheme_ref   text NOT NULL,
  scheme_name  text NOT NULL,
  category     text NOT NULL,
  folio_ref    text NOT NULL, -- masked/tokenised, never the raw folio number
  units        numeric(20, 4) NOT NULL,
  nav          numeric(20, 4) NOT NULL,
  nav_date     date NOT NULL,
  value        numeric(20, 2) NOT NULL,
  as_of        timestamptz NOT NULL,
  source_ref   text NOT NULL,
  UNIQUE (account_id, folio_ref, scheme_ref)
);

CREATE TABLE transactions (
  id                uuid PRIMARY KEY,
  account_id        uuid NOT NULL REFERENCES investor_accounts(id),
  provider_txn_ref  text NOT NULL,
  scheme_ref        text NOT NULL,
  scheme_name       text NOT NULL,
  type              text NOT NULL,
  amount            numeric(20, 2) NOT NULL,
  units             numeric(20, 4) NOT NULL,
  nav               numeric(20, 4) NOT NULL,
  status            text NOT NULL,
  transaction_date  date NOT NULL,
  updated_at        timestamptz NOT NULL,
  UNIQUE (account_id, provider_txn_ref)
);
CREATE INDEX transactions_account_date_idx ON transactions (account_id, transaction_date DESC);

CREATE TABLE sip_mandates (
  id                       uuid PRIMARY KEY,
  account_id               uuid NOT NULL REFERENCES investor_accounts(id),
  provider_mandate_ref     text NOT NULL,
  scheme_ref               text NOT NULL,
  scheme_name              text NOT NULL,
  amount                   numeric(20, 2) NOT NULL,
  frequency                text NOT NULL,
  next_due_date            date,
  status                   text NOT NULL,
  last_installment_status  text,
  UNIQUE (account_id, provider_mandate_ref)
);

CREATE TABLE sync_jobs (
  id            uuid PRIMARY KEY,
  provider      text NOT NULL,
  account_id    uuid NOT NULL REFERENCES investor_accounts(id),
  job_type      text NOT NULL,
  started_at    timestamptz NOT NULL,
  completed_at  timestamptz,
  status        text NOT NULL,
  error_code    text,
  record_count  integer NOT NULL DEFAULT 0,
  attempts      integer NOT NULL DEFAULT 0
);
CREATE INDEX sync_jobs_account_idx ON sync_jobs (account_id, started_at DESC);

CREATE TABLE support_cases (
  id           uuid PRIMARY KEY,
  reference    text NOT NULL UNIQUE,
  user_id      uuid NOT NULL REFERENCES users(id),
  category     text NOT NULL,
  description  text NOT NULL,
  status       text NOT NULL,
  assigned_to  text,
  source       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_cases_user_idx ON support_cases (user_id, created_at DESC);

CREATE TABLE contact_leads (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  contact     text NOT NULL,
  topic       text NOT NULL,
  message     text NOT NULL,
  consent_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id           uuid PRIMARY KEY,
  actor_type   text NOT NULL,
  actor_id     uuid,
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  timestamp    timestamptz NOT NULL DEFAULT now(),
  outcome      text NOT NULL,
  request_id   text NOT NULL
);
CREATE INDEX audit_events_time_idx ON audit_events (timestamp DESC);

CREATE TABLE sessions (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz
);

CREATE TABLE pending_logins (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id),
  otp_hash    text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    integer NOT NULL DEFAULT 0
);

-- Assistant conversations, held server-side so the browser can't forge history.
CREATE TABLE conversations (
  session_id  uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  messages    jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    // Investor self-signup: accounts start unverified until the emailed code is entered.
    id: "002_investor_signup",
    sql: `
ALTER TABLE users ADD COLUMN mobile text;
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
UPDATE users SET email_verified_at = created_at WHERE status = 'active';
ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('pending_verification', 'active', 'locked'));
`,
  },
];
