-- A scoped grant may pair on the relay with this one peer address only.
ALTER TABLE workspace_rendezvous_grants ADD COLUMN IF NOT EXISTS scope TEXT
  CHECK (scope IS NULL OR (digest IS NOT NULL AND scope <> peer));
