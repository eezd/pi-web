import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { calendarMonth, formatUsageTokens, shiftDay, summarizeUsage, tokens } from "./token-usage.ts";

const { collectUsage, createUsageReader, usageClock } = await createJiti(import.meta.url).import("./token-usage-reader.ts");
const timestamp = "2026-03-08T16:15:00.000Z";
const usage = { input: 7, output: 3, reasoning: 2, cacheRead: 50, cacheWrite: 10, totalTokens: 70, cost: { total: 0.25 } };
const row = (id, provider = "one") => ({
  type: "message", id, timestamp,
  message: { role: "assistant", timestamp: Date.parse(timestamp), provider, model: "model", usage, content: "private text" },
});
const line = entry => JSON.stringify(entry) + "\n";
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "sessions", "project");
  mkdirSync(dir, { recursive: true });
  return {
    root, read: createUsageReader(root),
    write(name, ...entries) {
      const path = join(dir, name + ".jsonl");
      writeFileSync(path, [ { type: "session", id: name, timestamp }, ...entries ].map(line).join(""));
      return path;
    },
  };
}

test("token labels switch units at one million and one billion", () => {
  assert.equal(formatUsageTokens(999_999, "zh-CN"), "999,999");
  assert.equal(formatUsageTokens(1_000_000, "zh-CN"), "1M");
  assert.equal(formatUsageTokens(4_592_738, "zh-CN"), "4.59M");
  assert.equal(formatUsageTokens(57_794_416, "en", true), "57.79M");
  assert.equal(formatUsageTokens(999_999, "zh-CN", true), "999k");
  assert.equal(formatUsageTokens(999_990_000, "zh-CN"), "999.99M");
  assert.equal(formatUsageTokens(999_995_000, "zh-CN"), "999.99M");
  assert.equal(formatUsageTokens(999_999_999, "zh-CN", true), "999.99M");
  assert.equal(formatUsageTokens(1_000_000_000, "zh-CN"), "1B");
  assert.equal(formatUsageTokens(1_258_963_421, "zh-CN", true), "1.26B");
  assert.equal(formatUsageTokens(2_500_000_000, "ru"), "2,5B");
  assert.equal(formatUsageTokens(123_000, "en", true), "123k");
  assert.equal(formatUsageTokens(1_500_000, "ru"), "1,5M");
});

test("local day, hourly buckets, overlapping forks, provider filters and private fields", async t => {
  const { read, write } = fixture(t);
  write("parent", row("a"), row("b"));
  write("fork", row("a"), row("c", "two"), { ...row("d"), message: { role: "user", usage } });
  const [local, utc] = await Promise.all([read(usageClock("Asia/Shanghai")), read(usageClock("UTC"))]);
  assert.equal(local.partial, false);
  assert.ok(!JSON.stringify(local).includes("private text"));
  const summary = summarizeUsage(local.buckets, "", "2026-03-09", "2026-03-09");
  assert.equal(summary.bars.length, 24);
  assert.equal(tokens(summary.bars[0]), 210);
  assert.equal(summary.total.cost, 0.75);
  assert.equal(summary.total.calls, 3);
  assert.equal(summary.models.length, 2);
  assert.equal(tokens(summarizeUsage(local.buckets, "one / model", "", "2026-03-09").total), 140);
  assert.equal(tokens(summarizeUsage(utc.buckets, "", "2026-03-09", "2026-03-09").total), 0);
  assert.throws(() => usageClock("bad zone"), RangeError);
});

