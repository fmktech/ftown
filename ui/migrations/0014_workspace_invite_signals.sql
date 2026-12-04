CREATE TABLE IF NOT EXISTS workspace_invite_signals (
  slot TEXT PRIMARY KEY,
  writer TEXT NOT NULL,
  applicant TEXT NOT NULL,
  digest TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  offer JSONB CHECK (char_length(offer::text) <= 37000),
  answer JSONB CHECK (char_length(answer::text) <= 37000),
  cancelled BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS workspace_invite_signal_expiry ON workspace_invite_signals(expires_at);
