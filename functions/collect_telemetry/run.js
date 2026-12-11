// functions/collect_telemetry/run.js
//
// Core of the telemetry collector (issue #156). Pure orchestration with INJECTED adapters, so the
// behaviour that matters — dry run writes nothing, a failed day never produces a fake row, an
// empty result is a failure, peak back-fill only ever RAISES a peak — is covered by tests without a
// network or a database. The CLI wiring (real Solis + Supabase) lives in index.js.
//
// For each local day: fetch inverterDay + collector/day, build rows (shared/domain), derive
// uptime (LR-002), write idempotently. Alarms are fetched once for the whole range (paginated).
//
// Adapter contracts:
//   solis.listInverters()                      -> { sn, collectorSn, stationId }
//   solis.inverterDay(sn, dateKey)             -> raw point[]
//   solis.collectorDay(collectorSn, dateKey)   -> raw point[]
//   solis.alarms(sn, stationId, fromKey, toKey)-> raw alarm[] (ALL pages)
//   db.startRun(info) -> id | null ;  db.finishRun(id, patch)
//   db.upsert(table, rows, onConflict)
//   db.replaceSegments(sn, dateKey, rows)
//   db.getSummary(fromKey, toKey)              -> [{ summary_date, total_generation_kwh, peak_power_kw }]
//   db.raisePeak(dateKey, peakKw)              -> boolean (true if a row was changed: its peak was NULL or lower)
//
// Optional (the device snapshot, #287; skipped when the adapters lack them):
//   solis.inverterDetail(sn) / solis.collectorDetail(collectorSn) -> raw detail object
//   db.previousSnapshotFields(kind, sn, beforeDateKey)            -> fields | null

import { addDays, localDateKey } from '../../shared/domain/time.js';
import { buildDayRecords, prepareAlarms, toAlarmRow } from '../../shared/domain/telemetryPipeline.js';
import { buildSnapshotRow } from '../../shared/domain/deviceSnapshot.js';

const CHUNK = 500;
const RECONCILE_TOLERANCE_KWH = 1.5;

/** Map with at most `limit` in flight; the result array is in input order. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function writeChunked(db, table, rows, onConflict) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db.upsert(table, rows.slice(i, i + CHUNK), onConflict);
  }
  return rows.length;
}

/**
 * @param {object} a
 * @param {string[]} a.dates       local date keys to process, ascending
 * @param {boolean} a.write        false = dry run: nothing is written anywhere
 * @param {boolean} [a.fillPeaks]  also raise peak_power_kw on summary rows where it is NULL or lower
 *                                 than the telemetry peak (never lowers, never creates a row)
 */
