CREATE TABLE trivia_preparations (
    parent_id text PRIMARY KEY REFERENCES parents(id) ON DELETE CASCADE,
    lease uuid NOT NULL DEFAULT gen_random_uuid(),
    expires_at timestamptz NOT NULL,
    questions jsonb
);
CREATE INDEX trivia_preparations_expiry ON trivia_preparations(expires_at);
