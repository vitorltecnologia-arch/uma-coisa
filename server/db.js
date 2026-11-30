// Persistência em SQLite (node:sqlite, embutido no Node >= 22.13).
// Trocar por Postgres no futuro é direto: o acesso fica concentrado aqui.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SETTINGS = Object.freeze({
  // Intensidade controla o quanto o sistema "puxa" o usuário com lembretes assistivos
  // (cutucadas, resumos, próximo passo). Lembretes que o usuário marcou nunca são cortados.
  intensity: 'normal', // 'leve' | 'normal' | 'intensa'
  categories: {
    tasks: true,        // lembretes e início de tarefas
    appointments: true, // compromissos e pré-alertas
    routine: true,      // rotinas recorrentes
    breaks: true,       // hiperfoco e pausas
    winddown: true,     // desaceleração
    smart: true,        // lembretes inteligentes: cutucadas, resumo do dia, próximo passo
  },
  quiet: { enabled: true, start: '23:00', end: '07:00', allowImportant: true },
  winddown: { enabled: true, time: '22:30' },
  morning: { enabled: true, time: '08:00', threshold: 3 },
  hyperfocusMinutes: 90,
  breakMinutes: 5,
  snoozeMinutes: 15,
  nudgeAfterMinutes: 20,
  defaultReminderTime: '09:00',
});

/** Mescla profunda (1 nível de objetos) de configurações parciais. */
export function mergeSettings(base, patch) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object') {
      out[k] = { ...out[k], ...Object.fromEntries(Object.entries(v).filter(([kk]) => kk in DEFAULT_SETTINGS[k])) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
  settings TEXT NOT NULL DEFAULT '{}',
  ignored_streak INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Um usuário pode ter vários dispositivos. 'channel' permite somar FCM/APNs (app nativo) depois.
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'webpush',
  endpoint TEXT NOT NULL UNIQUE,
  keys TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_success_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0
);

-- Tarefa = modelo. Para recorrentes, cada dia vira uma "ocorrência".
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'task',      -- task | focus | appointment | routine
  next_step TEXT,                          -- próximo passo concreto (contexto da notificação)
  message TEXT,                            -- texto personalizado da notificação (opcional)
  emoji TEXT,
  date TEXT NOT NULL,                      -- data local da âncora (YYYY-MM-DD)
  time TEXT,                               -- hora local (HH:MM) ou NULL
  duration_min INTEGER,
  recurrence TEXT,                         -- JSON (ver recurrence.js) ou NULL
  important INTEGER NOT NULL DEFAULT 0,
  prealert_min INTEGER,                    -- minutos antes para pré-alerta
  travel_min INTEGER,                      -- tempo de deslocamento (calcula horário de saída)
  priority INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  source TEXT,                             -- app | capture | winddown
  materialized_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  occ_key TEXT NOT NULL,
  local_date TEXT NOT NULL,
  at TEXT NOT NULL,                        -- instante UTC (pode ser remarcado)
  untimed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | in_progress | done | skipped
  snooze_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  done_at TEXT,
  rescheduled INTEGER NOT NULL DEFAULT 0,
  UNIQUE(task_id, occ_key)
);
CREATE INDEX IF NOT EXISTS occ_user_date ON occurrences(user_id, local_date);

-- Fila de notificações agendadas. O payload é montado só na hora do envio,
-- para refletir o estado atual (ex.: não lembrar do que já foi concluído).
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  occurrence_id INTEGER REFERENCES occurrences(id) ON DELETE CASCADE,
  session_id INTEGER,
  fire_at TEXT NOT NULL,
  original_fire_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | sent | dropped | cancelled
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  deferrals INTEGER NOT NULL DEFAULT 0,
  data TEXT,
  dedupe_key TEXT UNIQUE,
  notification_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, fire_at);

-- Histórico do que foi efetivamente enviado + interação do usuário.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  occurrence_id INTEGER,
  title TEXT NOT NULL,
  body TEXT,
  tag TEXT,
  sent_at TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  interaction TEXT,
  interacted_at TEXT
);
CREATE INDEX IF NOT EXISTS notif_user_sent ON notifications(user_id, sent_at);

CREATE TABLE IF NOT EXISTS focus_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  occurrence_id INTEGER,
  title TEXT,
  planned_min INTEGER,
  started_at TEXT NOT NULL,
  paused_at TEXT,
  ended_at TEXT
);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return wrap(db);
}

function wrap(db) {
  const stmts = new Map();
  const st = (sql) => {
    let s = stmts.get(sql);
    if (!s) { s = db.prepare(sql); stmts.set(sql, s); }
    return s;
  };
  const api = {
    raw: db,
    get: (sql, ...p) => st(sql).get(...p),
    all: (sql, ...p) => st(sql).all(...p),
    run: (sql, ...p) => st(sql).run(...p),
    tx(fn) {
      db.exec('BEGIN');
      try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },

    // ---------- usuários ----------
    getUser(id) {
      const u = api.get('SELECT * FROM users WHERE id = ?', id);
      if (!u) return null;
      u.settings = mergeSettings(DEFAULT_SETTINGS, JSON.parse(u.settings || '{}'));
      return u;
    },
    allUsers() { return api.all('SELECT id FROM users').map((r) => api.getUser(r.id)); },

    // ---------- tarefas ----------
    parseTask(t) {
      if (!t) return t;
      return { ...t, recurrence: t.recurrence ? JSON.parse(t.recurrence) : null, important: !!t.important, archived: !!t.archived };
    },
    getTask(id) { return api.parseTask(api.get('SELECT * FROM tasks WHERE id = ?', id)); },
    activeTasks(userId) {
      return api.all('SELECT * FROM tasks WHERE user_id = ? AND archived = 0', userId).map(api.parseTask);
    },

    getOcc(id) { return api.get('SELECT * FROM occurrences WHERE id = ?', id); },

    // ---------- fila ----------
    enqueue({ userId, type, occurrenceId = null, sessionId = null, fireAt, data = null, dedupeKey = null }) {
      const iso = fireAt instanceof Date ? fireAt.toISOString() : fireAt;
      const r = api.run(
        `INSERT OR IGNORE INTO jobs (user_id, type, occurrence_id, session_id, fire_at, original_fire_at, data, dedupe_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        userId, type, occurrenceId, sessionId, iso, iso, data ? JSON.stringify(data) : null, dedupeKey, new Date().toISOString(),
      );
      return r.changes ? Number(r.lastInsertRowid) : null;
    },
    cancelJobs(where, ...params) {
      // dedupe_key é liberada para que o mesmo lembrete possa ser reagendado depois.
      return api.run(`UPDATE jobs SET status = 'cancelled', dedupe_key = NULL WHERE status = 'pending' AND ${where}`, ...params).changes;
    },
  };
  return api;
}