export async function runCollector({ solis, db, dates, write, fillPeaks = false, concurrency = 1, now = Date.now(), log = () => {}, job = 'collect_telemetry' }) {
  const report = {
    status: 'ok', write, job, dates: dates.length, days: [], alarmsFetched: null, alarmsWritten: 0,
    pointsWritten: 0, daysDerived: 0, failedDays: 0, collectorFailures: 0,
    peaksFilled: 0, peaksWouldFill: 0, reconcile: [], missingSummary: [], snapshot: null, error: null
  };
  if (dates.length === 0) {
    report.status = 'failed';
    report.error = 'no dates to process';
    return report;
  }

  let inv;
  try {
    inv = await solis.listInverters();
    if (!inv?.sn) throw new Error('SolisCloud returned no inverter');
  } catch (e) {
    report.status = 'failed';
    report.error = `inverter lookup failed: ${e.message}`;
    return report;
  }

  const runId = write ? await db.startRun({ job, date_from: dates[0], date_to: dates[dates.length - 1] }) : null;

  // Alarms: once for the whole range. null = the fetch failed (unknown), never "none".
  let alarms = null;
  try {
    const raw = await solis.alarms(inv.sn, inv.stationId, addDays(dates[0], -1), addDays(dates[dates.length - 1], 1));
    alarms = prepareAlarms(raw);
    report.alarmsFetched = alarms.length;
    log(`alarms: ${alarms.length}`);
  } catch (e) {
    report.error = `alarm fetch failed: ${e.message}`;
    log(`WARN ${report.error} — uptime will be derived with alarms unknown`);
  }

  const summaryRows = new Map();
  try {
    for (const r of await db.getSummary(dates[0], dates[dates.length - 1])) summaryRows.set(String(r.summary_date).slice(0, 10), r);
  } catch (e) {
    log(`WARN could not read daily summary for reconciliation: ${e.message}`);
  }

  const processDay = async (dateKey) => {
    const day = { dateKey, status: null, points: 0, uptimePct: null, trips: 0, gaps: 0, error: null };
    try {
      const rawPoints = await solis.inverterDay(inv.sn, dateKey);
      let rawCollector = null;
      if (inv.collectorSn) {
        try {
          rawCollector = await solis.collectorDay(inv.collectorSn, dateKey);
        } catch (e) {
          report.collectorFailures++;
          log(`WARN ${dateKey}: collector/day failed (${e.message}); logger evidence unknown`);
        }
      }

      const rec = buildDayRecords({ sn: inv.sn, collectorSn: inv.collectorSn, dateKey, rawPoints, rawCollector, alarms, now });
      day.status = rec.derived.status;
      day.points = rec.telemetryRows.length;
      day.uptimePct = rec.derived.uptimePct;
      day.trips = rec.derived.tripCount;
      day.gaps = rec.derived.gapCount;

      if (write) {
        // Await FIRST, then add: `report.n += await f()` reads report.n before the await, so
        // concurrent days silently overwrite each other's additions (the counter, not the data).
        const written = await writeChunked(db, 'inverter_telemetry', rec.telemetryRows, 'inverter_sn,ts');
        report.pointsWritten += written;
        await writeChunked(db, 'collector_heartbeats', rec.heartbeatRows, 'collector_sn,ts');
        await db.upsert('inverter_day_uptime', [rec.uptimeRow], 'inverter_sn,day');
        await db.replaceSegments(inv.sn, dateKey, rec.segmentRows);
      }
      report.daysDerived++;

      // Reconciliation against the existing daily summary (report only, never written).
      const summary = summaryRows.get(dateKey);
      if (rec.maxETodayKwh !== null) {
        if (!summary) report.missingSummary.push({ dateKey, solisKwh: rec.maxETodayKwh });
        else if (Math.abs(Number(summary.total_generation_kwh) - rec.maxETodayKwh) > RECONCILE_TOLERANCE_KWH) {
          report.reconcile.push({ dateKey, summaryKwh: Number(summary.total_generation_kwh), solisKwh: rec.maxETodayKwh });
        }
      }

      // Peak back-fill: only where the summary row EXISTS, and only UPWARDS. The stored peak comes
      // from the live job's few samples a day (GitHub runs its 5-minute schedule a handful of times
      // a day), so it is often far below the real one; both are real readings, so the higher wins
      // (shared/domain/dailySummaryMerge.js applies the same rule from the other side).
      // Rounded to the column's 2 decimals first, or 33.524 would "raise" a stored 33.52 every night.
      const peakKw = rec.peakKw === null ? null : Math.round(rec.peakKw * 100) / 100;
      const storedPeak = summary ? summary.peak_power_kw : undefined;
      const raises = storedPeak === null || (storedPeak !== undefined && Number(storedPeak) < peakKw);
      if (fillPeaks && peakKw !== null && summary && raises) {
        if (write) {
          if (await db.raisePeak(dateKey, peakKw)) report.peaksFilled++;
        } else {
          report.peaksWouldFill++;
        }
      }
    } catch (e) {
      day.status = 'failed';
      day.error = e.message;
      report.failedDays++;
      log(`ERROR ${dateKey}: ${e.message}`);
    }
    return day;
  };

  // Days are independent, so up to `concurrency` run at once (the Solis client paces the actual
  // request starts). Results keep the order of `dates`, whatever order they finish in.
  report.days = await mapLimit(dates, Math.max(1, Math.floor(concurrency)), processDay);

  if (write && alarms) {
    try {
      report.alarmsWritten = await writeChunked(db, 'inverter_alarms', alarms.map((a) => toAlarmRow(inv.sn, a)), 'inverter_sn,alarm_code,begin_ts');
    } catch (e) {
      report.error = `alarm write failed: ${e.message}`;
    }
  }

  report.snapshot = await takeDeviceSnapshot({ solis, db, inv, write, now, log });

  const totalPoints = report.days.reduce((s, d) => s + d.points, 0);
  if (report.failedDays > 0 || alarms === null || (report.error && report.error.includes('write failed'))) report.status = 'failed';
  else if (totalPoints === 0) report.status = 'empty'; // nothing processed is not success
  if (report.status !== 'ok' && !report.error) report.error = report.status === 'empty' ? 'no telemetry points for any requested day' : `${report.failedDays} day(s) failed`;

  if (runId !== null && runId !== undefined) {
    await db.finishRun(runId, {
      status: report.status,
      points_written: report.pointsWritten,
      alarms_written: report.alarmsWritten,
      days_derived: report.daysDerived,
      error: report.error
    });
  }
  return report;
}

