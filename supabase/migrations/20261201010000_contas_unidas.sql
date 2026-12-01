-- Contas unidas: a chave de uma conta antiga continua levando para a conta principal.
CREATE TABLE IF NOT EXISTS app.user_aliases (
  alias_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
