"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { listenForStackedDialogEscape } from "@/lib/stacked-dialog";
import { formatCostShort } from "@/lib/session-stats-format";
import { calendarMonth, formatUsageTokens, shiftDay, summarizeUsage, tokenKinds, tokens, type UsageReport } from "@/lib/token-usage";
import "./token-usage.css";

const ranges = ["total", "today", "week", "month"] as const;
const color = (key: string) => `var(--${key})`;
const percent = (value: number, total: number) => total ? `${(100 * value / total).toFixed(1)}%` : "—";

function useUsage() {
  const [snapshot, setSnapshot] = useState<{ report: UsageReport; updated: Date }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;
    async function update() {
      clearTimeout(timer);
      if (document.hidden || pending) return;
      pending = true;
      setBusy(true);
      try {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const response = await fetch(`/api/token-usage?timeZone=${encodeURIComponent(zone)}`, { signal: controller.signal });
        if (!response.ok) throw new Error(String(response.status));
        const report: UsageReport = await response.json();
        if (!controller.signal.aborted) {
          setSnapshot({ report, updated: new Date() });
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        pending = false;
        if (!controller.signal.aborted) {
          setBusy(false);
          if (!document.hidden) timer = setTimeout(update, 10000);
        }
      }
    }
    void update();
    document.addEventListener("visibilitychange", update);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [revision]);
  return { snapshot, failed, busy, refresh: () => setRevision(n => n + 1) };
}

export function TokenUsagePanel({ onClose }: { onClose: () => void }) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const { snapshot, failed, busy, refresh } = useUsage();
  const [range, setRange] = useState<typeof ranges[number] | "date" | "calendar">("total");
  const [month, setMonth] = useState("");
  const [date, setDate] = useState("");
  const [model, setModel] = useState("");
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const stop = listenForStackedDialogEscape(document, onClose);
    return () => { stop(); element.close(); };
  }, [onClose]);

  const buckets = snapshot?.report.buckets ?? [];
  const choices = [...new Set(buckets.map(b => b.model))].sort();
  const today = snapshot?.updated.toLocaleDateString("sv-SE") ?? "";
  const months = [...new Set(buckets.map(b => b.day.slice(0, 7)).concat(today ? [today.slice(0, 7)] : []))].sort().reverse();
  const end = range === "date" ? date : today;
  const { from, to } = range === "calendar" ? calendarMonth(month) : {
    from: !end || range === "total" ? "" : shiftDay(end, range === "week" ? -6 : range === "month" ? -29 : 0),
    to: end,
  };
  return <dialog ref={dialog} className="usage-panel" aria-labelledby="usage-title" onCancel={onClose}
    onClick={event => { if (event.target === dialog.current) onClose(); }}>
    <div>
      <header>
        <h2 id="usage-title">{t("usage.title")}</h2>
        {snapshot && !failed && <span className="usage-live">{t("usage.auto")} · {snapshot.updated.toLocaleTimeString(locale, { hour12: false })}</span>}
        <button type="button" disabled={busy} onClick={refresh} title={t("sidebar.refresh")} aria-label={t("sidebar.refresh")}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M20 10a8 8 0 1 0-1 7M20 4v6h-6" /></svg>
        </button>
        <button type="button" onClick={onClose} aria-label={t("agents.close")}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m5 5 14 14M5 19 19 5" /></svg>
        </button>
      </header>
      <div className="usage-body">
        <div className="usage-filters">
          <div>{ranges.map(key => <button type="button" key={key} aria-pressed={range === key} onClick={() => setRange(key)}>{t(`usage.${key}`)}</button>)}</div>
          <label className="usage-date">
            <span>{range === "date" ? date : t("usage.date")}</span>
            <input type="date" aria-label={t("usage.date")} max={today} value={range === "date" ? date : ""}
              onChange={e => { setDate(e.target.value); setRange(e.target.value ? "date" : "total"); }} />
          </label>
          <select className="usage-month" aria-label={t("usage.calendar")} value={range === "calendar" ? month : ""}
            onChange={e => { setMonth(e.target.value); setRange(e.target.value ? "calendar" : "total"); }}>
            <option value="">{t("usage.calendar")}</option>
            {months.map(value => <option key={value}>{value}</option>)}
          </select>
          <select className="usage-model" aria-label={t("usage.models")} value={model} onChange={e => setModel(e.target.value)}>
            <option value="">{t("usage.models")}</option>
            {model && !choices.includes(model) && <option>{model}</option>}
            {choices.map(name => <option key={name} value={name}>{name === "—" ? t("i18n.unknown") : name}</option>)}
          </select>
        </div>
        {(failed || snapshot?.report.partial) && <p role="alert">{t(failed ? "usage.failed" : "usage.partial")}</p>}
        {snapshot ? <UsageCharts report={snapshot.report} from={from} to={to} model={model} choose={setModel} /> : !failed && <p role="status">{t("sessionPanel.loading")}</p>}
        <p>{t("usage.note")}</p>
      </div>
    </div>
  </dialog>;
}

