CREATE TABLE IF NOT EXISTS workspace_rendezvous_grants (
  namespace TEXT NOT NULL,
  peer TEXT NOT NULL,
  revision BIGINT NOT NULL,
  digest TEXT,
  expires_at BIGINT,
  PRIMARY KEY(namespace, peer),
  CHECK ((digest IS NULL) = (expires_at IS NULL))
);

CREATE TABLE IF NOT EXISTS workspace_rendezvous_signals (
  namespace TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'answer')),
  expires_at BIGINT NOT NULL,
  sealed TEXT NOT NULL CHECK (char_length(sealed) <= 36000),
  delivered BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(namespace, sender, recipient, id, kind)
);
CREATE INDEX IF NOT EXISTS workspace_rendezvous_inbox ON workspace_rendezvous_signals(namespace, recipient, kind, expires_at) WHERE NOT delivered;
CREATE INDEX IF NOT EXISTS workspace_rendezvous_expiry ON workspace_rendezvous_signals(expires_at);
