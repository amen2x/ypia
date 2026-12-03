-- Migration 0002: server-side sessions, revocable family links, isolated public demos.

-- ---------------------------------------------------------------------------
-- Family links: removing an approved member is "revoked" (a pending request the
-- parent turns down stays "declined"), so the history says which one happened.
-- ---------------------------------------------------------------------------
ALTER TABLE parent_relationships DROP CONSTRAINT IF EXISTS parent_relationships_status_check;
ALTER TABLE parent_relationships ADD CONSTRAINT parent_relationships_status_check
    CHECK (status IN ('pending', 'approved', 'declined', 'revoked'));

-- ---------------------------------------------------------------------------
-- Public demo sandboxes. Each visitor who opens the demo gets a private copy of
-- the demo family. Every user and parent in it points here, and deleting the
-- sandbox (when it expires) cascades to all of their data.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS demo_sandboxes (
    id               text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    expires_at       timestamptz NOT NULL,
    client_hash      text,                       -- salted hash of the visitor's IP, for abuse limits only
    uploads_used     integer NOT NULL DEFAULT 0, -- document readings (Gemini) used in this sandbox
    voice_used       integer NOT NULL DEFAULT 0  -- voice sessions (ElevenLabs) started in this sandbox
);
CREATE INDEX IF NOT EXISTS idx_demo_sandboxes_expires_at ON demo_sandboxes(expires_at);
CREATE INDEX IF NOT EXISTS idx_demo_sandboxes_client ON demo_sandboxes(client_hash, created_at);

ALTER TABLE users   ADD COLUMN IF NOT EXISTS demo_sandbox_id text REFERENCES demo_sandboxes(id) ON DELETE CASCADE;
ALTER TABLE users   ADD COLUMN IF NOT EXISTS demo_persona    text;
ALTER TABLE parents ADD COLUMN IF NOT EXISTS demo_sandbox_id text REFERENCES demo_sandboxes(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_users_demo_sandbox   ON users(demo_sandbox_id)   WHERE demo_sandbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_parents_demo_sandbox ON parents(demo_sandbox_id) WHERE demo_sandbox_id IS NOT NULL;

-- Emails are compared case-insensitively, and are unique among real accounts only:
-- every demo sandbox has its own "parent@gmail.com".
UPDATE users SET email = lower(trim(email)) WHERE email <> lower(trim(email));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_real ON users(lower(email)) WHERE demo_sandbox_id IS NULL;

-- ---------------------------------------------------------------------------
-- Server-side sessions. The cookie holds a random token; only its SHA-256 hash
-- is stored, so a copy of this table cannot be used to sign in. Signing out,
-- deleting an account or expiring a demo removes the row, which ends the session
-- immediately (a stateless signed cookie could not be withdrawn).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
    token_hash   text PRIMARY KEY,
    user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id    ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

-- ---------------------------------------------------------------------------
-- Daily counters for paid external services (Gemini, ElevenLabs), so a public
-- demo cannot run up a bill: each kind has a daily ceiling checked atomically.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS usage_counters (
    day   date    NOT NULL,
    kind  text    NOT NULL,
    count integer NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind)
);

-- Lookups the app does on every page load.
CREATE INDEX IF NOT EXISTS idx_parent_relationships_parent_status ON parent_relationships(parent_id, status);
