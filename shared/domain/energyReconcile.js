// shared/domain/energyReconcile.js
//
// The monthly cross-check of stored daily generation against SolisCloud's own rollups (#288).
// Pure: no I/O. Used by scripts/reconcile_energy.js; tests/energyReconcile.test.js.
//
// Why: the April 14–21, 2025 archive gap and the 1,301 kWh difference between the yearly rollup
// and the lifetime counter were found by hand (diagnostics/solis/FINDINGS-2026-10-06.md). This
// makes the same comparison every month.
//
// Units: `inverterMonth.energy` and `inverterYear.energy` are raw kWh, even when `energyStr` says
// MWh (`energyPec` = 0.001 is only the display scale; FINDINGS-2026-10-06). Day labels come from
// `dateStr`, because `date` is epoch milliseconds.
//
// Null is not zero (LR-001). A day SolisCloud has no record for is UNKNOWN on that side, never
// 0 kWh, and it is reported, not compared.

/**
 * Per-day tolerance: 1.5 kWh or 1 %, whichever is larger. 1.5 kWh is the nightly collector's own
 * reconcile tolerance (functions/collect_telemetry/run.js) and the daily summary's drop tolerance
 * (dailySummaryMerge.js), so this monthly check never alarms on a day the nightly one passed.
 */
export const DAY_TOLERANCE_KWH = 1.5;
export const DAY_TOLERANCE_PCT = 1;
/** Per-month tolerance against inverterYear: 2 kWh or 0.5 %, whichever is larger. */
export const MONTH_TOLERANCE_KWH = 2;
export const MONTH_TOLERANCE_PCT = 0.5;

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => Math.round(v * 10) / 10;

function withinTolerance(a, b, absKwh, pct) {
  const allowed = Math.max(absKwh, (Math.max(Math.abs(a), Math.abs(b)) * pct) / 100);
  return Math.abs(a - b) <= allowed;
}

/** Every date key of a YYYY-MM month, up to and including `lastDay` when given. */
export function monthDays(monthKey, lastDay = null) {
  const [y, m] = monthKey.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out = [];
  for (let d = 1; d <= days; d++) {
    const key = `${monthKey}-${String(d).padStart(2, '0')}`;
    if (lastDay && key > lastDay) break;
    out.push(key);
  }
  return out;
}

/** The YYYY-MM before the month of `dateKey`. */
export function previousMonth(dateKey) {
  const [y, m] = dateKey.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * Compare one month.
 *
 * @param {object} a
 * @param {string} a.month              YYYY-MM
 * @param {{summary_date:string,total_generation_kwh:number|null}[]} a.stored   our daily summaries
 * @param {{dateStr:string,energy:number}[]} a.solisDays     inverterMonth records
 * @param {{dateStr:string,energy:number}[]|null} [a.solisMonths] inverterYear records, or null if unavailable
 * @param {string|null} [a.lastDay]     the last day to check (a month still in progress stops here)
 * @returns {{ month, ok, days, missingStored, unknownInSolis, mismatches, monthTotal }}
 */
export function reconcileMonth({ month, stored, solisDays, solisMonths = null, lastDay = null }) {
  const ours = new Map();
  for (const r of stored ?? []) {
    const v = num(r.total_generation_kwh);
    if (v !== null) ours.set(String(r.summary_date).slice(0, 10), v);
  }
  const theirs = new Map();
  for (const r of solisDays ?? []) {
    const v = num(r.energy);
    const key = String(r.dateStr ?? '').slice(0, 10);
    if (v !== null && key.startsWith(month)) theirs.set(key, v);
  }

  const days = [];
  const missingStored = [];
  const unknownInSolis = [];
  const mismatches = [];
  for (const date of monthDays(month, lastDay)) {
    const storedKwh = ours.has(date) ? ours.get(date) : null;
    const solisKwh = theirs.has(date) ? theirs.get(date) : null;
    let status;
    if (storedKwh === null && solisKwh === null) status = 'unknown-both';
    else if (solisKwh === null) status = 'unknown-in-solis';
    else if (storedKwh === null) status = 'missing-stored';
    else status = withinTolerance(storedKwh, solisKwh, DAY_TOLERANCE_KWH, DAY_TOLERANCE_PCT) ? 'match' : 'mismatch';

    const row = { date, storedKwh, solisKwh, diffKwh: storedKwh !== null && solisKwh !== null ? round1(storedKwh - solisKwh) : null, status };
    days.push(row);
    if (status === 'missing-stored') missingStored.push(row);
    if (status === 'unknown-in-solis' || status === 'unknown-both') unknownInSolis.push(row);
    if (status === 'mismatch') mismatches.push(row);
  }

  // The month as a whole, against inverterYear: only when every day is stored (a partial sum would
  // be a fabricated shortfall) and SolisCloud has a figure for the month.
  let monthTotal = null;
  const solisMonth = (solisMonths ?? []).find((r) => String(r.dateStr ?? '').slice(0, 7) === month);
  const solisMonthKwh = num(solisMonth?.energy);
  const complete = days.every((d) => d.storedKwh !== null);
  if (solisMonthKwh !== null && complete && !lastDay) {
    const storedKwh = round1(days.reduce((s, d) => s + d.storedKwh, 0));
    monthTotal = {
      storedKwh,
      solisKwh: solisMonthKwh,
      diffKwh: round1(storedKwh - solisMonthKwh),
      ok: withinTolerance(storedKwh, solisMonthKwh, MONTH_TOLERANCE_KWH, MONTH_TOLERANCE_PCT)
    };
  }

  // A day missing from SolisCloud is a source-side archive gap (April 2025): reported, but not
  // a failure of ours. A day we lack, or a disagreement, is.
  const ok = missingStored.length === 0 && mismatches.length === 0 && (monthTotal?.ok ?? true);
  return { month, ok, days, missingStored, unknownInSolis, mismatches, monthTotal };
}

/** A short plain-text report for the run log and the alert issue. */
export function formatReconcileReport(r) {
  const lines = [`Energy reconciliation for ${r.month}: ${r.ok ? 'OK' : 'DISAGREES'}`];
  const compared = r.days.filter((d) => d.status === 'match' || d.status === 'mismatch').length;
  lines.push(`  ${compared} of ${r.days.length} days compared, ${r.mismatches.length} outside tolerance`);
  for (const d of r.mismatches) lines.push(`  ✗ ${d.date}: stored ${d.storedKwh} kWh, SolisCloud ${d.solisKwh} kWh (diff ${d.diffKwh})`);
  for (const d of r.missingStored) lines.push(`  ✗ ${d.date}: no stored summary; SolisCloud has ${d.solisKwh} kWh`);
  for (const d of r.unknownInSolis) {
    lines.push(`  ? ${d.date}: SolisCloud has no record (unknown, not 0)${d.storedKwh !== null ? `; stored ${d.storedKwh} kWh` : ''}`);
  }
  if (r.monthTotal) {
    const t = r.monthTotal;
    lines.push(`  ${t.ok ? '✓' : '✗'} month: stored ${t.storedKwh} kWh, SolisCloud inverterYear ${t.solisKwh} kWh (diff ${t.diffKwh})`);
  } else {
    lines.push('  – month total not compared (a day is missing, the month is open, or inverterYear had no figure)');
  }
  return lines.join('\n');
}
