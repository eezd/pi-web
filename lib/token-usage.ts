export const tokenKinds = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type Usage = Record<typeof tokenKinds[number], number> & { cost: number; calls: number };
export type UsageBucket = Usage & { day: string; hour: number; model: string };
export type UsageReport = { buckets: UsageBucket[]; partial: boolean };

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, cost: 0 };
}

export function addUsage(target: Usage, source: Usage) {
  for (const key of tokenKinds) target[key] += source[key];
  target.calls += source.calls;
  target.cost += source.cost;
}

export function tokens(u: Usage) {
  return u.input + u.output + u.cacheRead + u.cacheWrite;
}

export function formatUsageTokens(value: number, locale: string, compact = false) {
  if (value >= 1_000_000) {
    const billions = value >= 1_000_000_000;
    // Keep each unit until its actual threshold, including just below 1B.
    const scaled = billions ? value / 1_000_000_000 : Math.min(value / 1_000_000, 999.99);
    return `${scaled.toLocaleString(locale, { maximumFractionDigits: 2 })}${billions ? "B" : "M"}`;
  }
  if (compact && value >= 1000) return `${Math.min(Math.round(value / 1000), 999)}k`;
  return value.toLocaleString(locale);
}

// Day labels represent calendar dates, including across 23- and 25-hour days.
export function shiftDay(day: string, offset: number) {
  return new Date(Date.parse(day) + offset * 86400000).toISOString().slice(0, 10);
}

export function calendarMonth(month: string) {
  const from = `${month}-01`;
  const next = new Date(from);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { from, to: shiftDay(next.toISOString().slice(0, 10), -1) };
}

export function summarizeUsage(buckets: UsageBucket[], model: string, from: string, to: string) {
  const total = emptyUsage();
  const models = new Map<string, Usage>();
  const selected = buckets.filter(b => (!model || b.model === model) && b.day >= from && b.day <= to);
  const start = from || selected.reduce((first, b) => b.day < first ? b.day : first, to);
  const days = 1 + (Date.parse(to) - Date.parse(start)) / 86400000;
  const hourly = from === to;
  const monthly = !from && days > 31;
  const monthIndex = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
  const units = monthly ? monthIndex(to) - monthIndex(start) + 1 : days;
  const step = Math.ceil(units / 31);
  function axisLabel(index: number) {
    if (hourly) return `${String(index).padStart(2, "0")}:00`;
    if (!monthly) return shiftDay(start, index);
    const month = monthIndex(start) + index;
    return `${Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, "0")}`;
  }
  const bars = Array.from({ length: hourly ? 24 : Math.ceil(units / step) }, (_, i) => ({
    ...emptyUsage(), label: axisLabel(i * step), end: axisLabel(hourly ? i : Math.min(units - 1, (i + 1) * step - 1)),
  }));
  for (const b of selected) {
    addUsage(total, b);
    const row = models.get(b.model) ?? emptyUsage();
    addUsage(row, b);
    models.set(b.model, row);
    const index = monthly ? monthIndex(b.day) - monthIndex(start) : (Date.parse(b.day) - Date.parse(start)) / 86400000;
    addUsage(bars[hourly ? b.hour : Math.floor(index / step)], b);
  }
  return { total, bars, models: [...models].sort((a, b) => tokens(b[1]) - tokens(a[1])) };
}