/**
 * The nightly device snapshot (#287). Additive and best-effort: a failure here, including a
 * missing table before its migration is applied, is reported and logged but never fails the
 * telemetry run. One row per device per local day, so a re-run overwrites tonight's row.
 */
export async function takeDeviceSnapshot({ solis, db, inv, write, now = Date.now(), log = () => {} }) {
  if (typeof solis.inverterDetail !== 'function') return null;
  const result = { status: 'ok', devices: 0, fieldsKept: {}, changed: [], warnings: [], error: null };
  const snapshotDate = localDateKey(now);
  const capturedAt = new Date(now).toISOString();
  const devices = [['inverter', inv.sn, () => solis.inverterDetail(inv.sn)]];
  if (inv.collectorSn && typeof solis.collectorDetail === 'function') {
    devices.push(['collector', inv.collectorSn, () => solis.collectorDetail(inv.collectorSn)]);
  }
  const errors = [];
  for (const [kind, sn, fetchDetail] of devices) {
    try {
      const raw = await fetchDetail();
      // The previous night is only for the "changed" flag: without it (no table yet, a read error)
      // the snapshot is still taken, as a baseline.
      let prevFields = null;
      try {
        prevFields = db?.previousSnapshotFields ? await db.previousSnapshotFields(kind, sn, snapshotDate) : null;
      } catch (e) {
        result.warnings.push(`${kind}: previous snapshot unreadable (${e.message})`);
      }
      const row = buildSnapshotRow({ kind, sn, snapshotDate, raw, prevFields, capturedAt });
      result.fieldsKept[kind] = Object.keys(row.fields);
      if (!result.fieldsKept[kind].length) throw new Error(`${kind}Detail returned none of the snapshot fields`);
      if (write) await db.upsert('inverter_device_snapshots', [row], 'device_kind,device_sn,snapshot_date');
      result.devices++;
      result.changed.push(...row.changed.map((f) => `${kind}.${f}`));
    } catch (e) {
      errors.push(`${kind}: ${e.message}`);
    }
  }
  if (errors.length) {
    result.status = result.devices ? 'partial' : 'failed';
    result.error = errors.join('; ');
    log(`WARN device snapshot ${result.status}: ${result.error}`);
  }
  for (const [kind, f] of Object.entries(result.fieldsKept)) log(`device snapshot: ${kind} kept ${f.length} field(s): ${f.join(', ')}`);
  for (const w of result.warnings) log(`WARN device snapshot: ${w}`);
  if (result.changed.length) log(`device snapshot: changed since the last night: ${result.changed.join(', ')}`);
  return result;
}