function UsageCharts({ report, from, to, model, choose }: {
  report: UsageReport; from: string; to: string; model: string; choose: (name: string) => void;
}) {
  const { t, locale } = useI18n();
  const { total, bars, models } = summarizeUsage(report.buckets, model, from, to);
  const sum = tokens(total);
  const tickStep = Math.ceil((bars.length - 1) / 5);
  const number = (n: number) => n.toLocaleString(locale);
  const tokenCount = (n: number) => n >= 1_000_000
    ? <span title={number(n)}>{formatUsageTokens(n, locale)}</span>
    : number(n);
  const peak = Math.max(1, ...bars.map(tokens));
  const cards = [
    [t("usage.tokens"), tokenCount(sum)], [t("usage.cost"), formatCostShort(total.cost) ?? "—"],
    [t("usage.hit"), percent(total.cacheRead, total.cacheRead + total.cacheWrite + total.input)], [t("usage.calls"), number(total.calls)],
  ] as const;
  let start = 0;
  const segments = tokenKinds.map(key => {
    const end = start + total[key];
    const segment = `${color(key)} ${start / sum * 100}% ${end / sum * 100}%`;
    start = end;
    return segment;
  });
  return <>
    <div className="usage-cards">{cards.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
    {total.calls === 0 ? <p role="status">{t("session.noUsage")}</p> : <>
      <div className="usage-charts">
        <section>
          <h3>{t("usage.mix")}</h3>
          <div className="usage-mix">
            <div className="usage-ring" style={{ background: sum ? `conic-gradient(${segments.join(",")})` : "var(--border)" }} aria-hidden="true">
              <div><strong>{formatUsageTokens(sum, locale, true)}</strong>Tokens</div>
            </div>
            <div className="usage-legend">{tokenKinds.map(key => <div key={key}>
              <i style={{ background: color(key) }} />{t(`session.${key}`)}<b>{tokenCount(total[key])}</b><span>{percent(total[key], sum)}</span>
            </div>)}</div>
          </div>
        </section>
        <section>
          <h3>{t("usage.trend")} <span>{bars[0].label} – {bars.at(-1)?.end}</span></h3>
          <div className="usage-plot">
            <div className="usage-axis">{[peak, Math.round(peak / 2), 0].map((n, i) => <span key={i}>{formatUsageTokens(n, locale, true)}</span>)}</div>
            <div className="usage-bars">{bars.map((b, i) => {
              const label = b.label === b.end ? b.label : `${b.label} – ${b.end}`;
              return <button type="button" key={b.label} aria-label={`${label} · ${number(tokens(b))} Tokens`}>
                {tokenKinds.map(key => <i key={key} style={{ height: `${b[key] / peak * 100}%`, background: color(key) }} />)}
                {(i === 0 || i === bars.length - 1 || (i % tickStep === 0 && bars.length - 1 - i >= tickStep * 0.8)) && <small>{b.label.length === 7 ? b.label.slice(2) : b.label.slice(-5)}</small>}
                <span className="usage-tip" style={i < bars.length / 2 ? { left: 0 } : { right: 0 }}>
                  <b>{label} · {formatUsageTokens(tokens(b), locale)}</b>
                  {tokenKinds.map(key => <span key={key}>{t(`session.${key}`)} <b>{formatUsageTokens(b[key], locale)}</b></span>)}
                </span>
              </button>;
            })}</div>
          </div>
        </section>
      </div>
      <section className="usage-table">
        <h3>{t("usage.breakdown")}</h3>
        <div><table>
          <thead><tr>{[t("common.models"), "Tokens", t("usage.share"), ...tokenKinds.map(key => t(`session.${key}`)), t("usage.calls"), t("usage.cost")].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{models.map(([name, row]) => <tr key={name}>
            <td><button type="button" onClick={() => choose(model ? "" : name)}>{name === "—" ? t("i18n.unknown") : name}</button></td>
            <td>{tokenCount(tokens(row))}</td><td>{percent(tokens(row), sum)}</td>
            {tokenKinds.map(key => <td key={key}>{tokenCount(row[key])}</td>)}<td>{number(row.calls)}</td><td>{formatCostShort(row.cost) ?? "—"}</td>
          </tr>)}</tbody>
        </table></div>
      </section>
    </>}
  </>;
}