test("persist appends and rewrites once, retaining usage after deletion and restart", async t => {
  const { read, write, root } = fixture(t);
  const clock = usageClock("UTC");
  const path = write("live", row("a"));
  assert.equal((await read(clock)).buckets[0].calls, 1);
  const next = line(row("b"));
  appendFileSync(path, next.slice(0, -4));
  assert.equal((await read(clock)).partial, true);
  appendFileSync(path, next.slice(-4));
  assert.equal((await read(clock)).buckets[0].calls, 2);
  write("live", row("c", "new"));
  const report = await read(clock);
  assert.deepEqual(report.buckets.map(b => [b.model, b.calls]), [["one / model", 2], ["new / model", 1]]);
  rmSync(path);
  assert.deepEqual(await read(clock), report);
  const restarted = createUsageReader(root);
  assert.deepEqual(await restarted(clock), report);
  write("restored", row("a"), row("b"), row("c", "new"));
  assert.deepEqual(await restarted(clock), report);
  const db = readFileSync(join(root, "pi-web", "token-usage.sqlite"));
  assert.ok(!db.includes("private text") && !db.includes(path));
});

test("a damaged prefix does not hide readable events, and a missing header keeps the file", async t => {
  const { root, read, write } = fixture(t);
  const path = write("prefixed", row("saved"));
  writeFileSync(path, "{broken\n" + readFileSync(path, "utf8"));
  const missing = write("missing");
  writeFileSync(missing, line(row("no-header")));
  const result = await collectUsage(root, [path, missing]);
  assert.equal(result.partial, true);
  assert.deepEqual([...result.unreadable], [missing]);
  assert.equal((await read(usageClock("UTC"))).buckets[0].calls, 1);
});

test("opening a v1 session with the SDK preserves event counts across migration, fork and restart", async t => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { root, read, write } = fixture(t);
  const path = write("legacy", row(undefined), row(undefined));
  const clock = usageClock("UTC");
  const before = await read(clock);
  assert.equal(before.buckets[0].calls, 2);
  const backup = readFileSync(path);
  const manager = SessionManager.open(path);
  const entries = manager.getEntries();
  assert.ok(entries[0].id && entries[1].id && entries[0].id !== entries[1].id);
  assert.equal(JSON.parse(readFileSync(path, "utf8").split("\n")[0]).version, 3);
  assert.deepEqual(await read(clock), before);
  write("forked", ...entries);
  assert.deepEqual(await createUsageReader(root)(clock), before);
  writeFileSync(path, backup);
  assert.deepEqual(await createUsageReader(root)(clock), before);
  const upgraded = SessionManager.open(path, join(root, "sessions", "project"));
  const fork = upgraded.createBranchedSession(upgraded.getLeafId());
  assert.ok(fork);
  await collectUsage(root, [fork]);
  assert.deepEqual(await createUsageReader(root)(clock), before);
  appendFileSync(path, line(row("distinct")));
  assert.equal((await read(clock)).buckets[0].calls, 3);
});

test("an older backup arriving after a modern file does not merge independent matching calls", async t => {
  const { root, read, write } = fixture(t);
  const clock = usageClock("UTC");
  write("modern", row("first"), row("second"));
  write("other", row("third"));
  const before = await read(clock);
  assert.equal(before.buckets[0].calls, 3);
  write("modern", row(undefined), row(undefined));
  assert.deepEqual(await createUsageReader(root)(clock), before);
  write("modern", row("new-first"), row("new-second"));
  assert.deepEqual(await createUsageReader(root)(clock), before);
});

test("invalid amounts and a truncated usage key warn and can be repaired without losing tokens", async t => {
  const { root, read, write } = fixture(t);
  const clock = usageClock("UTC");
  const damaged = row("bad");
  damaged.message.usage = { input: "bad", output: 5 };
  const path = write("broken", damaged, row("good"));
  const first = await read(clock);
  assert.equal(first.partial, true);
  assert.equal(first.buckets[0].calls, 1);
  write("broken", row("bad"), row("good"));
  appendFileSync(path, '{"type":"message","message":{"role":"assistant","usag');
  assert.equal((await read(clock)).partial, true);
  write("broken", row("bad"), row("good"), row("tail"));
  const saved = await createUsageReader(root)(clock);
  assert.equal(saved.partial, false);
  assert.equal(tokens(saved.buckets[0]), 210);
});

