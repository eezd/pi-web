import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToServer } from "node:timers/promises";
import { enumerateSessionFiles, readLines, runPool } from "./session-list-scanner";
import { addUsage, emptyUsage, tokenKinds, tokens, type UsageBucket, type UsageReport } from "./token-usage";
import { openUsageStore, USAGE_PAGE_SIZE, type UsageCall } from "./token-usage-store";

function validAmount(value: unknown) {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

async function readFileUsage(path: string) {
  const calls: UsageCall[] = [];
  let partial = false;
  let position = 0;
  let header = false;
  let parent: string | undefined;
  function visit(bytes: Buffer) {
    if (!bytes.length) return true;
    // A truncated line can end before the usage key. Validate it before
    // treating the scan as complete, even if there are no amounts to save.
    let entry;
    try { entry = JSON.parse(bytes.toString()); } catch {
      partial = true;
      return true;
    }
    if (!header) {
      if (entry?.type !== "session") {
        partial = true;
        return true;
      }
      header = true;
      parent = typeof entry.parentSession === "string" ? entry.parentSession : undefined;
      return true;
    }
    // Match computeSessionStats, including usage outside the chat transcript.
    const msg = entry?.type === "message" ? entry.message : undefined;
    if (msg?.role !== "assistant" && msg?.role !== "toolResult" &&
        !["usage", "compaction", "branch_summary"].includes(entry?.type)) return true;
    const source = msg ?? entry;
    const u = source.usage;
    if (u === undefined) return true;
    const time = typeof msg?.timestamp === "number" ? msg.timestamp : Date.parse(entry.timestamp);
    if (!Number.isFinite(time) || time < 0 || time >= Date.UTC(10000, 0, 1) ||
        !u || typeof u !== "object" || Array.isArray(u) ||
        tokenKinds.some(key => u[key] !== undefined && (!Number.isSafeInteger(u[key]) || u[key] < 0)) ||
        (u.cost !== undefined && (!u.cost || typeof u.cost !== "object" || Array.isArray(u.cost))) || !validAmount(u.cost?.total)) {
      // Repairing this entry must not shift the keys of later v1 calls.
      position++;
      partial = true;
      return true;
    }
    const call = {
      id: typeof entry.id === "string" ? entry.id : undefined,
      time, model: typeof source.model !== "string" || !source.model ? "—" :
        typeof source.provider === "string" && source.provider ? `${source.provider} / ${source.model}` : source.model,
      input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0,
      cost: u.cost?.total ?? 0, calls: 1,
    };
    if (tokens(call) || call.cost) calls.push({ ...call, position: position++ });
    return true;
  }
  const scan = await readLines(path, 0, Buffer.alloc(0), visit);
  if (scan?.rest.length) visit(scan.rest);
  if (!header && partial) throw new Error("Missing session header");
  return { calls, partial, parent };
}

// A final scan distinguishes unreadable files (keep that family), malformed
// records (save the readable ones and warn), and storage failure (abort).
export async function collectUsage(dir: string, deleting?: string[]) {
  const unreadable = new Set<string>();
  let partial = false;
  const paths = deleting ?? await enumerateSessionFiles(join(dir, "sessions"), () => { partial = true; });
  if (!paths.length) return { partial, unreadable };
  const store = openUsageStore(dir);
  let failure: unknown;
  try {
    await runPool(paths, async path => {
      if (failure) return;
      let stamp: string;
      let result: Awaited<ReturnType<typeof readFileUsage>>;
      try {
        const stat = await lstat(path);
        if (!stat.isFile()) {
          unreadable.add(path);
          return;
        }
        stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        if (!deleting && store.matches(path, stamp)) return;
        result = await readFileUsage(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        if (code?.startsWith("ERR_SQLITE")) failure = error;
        else unreadable.add(path);
        return;
      }
      try {
        store.record(path, stamp, result.calls, !result.partial, result.parent);
        partial ||= result.partial;
      } catch (error) {
        // Let the other readers finish before closing their shared connection.
        failure = error;
      }
    });
    if (failure) throw failure;
    return { partial, unreadable };
  } finally {
    store.close();
  }
}

export function createUsageReader(dir: string) {
  let pending: ReturnType<typeof collectUsage> | undefined;
  const zones = new Map<string, ReturnType<typeof zoneReader>>();
  return (clock: Intl.DateTimeFormat): Promise<UsageReport> => {
    const zone = clock.resolvedOptions().timeZone;
    const read = zones.get(zone) ?? zoneReader(dir, clock);
    zones.delete(zone);
    zones.set(zone, read);
    if (zones.size > 3) zones.delete(zones.keys().next().value!);
    pending ??= collectUsage(dir).finally(() => { pending = undefined; });
    return pending.then(({ partial, unreadable }) => read(partial || unreadable.size > 0));
  };
}

function zoneReader(dir: string, clock: Intl.DateTimeFormat) {
  let seq = 0;
  const grouped = new Map<string, UsageBucket>();
  let updating: Promise<UsageBucket[]> | undefined;
  async function refresh() {
    const store = openUsageStore(dir);
    try {
      // Materialize one bounded page so no SQLite read lock spans the yield.
      for (;;) {
        const page = store.page(seq);
        for (const call of page) {
          const parts = Object.fromEntries(clock.formatToParts(call.time).map(p => [p.type, p.value]));
          const day = `${parts.year}-${parts.month}-${parts.day}`;
          const hour = Number(parts.hour);
          const key = `${day} ${hour} ${call.model}`;
          const bucket = grouped.get(key) ?? { ...emptyUsage(), day, hour, model: call.model };
          addUsage(bucket, call);
          grouped.set(key, bucket);
          seq = call.seq;
        }
        if (page.length < USAGE_PAGE_SIZE) break;
        await yieldToServer();
      }
      return Array.from(grouped.values(), bucket => ({ ...bucket }));
    } finally {
      store.close();
    }
  }
  return async (partial: boolean): Promise<UsageReport> => {
    updating ??= refresh().finally(() => { updating = undefined; });
    return { buckets: await updating, partial };
  };
}

export function usageClock(timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
}

// Also collect CLI sessions and activity while the dashboard is closed.
export function startUsageCollection(dir: string) {
  async function collect() {
    try {
      await collectUsage(dir);
    } catch (error) {
      console.error("[pi-web] Failed to save token usage", error);
    } finally {
      setTimeout(collect, 30_000).unref();
    }
  }
  void collect();
}
