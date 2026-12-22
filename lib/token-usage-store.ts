import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Usage } from "./token-usage";

export interface UsageCall extends Usage { id?: string; position?: number; time: number; model: string }
export const USAGE_PAGE_SIZE = 512;
type StoredCall = Usage & { seq: number; time: number; model: string };

// Keep neither prompts nor session paths in the ledger. Pi preserves entry IDs
// when forking, so the original and all copies have the same event key.
export function usageKey(...parts: (string | number)[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function openUsageStore(agentDir: string) {
  const folder = join(agentDir, "pi-web");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, "token-usage.sqlite");
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS usage_events (
        seq INTEGER PRIMARY KEY,
        event_key TEXT NOT NULL UNIQUE,
        time INTEGER NOT NULL, model TEXT NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage_files (file_key TEXT PRIMARY KEY, stamp TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_aliases (event_key TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_positions (file_key TEXT PRIMARY KEY, sequences TEXT NOT NULL);
    `);
    const find = db.prepare("SELECT stamp FROM usage_files WHERE file_key = ?");
    const mark = db.prepare(`INSERT INTO usage_files(file_key, stamp) VALUES (?, ?)
      ON CONFLICT(file_key) DO UPDATE SET stamp = excluded.stamp`);
    const insert = db.prepare(`INSERT INTO usage_events
      (event_key, time, model, input, output, cache_read, cache_write, cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    // Keep original keys immutable. Only legacy migrations need extra aliases.
    const lookup = db.prepare(`SELECT seq FROM usage_events WHERE event_key = ?
      UNION ALL SELECT seq FROM usage_aliases WHERE event_key = ? LIMIT 1`);
    const findSeq = (id: string) => lookup.get(id, id)?.seq as number | undefined;
    const alias = db.prepare("INSERT OR IGNORE INTO usage_aliases(event_key, seq) VALUES (?, ?)");
    const positions = db.prepare("SELECT sequences FROM usage_positions WHERE file_key = ?");
    const savePositions = db.prepare(`INSERT INTO usage_positions(file_key, sequences) VALUES (?, ?)
      ON CONFLICT(file_key) DO UPDATE SET sequences = excluded.sequences`);
    const sameCall = db.prepare(`SELECT seq FROM usage_events WHERE seq = ? AND time = ? AND model = ?
      AND input = ? AND output = ? AND cache_read = ? AND cache_write = ? AND cost = ?`);
    const rows = db.prepare(`SELECT seq, time, model, input, output, cache_read AS cacheRead,
      cache_write AS cacheWrite, cost, 1 AS calls FROM usage_events WHERE seq > ? ORDER BY seq LIMIT ?`);
    return {
      matches(path: string, stamp: string) {
        const saved = find.get(usageKey(path))?.stamp;
        return saved === `v2:${stamp}`;
      },
      // Commit the checkpoint with the events. An interrupted scan can safely retry.
      record(path: string, stamp: string, calls: UsageCall[], complete: boolean, parent?: string) {
        const key = usageKey(path);
        db.exec("BEGIN IMMEDIATE");
        try {
          // A v1 backup can arrive *after* its upgraded copy. Keep a compact
          // sequence list per file so identical calls in other files stay distinct.
          const previous: number[] = calls.some(c => !c.id)
            ? JSON.parse(String(positions.get(key)?.sequences ?? "[]")) : [];
          const sequences: number[] = [];
          for (const [offset, c] of calls.entries()) {
            const index = c.position ?? offset;
            const legacyKey = (file: string) => usageKey(`${file}:${index}`, c.time, c.model);
            const eventKey = c.id ? usageKey(c.id, c.time, c.model) : legacyKey(path);
            let seq = findSeq(eventKey);
            if (!seq) {
              const matches = (candidate?: number) => candidate && sameCall.get(candidate, c.time, c.model,
                c.input, c.output, c.cacheRead, c.cacheWrite, c.cost) ? candidate : undefined;
              seq = c.id ? matches(findSeq(legacyKey(path))) ?? (parent ? matches(findSeq(legacyKey(parent))) : undefined)
                : matches(previous[index]);
              if (seq) alias.run(eventKey, seq);
              else seq = Number(insert.run(eventKey, c.time, c.model, c.input, c.output, c.cacheRead, c.cacheWrite, c.cost).lastInsertRowid);
            }
            sequences[index] = seq;
          }
          if (complete) savePositions.run(key, JSON.stringify(sequences));
          mark.run(key, complete ? `v2:${stamp}` : "partial");
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      page: (seq: number) => rows.all(seq, USAGE_PAGE_SIZE) as StoredCall[],
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
