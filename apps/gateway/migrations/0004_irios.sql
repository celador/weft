-- Irios Cloud runs (apps/gateway/src/irios.ts): the `<tenant>-runs` agent token issued per project repo.
-- The plaintext is returned once (POST /v1/irios/runs); this row only remembers which token to revoke on rotation.
CREATE TABLE IF NOT EXISTS irios_agents (
  repo TEXT NOT NULL,                    -- Weft repo = Artifacts project `<tenant>.<project>`
  agent TEXT NOT NULL,                   -- `<tenant>-runs`
  token_id TEXT NOT NULL,                -- Registry token id (tok_...)
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo, agent)
);
