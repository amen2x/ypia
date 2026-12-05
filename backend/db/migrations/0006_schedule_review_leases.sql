CREATE TABLE schedule_review_leases (
    parent_id text PRIMARY KEY REFERENCES parents(id) ON DELETE CASCADE,
    token uuid NOT NULL DEFAULT gen_random_uuid(),
    expires_at timestamptz NOT NULL
);