test("repairing a bad v1 amount keeps later entries in their original positions", async t => {
  const { read, write } = fixture(t);
  const clock = usageClock("UTC");
  const first = row(undefined);
  const second = row(undefined, "two");
  for (const broken of [{ output: -1 }, { cacheRead: null }, { cacheWrite: 0.5 }, { cost: { total: "bad" } }]) {
    first.message.usage = { ...usage, ...broken };
    write("old", first, second);
    const result = await read(clock);
    assert.equal(result.partial, true);
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].calls, 1);
  }
  write("old", row(undefined), second);
  const repaired = await read(clock);
  assert.equal(repaired.partial, false);
  assert.equal(repaired.buckets.reduce((sum, b) => sum + tokens(b), 0), 140);
});

test("cold history yields between pages and concurrent readers reuse their own time zone", async t => {
  const { read, write } = fixture(t);
  write("many", ...Array.from({ length: 1300 }, (_, i) => row(String(i))));
  const clock = usageClock("UTC");
  const format = clock.formatToParts.bind(clock);
  let formatted = 0;
  let yieldedAt = 0;
  clock.formatToParts = time => {
    if (++formatted === 1) setImmediate(() => { yieldedAt = formatted; });
    return format(time);
  };
  const [first, second] = await Promise.all([read(clock), read(clock)]);
  assert.ok(yieldedAt > 0 && yieldedAt < 1300);
  assert.equal(formatted, 1300);
  assert.equal(first.buckets[0].calls, 1300);
  assert.deepEqual(first, second);
  assert.equal((await read(usageClock("Asia/Shanghai"))).buckets[0].hour, 0);
  assert.deepEqual(await read(clock), first);
  assert.equal(formatted, 1300, "returning to UTC must not replay old rows");
});

test("background import survives deletion without opening the dashboard, including concurrent scans", async t => {
  const { root, read, write } = fixture(t);
  const path = write("cli", row("one"));
  await Promise.all([collectUsage(root), collectUsage(root)]);
  rmSync(path);
  const report = await read(usageClock("UTC"));
  assert.equal(report.buckets[0].calls, 1);
  assert.equal(tokens(report.buckets[0]), 70);
});

test("calendar months include leap days, local midnight and year boundaries", async t => {
  const { read, write } = fixture(t);
  write("monthly", ...["2023-12-31T16:00Z", "2024-02-29T15:59Z", "2024-02-29T16:00Z"].map((time, i) => {
    const item = row(String(i));
    item.message.timestamp = Date.parse(time);
    return item;
  }));
  const { buckets } = await read(usageClock("Asia/Shanghai"));
  const { from, to } = calendarMonth("2024-02");
  assert.equal(to, "2024-02-29");
  assert.equal(calendarMonth("2024-12").to, "2024-12-31");
  const feb = summarizeUsage(buckets, "one / model", from, to);
  assert.equal(feb.bars.length, 29);
  assert.equal(feb.bars.at(-1).calls, 1);
  assert.equal(feb.total.calls, 1);
  const all = summarizeUsage(buckets, "", "", "2024-03-01");
  assert.deepEqual(all.bars.map(b => [b.label, b.calls]), [["2024-01", 1], ["2024-02", 1], ["2024-03", 1]]);
});

test("include tool, summary and cache warming usage without guessing their models", async t => {
  const { read, write } = fixture(t);
  write("tools", { type: "message", timestamp, id: "t", message: { role: "toolResult", usage } },
    { type: "compaction", timestamp, id: "c", usage }, { type: "branch_summary", timestamp, id: "b", usage },
    { type: "usage", kind: "cache_warm", provider: "one", model: "m", timestamp, id: "w", usage });
  const { buckets } = await read(usageClock("America/New_York"));
  assert.equal(buckets.find(b => b.model === "—").calls, 3);
  assert.equal(buckets.find(b => b.model === "one / m").hour, 12);
  assert.equal(shiftDay("2026-03-09", -2), "2026-03-07");
  const result = summarizeUsage(buckets, "", "2026-01-01", "2026-04-01");
  assert.ok(result.bars.length <= 31);
  assert.equal(result.bars.reduce((n, b) => n + tokens(b), 0), 280);
});
