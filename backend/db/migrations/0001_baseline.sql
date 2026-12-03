-- ============================================================================
-- Y.P.I.A database schema, migration 0001: the baseline.
--
-- Builds every table the backend used at the end of TigerHacks 2026, from an
-- empty Postgres database. Every statement is IF NOT EXISTS, so it is also safe
-- on a database that was created by hand before migrations existed.
--
-- The original hosted database was created by hand and its core tables were
-- never saved as SQL; this file was rebuilt from the queries in backend/src and
-- from db/legacy-migrations (whose final state is folded in here). Later
-- changes are the numbered files next to this one, applied in order by
-- scripts/migrate.mjs and recorded in the schema_migrations table.
--
-- IDs are text holding UUIDs (gen_random_uuid() is built into Postgres 13+).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Accounts and families
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
    id            text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    full_name     text NOT NULL,
    email         text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- A parent profile. user_id is the parent's own login (NULL for a profile that
-- only family members manage).
CREATE TABLE IF NOT EXISTS parents (
    id               text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    full_name        text NOT NULL,
    preferred_name   text,
    user_id          text UNIQUE REFERENCES users(id) ON DELETE SET NULL,
    background_notes text,
    timezone         text NOT NULL DEFAULT 'America/Chicago',
    created_at       timestamptz NOT NULL DEFAULT now()
);

