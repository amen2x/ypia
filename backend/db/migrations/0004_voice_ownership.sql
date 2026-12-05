-- Only sessions issued to this parent by the server may import a provider transcript.
ALTER TABLE voice_conversations ADD COLUMN provider_bound boolean NOT NULL DEFAULT false;
