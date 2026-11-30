// Tradução do SQL escrito no dialeto SQLite (com `?`) para o Postgres.
/** Traduz o SQL do dialeto SQLite (com `?`) para o Postgres. */
export function translate(sql) {
  let s = sql;
  let ignore = false;
  if (/INSERT\s+OR\s+IGNORE\s+INTO/i.test(s)) { s = s.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO'); ignore = true; }
  let n = 0;
  s = s.replace(/\?/g, () => `$${++n}`);
  s = s.replace(/COUNT\(\*\)/gi, 'COUNT(*)::int');
  if (/^\s*INSERT/i.test(s)) {
    if (ignore) s += ' ON CONFLICT DO NOTHING';
    if (!/RETURNING/i.test(s)) s += /INSERT\s+INTO\s+kv\b/i.test(s) ? '' : ' RETURNING id';
  }
  return s;
}