-- A family member's link to a parent. A new link is 'pending' until approved.
CREATE TABLE IF NOT EXISTS parent_relationships (
    parent_id    text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    relationship text NOT NULL DEFAULT 'other',
    status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
    approved_by  text REFERENCES users(id) ON DELETE SET NULL,
    approved_at  timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (parent_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_parent_relationships_user_id ON parent_relationships(user_id);

-- ---------------------------------------------------------------------------
-- Documents and the confirmed care record
-- ---------------------------------------------------------------------------

-- An uploaded document. extracted_data is what the AI read (never shown to
-- family); reviewed_data is what the parent confirmed.
CREATE TABLE IF NOT EXISTS documents (
    id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id       text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    uploaded_by     text REFERENCES users(id) ON DELETE SET NULL,
    document_name   text NOT NULL,
    document_type   text NOT NULL DEFAULT 'other'
                    CONSTRAINT documents_document_type_check
                    CHECK (document_type IN ('prescription', 'after_visit_summary', 'appointment_letter', 'lab_result', 'other')),
    storage_key     text,
    mime_type       text,
    file_size_bytes integer,
    extracted_data  jsonb,
    reviewed_data   jsonb,
    status          text NOT NULL DEFAULT 'uploaded'
                    CHECK (status IN ('uploaded', 'needs_confirmation', 'confirmed', 'failed')),
    reviewed_by     text REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_documents_parent_id ON documents(parent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_documents_storage_key ON documents(parent_id, storage_key);

CREATE TABLE IF NOT EXISTS medications (
    id                     text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id              text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    drug_name              text NOT NULL,
    strength               text,
    dose_instructions      text,
    rxnorm_code            text,
    status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped', 'completed')),
    source_document_id     text REFERENCES documents(id) ON DELETE SET NULL,
    confirmed_by           text REFERENCES users(id) ON DELETE SET NULL,
    confirmed_at           timestamptz,
    replaces_medication_id text REFERENCES medications(id) ON DELETE SET NULL,
    created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_medications_parent_id ON medications(parent_id, status);

CREATE TABLE IF NOT EXISTS appointments (
    id                 text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id          text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    title              text NOT NULL,
    starts_at          timestamptz NOT NULL,
    timezone           text NOT NULL DEFAULT 'America/Chicago',
    clinic             text,
    provider_name      text,
    location           text,
    status             text NOT NULL DEFAULT 'confirmed',
    created_by         text REFERENCES users(id) ON DELETE SET NULL,
    source_document_id text REFERENCES documents(id) ON DELETE SET NULL,
    created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_appointments_parent_id ON appointments(parent_id, starts_at);

-- ---------------------------------------------------------------------------
-- Requests, voice conversations and memories (migrations 001-006)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS caregiver_actions (
    id                         text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id                  text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    created_by_user_id         text REFERENCES users(id) ON DELETE SET NULL,
    action_text                text NOT NULL,
    status                     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
    source                     text NOT NULL DEFAULT 'voice',
    elevenlabs_conversation_id text,
    appointment_id             text REFERENCES appointments(id) ON DELETE SET NULL,
    scheduled_date             date,
    scheduled_time             time,
    scheduled_end_time         time,
    created_at                 timestamptz NOT NULL DEFAULT now(),
    completed_at               timestamptz
);
CREATE INDEX IF NOT EXISTS idx_caregiver_actions_parent_id ON caregiver_actions(parent_id);
CREATE INDEX IF NOT EXISTS idx_caregiver_actions_appointment_id
    ON caregiver_actions(appointment_id) WHERE appointment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS voice_conversations (
    id                         text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id                  text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    elevenlabs_conversation_id text NOT NULL UNIQUE,
    transcript                 jsonb,
    summary                    text,
    main_language              text,
    started_at                 timestamptz,
    ended_at                   timestamptz,
    memory_review_status       text NOT NULL DEFAULT 'pending'
                               CONSTRAINT voice_conversations_memory_review_status_check
                               CHECK (memory_review_status IN ('pending', 'reviewed', 'failed')),
    memory_review_attempts     integer NOT NULL DEFAULT 0,
    memory_reviewed_at         timestamptz,
    created_at                 timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_voice_conversations_parent_id ON voice_conversations(parent_id);

CREATE TABLE IF NOT EXISTS parent_memories (
    id                     text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id              text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    fact                   text NOT NULL,
    normalized_fact        text NOT NULL,
    category               text NOT NULL,
    source_conversation_id text REFERENCES voice_conversations(id) ON DELETE SET NULL,
    source_turn_index      integer,
    created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_parent_memories_parent_id ON parent_memories(parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_parent_memories_dedupe ON parent_memories(parent_id, normalized_fact);

-- ---------------------------------------------------------------------------
-- Calendar (the family's shared schedule)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS schedule (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id         text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    title             varchar(150) NOT NULL,
    description       text,
    category          varchar(50) NOT NULL,   -- Medical, Church, Social, Family, Errands, Community
    start_time        timestamptz NOT NULL,
    end_time          timestamptz NOT NULL,
    location          varchar(150) NOT NULL,
    address           varchar(255) NOT NULL,
    with_whom         varchar(150) NOT NULL,
    status            varchar(50) DEFAULT 'scheduled'
                      CONSTRAINT schedule_attendance_status CHECK (status IN ('scheduled', 'attended', 'missed')),
    attendance_status varchar(20) NOT NULL DEFAULT 'not_recorded'
                      CONSTRAINT schedule_attendance_value CHECK (attendance_status IN ('not_recorded', 'attended', 'missed')),
    point_value       integer CONSTRAINT schedule_point_value_range CHECK (point_value IS NULL OR point_value BETWEEN 0 AND 100),
    points_earned     integer,
    points_review     text,
    created_at        timestamptz DEFAULT now(),
    CONSTRAINT schedule_points_earned_range CHECK (points_earned IS NULL OR (points_earned >= 0 AND points_earned <= point_value))
);
CREATE INDEX IF NOT EXISTS idx_schedule_time ON schedule(start_time, end_time);
CREATE INDEX IF NOT EXISTS idx_schedule_category ON schedule(category);
CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_parent_title_start ON schedule(parent_id, title, start_time);

-- ---------------------------------------------------------------------------
-- Check-ins and streaks
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS checkins (
    id             text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id      text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    submitted_by   text REFERENCES users(id) ON DELETE SET NULL,
    activity_notes text,
    checked_in_at  timestamptz NOT NULL DEFAULT now(),
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_checkins_parent_id ON checkins(parent_id, checked_in_at DESC);

CREATE TABLE IF NOT EXISTS parent_streak (
    parent_id         text PRIMARY KEY REFERENCES parents(id) ON DELETE CASCADE,
    streak            integer NOT NULL DEFAULT 0,
    last_checkin_date date,
    last_active_week  date,
    updated_at        timestamptz NOT NULL DEFAULT now()
);

-- A family member's weekly check-in streak. updated_at is local wall-clock time
-- (written as timezone(<zone>, now())), so it is a timestamp without time zone.
CREATE TABLE IF NOT EXISTS child_streak (
    id         serial PRIMARY KEY,
    child_id   text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    streak     integer NOT NULL DEFAULT 0,
    updated_at timestamp
);
CREATE INDEX IF NOT EXISTS idx_child_streak_child_id ON child_streak(child_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- Brain games
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS game_results (
    id                 text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id          text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    played_by          text REFERENCES users(id) ON DELETE SET NULL,
    game               text NOT NULL CHECK (game IN ('trivia', 'sudoku', 'solitaire')),
    play_date          date NOT NULL,
    started_at         timestamptz,
    finished_at        timestamptz,
    completed          boolean NOT NULL DEFAULT false,
    avg_seconds        double precision,
    questions_answered integer,
    correct_answers    integer,
    memory_answered    integer,
    memory_correct     integer,
    moves              integer,
    mistakes           integer,
    hesitations        integer,
    details            jsonb,
    created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_game_results_parent_id ON game_results(parent_id, play_date);

CREATE TABLE IF NOT EXISTS game_surveys (
    id             text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    game_result_id text NOT NULL REFERENCES game_results(id) ON DELETE CASCADE,
    enjoyed        boolean NOT NULL,
    more_about     text,
    created_at     timestamptz NOT NULL DEFAULT now()
);

-- Personal trivia: questions about the parent's own life, written by family.
CREATE TABLE IF NOT EXISTS family_facts (
    id            text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    parent_id     text NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    question      text NOT NULL,
    answer        text NOT NULL,
    wrong_answers text[] NOT NULL DEFAULT '{}',
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_family_facts_parent_id ON family_facts(parent_id);
