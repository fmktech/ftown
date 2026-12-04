-- Give existing rows a full broker retention window at migration.
ALTER TABLE workspace_rendezvous_grants ADD COLUMN IF NOT EXISTS recorded_at BIGINT NOT NULL
  DEFAULT FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint;
-- Track admission in the database so every deployed writer follows the same clock.
CREATE OR REPLACE FUNCTION workspace_rendezvous_record_grant_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.recorded_at := FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER workspace_rendezvous_grant_changed
  BEFORE UPDATE OF revision, digest, expires_at ON workspace_rendezvous_grants
  FOR EACH ROW WHEN (NEW.digest IS NULL OR
    (OLD.revision, OLD.digest, OLD.expires_at) IS DISTINCT FROM (NEW.revision, NEW.digest, NEW.expires_at))
  EXECUTE FUNCTION workspace_rendezvous_record_grant_time();
CREATE INDEX IF NOT EXISTS workspace_rendezvous_grant_age ON workspace_rendezvous_grants(recorded_at);
CREATE INDEX IF NOT EXISTS workspace_rendezvous_limit_expiry ON rate_limit_attempts(locked_until)
  WHERE scope LIKE 'workspace-rendezvous-%';
