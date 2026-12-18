import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export function openStore(filename, { leaseMs = 60_000, maxAttempts = 5, now = Date.now } = {}) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS signals (
      id INTEGER PRIMARY KEY, repo TEXT NOT NULL, delivery TEXT NOT NULL,
      digest TEXT NOT NULL, signal TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      available_at INTEGER NOT NULL, expires_at INTEGER, worker TEXT, lease TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, outcome TEXT,
      UNIQUE (repo, delivery), UNIQUE (repo, digest)
    );
    CREATE INDEX IF NOT EXISTS queue_scan ON signals(repo, state, available_at, expires_at, id);
  `);
  const put = db.prepare('INSERT OR IGNORE INTO signals(repo,delivery,digest,signal,available_at) VALUES (?,?,?,?,?)');
  const finishExpired = db.prepare("UPDATE signals SET state='dead', outcome='expired-retry-limit' WHERE repo=? AND state='leased' AND expires_at<=? AND attempts>=?");
  const take = db.prepare(`UPDATE signals SET state='leased', worker=?, lease=?, expires_at=?, attempts=attempts+1, outcome=NULL
    WHERE id=(SELECT id FROM signals WHERE repo=? AND attempts<?
      AND (? IS NULL OR json_extract(signal,'$.kind')=?)
      AND ((state='queued' AND available_at<=?) OR (state='leased' AND expires_at<=?)) ORDER BY id LIMIT 1)
    RETURNING id, signal, attempts, expires_at`);
  const delivered=db.prepare("SELECT repo,signal FROM signals WHERE worker=? AND id=? AND state='done'");
  const lookup = db.prepare('SELECT state,worker,lease,expires_at,attempts,outcome FROM signals WHERE repo=? AND id=?');
  const finish = db.prepare('UPDATE signals SET state=?,outcome=?,available_at=?,expires_at=NULL WHERE repo=? AND id=?');
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return {
    enqueue(repo, delivery, digest, signal) {
      return put.run(repo, delivery, digest, JSON.stringify(signal), now()).changes === 1;
    },
    claim(repo, worker, kind=null) {
      return transaction(() => {
        const time = now(), lease = randomUUID();
        finishExpired.run(repo, time, maxAttempts);
        const row = take.get(worker, lease, time + leaseMs, repo, maxAttempts, kind, kind, time, time);
        return row ? { id: row.id, lease, expiresAt: row.expires_at, attempt: row.attempts, signal: JSON.parse(row.signal) } : null;
      });
    },
    ack(repo, worker, id, lease, outcome) {
      return transaction(() => {
        const time = now();
        const row = lookup.get(repo, id);
        if (!row || row.worker !== worker || row.lease !== lease) return false;
        if (row.outcome !== null) return row.outcome === outcome; // Lost HTTP response: repeating the same receipt is OK.
        if (row.state !== 'leased' || row.expires_at <= time) return false;
        const state = outcome === 'done' ? 'done' : row.attempts >= maxAttempts ? 'dead' : 'queued';
        finish.run(state, outcome, time + Math.min(60_000, 1_000 * 2 ** row.attempts), repo, id);
        return true;
      });
    },
    delivered(worker,id){
      const row=delivered.get(worker,id);
      return row?{repo:row.repo,signal:JSON.parse(row.signal)}:null;
    },
    close() { db.close(); },
  };
}
