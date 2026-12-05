-- Shared fixed-window counters. Only keyed digests of visitor identifiers are stored.
CREATE TABLE request_windows (
    bucket text PRIMARY KEY,
    used integer NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX request_windows_expiry ON request_windows(expires_at);

-- One random key per database keeps visitor digests stable across API replicas and restarts.
CREATE TABLE request_key (
    singleton boolean PRIMARY KEY CHECK (singleton),
    secret text NOT NULL DEFAULT gen_random_uuid()::text
);
INSERT INTO request_key(singleton) VALUES (true);
