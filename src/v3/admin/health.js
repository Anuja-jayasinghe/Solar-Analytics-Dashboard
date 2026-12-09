// src/v3/admin/health.js
//
// Data health for the admin, derived only from what the read API already returns: how fresh the daily
// totals are, whether days are missing, and whether a bill is overdue. Nothing is invented: a figure with no
// source says so. (The nightly collector's own run log is private and not exposed yet.)

import { diffDays } from '../../../shared/domain/time.js';

export const REPO_URL = 'https://github.com/Anuja-jayasinghe/Solar-Analytics-Dashboard';

/** Workflows an admin may need, each opening its GitHub Actions page. Always a dry run first. */
export const MAINTENANCE = Object.freeze([
  { id: 'db-snapshot.yml', label: 'Take a DB snapshot', note: 'Read-only export of the tables. Do this before anything that writes.' },
  { id: 'backfill-telemetry.yml', label: 'Backfill telemetry', note: 'Re-reads a date range from SolisCloud. Dry run by default.' },
  { id: 'backfill-daily-summaries.yml', label: 'Backfill daily summaries', note: 'Rebuilds missing daily totals from the Solis month API. Dry run by default.' },
  { id: 'data-freshness-check.yml', label: 'Run the freshness check', note: 'Opens an issue if data has stopped arriving.' }
]);

export const workflowUrl = (id) => `${REPO_URL}/actions/workflows/${id}`;

const BILL_OVERDUE_DAYS = 40; // bills arrive about monthly; later than this deserves a look

/**
 * @param {{totals:object|null, todayKey:string|null}} input
 * @returns {{label:string, value:string, tone:'good'|'warn'|'bad'|'neutral', tip:string}[]}
 */
export function freshnessItems({ totals, todayKey }) {
  const gen = totals?.generation ?? null;
  const earn = totals?.earnings ?? null;
  const items = [];

  if (!gen || !gen.lastDay || !todayKey) {
    items.push({ label: 'Latest daily total', value: 'unknown', tone: 'neutral', tip: 'No daily totals have been read yet.' });
  } else {
    const age = diffDays(gen.lastDay, todayKey); // 1 = yesterday, which is normal
    items.push({
      label: 'Latest daily total',
      value: gen.lastDay,
      tone: age <= 1 ? 'good' : age <= 3 ? 'warn' : 'bad',
      tip: age <= 1 ? 'Yesterday is in: collection is current.' : `${age} days ago. If this keeps growing, collection has stopped: check the freshness check and the collector workflows.`
    });
    items.push({
      label: 'Days without a reading',
      value: String(gen.missingDays),
      tone: gen.missingDays === 0 ? 'good' : 'warn',
      tip: `${gen.missingDays} day${gen.missingDays === 1 ? '' : 's'} between ${gen.firstDay} and ${gen.lastDay} have no daily total. They are shown as unknown, never as zero.`
    });
  }

  if (!earn || !earn.lastBillDate || !todayKey) {
    items.push({ label: 'Latest bill', value: 'none yet', tone: 'neutral', tip: 'No approved bill yet.' });
  } else {
    const age = diffDays(earn.lastBillDate, todayKey);
    items.push({
      label: 'Latest bill',
      value: earn.lastBillDate,
      tone: age <= BILL_OVERDUE_DAYS ? 'good' : 'warn',
      tip: age <= BILL_OVERDUE_DAYS ? `${age} days ago.` : `${age} days ago: a newer bill may be waiting to be uploaded.`
    });
    if (earn.billsWithoutEarnings) {
      items.push({ label: 'Bills without earnings', value: String(earn.billsWithoutEarnings), tone: 'warn', tip: 'These bills are left out of the earnings total and the money gap until an earnings figure is added.' });
    }
  }
  return items;
}

// ---------------------------------------------------------------------------------------------
// Monitoring (issue #241): rows for GET /api/ops/status
// ---------------------------------------------------------------------------------------------

/** An ISO instant as Colombo local "YYYY-MM-DD HH:MM", or a dash. */
export function localStamp(iso) {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
}

const RUN_TONE = { ok: 'good', empty: 'warn', failed: 'bad', running: 'neutral' };
const NOT_SET_UP = 'Not set up yet: the migration has not been applied.';

/** What a section says when it could not be read. null when it has rows. */
export function sectionProblem(section) {
  if (!section || section.rows) return null;
  return section.problem === 'not_set_up' ? NOT_SET_UP : 'Could not be read right now.';
}

/** The newest collector runs. A run that wrote nothing is "empty", never "ok" (it did not succeed). */
export function runItems(rows = []) {
  return rows.map((r) => {
    const wrote = [r.points_written ? `${r.points_written} points` : null, r.alarms_written ? `${r.alarms_written} alarms` : null, r.days_derived ? `${r.days_derived} days` : null].filter(Boolean).join(', ');
    return {
      key: String(r.id),
      label: `${r.job} · ${localStamp(r.started_at)}`,
      value: r.status,
      tone: RUN_TONE[r.status] ?? 'neutral',
      tip: r.status === 'failed' ? `Error: ${r.error || 'none recorded'}` : wrote ? `Wrote ${wrote}.` : 'Wrote nothing.'
    };
  });
}

export function alertItems(rows = []) {
  return rows.map((a) => ({
    key: a.key,
    label: a.title,
    value: `since ${localStamp(a.opened_at)}`,
    tone: 'bad',
    tip: `Checked ${a.occurrences} time${a.occurrences === 1 ? '' : 's'}; last email ${localStamp(a.last_sent_at)}.`
  }));
}

export function errorItems(rows = []) {
  return rows.map((e) => ({
    key: e.fingerprint,
    label: `${e.source === 'api' ? 'API' : 'Browser'}: ${e.message.length > 70 ? `${e.message.slice(0, 69)}…` : e.message}`,
    value: `${e.occurrences}×`,
    tone: 'warn',
    tip: `${e.route || 'unknown page'} · release ${e.release || 'unknown'} · first ${localStamp(e.first_seen_at)}, last ${localStamp(e.last_seen_at)}`
  }));
}

// ---------------------------------------------------------------------------------------------
// Email bill intake (LR-005): what happened to each email, and the dry run
// ---------------------------------------------------------------------------------------------

const INTAKE_OUTCOMES = {
  recorded: ['Recorded', 'good'],
  shadow: ['In the queue', 'good'],
  review: ['Needs review', 'warn'],
  needs_attention: ['Needs attention', 'warn'],
  discarded: ['Discarded: another account', 'neutral'],
  ignored: ['Ignored', 'neutral'],
  duplicate: ['Already taken in', 'neutral'],
  off: ['Intake is off', 'warn'],
  config_error: ['Rejected: wrong setting', 'bad'],
  failed: ['Failed', 'bad']
};

const outcomeOf = (key) => INTAKE_OUTCOMES[key] ?? [key, 'neutral'];

export function intakeItems(rows = []) {
  return rows.map((r) => {
    const [value, tone] = outcomeOf(r.outcome);
    const tip = [
      r.reason ? `Reason: ${r.reason}` : null,
      r.sender_domain ? `from ${r.sender_domain}` : null,
      r.account_tail ? `account ${r.account_tail}` : null,
      r.failed_checks?.length ? `failed checks: ${r.failed_checks.join(', ')}` : null,
      r.would_record === true ? 'auto mode would have recorded it' : null,
      r.emailed ? 'you were emailed' : 'no email sent',
      r.mode ? `mode ${r.mode}` : null,
      r.detail
    ].filter(Boolean).join(' · ');
    return { key: String(r.id), label: localStamp(r.at), value, tone, tip };
  });
}

const DRY_RUN_HEADLINES = {
  would_record: ['Passes every check: auto mode would record it', 'good'],
  would_review: ['Would go to the review queue', 'warn'],
  discarded: ['Would be thrown away: not the solar account', 'bad'],
  config_error: ['Would be rejected: the account setting is wrong', 'bad'],
  ignored: ['Would be ignored', 'bad'],
  needs_attention: ['Could not be used', 'bad'],
  not_configured: ['The intake is not fully configured', 'bad']
};

/** The dry run's answer as a headline and rows. */
export function dryRunView(result) {
  if (!result) return null;
  const [headline, tone] = DRY_RUN_HEADLINES[result.outcome] ?? [result.outcome, 'neutral'];
  const { setup = {} } = result;
  const yesNo = (key, label, value) => ({ key, label, value: value === null || value === undefined ? 'unknown' : value ? 'yes' : 'no', tone: value === true ? 'good' : value === false ? 'bad' : 'neutral' });
  const rows = [
    yesNo('setup:account', 'Account setting matches your recorded bills', setup.accountMatchesRecords),
    yesNo('setup:ratio', 'Units ratio bounds are set', setup.ratioBoundsSet),
    { key: 'setup:mode', label: 'Intake mode', value: setup.mode ?? 'unknown', tone: setup.mode === 'off' ? 'bad' : 'neutral' },
    ...(setup.missing?.length ? [{ key: 'setup:missing', label: 'Settings not set', value: setup.missing.join(', '), tone: 'bad' }] : []),
    ...(result.reason ? [{ key: 'reason', label: 'Reason', value: result.reason, tone: 'neutral' }] : []),
    ...(result.checks ?? []).map((c) => ({
      key: `check:${c.id}`,
      label: c.message,
      value: c.ok ? 'pass' : c.unknown ? 'unknown' : 'fail',
      tone: c.ok ? 'good' : c.unknown ? 'warn' : 'bad'
    }))
  ];
  return { headline, tone, rows };
}
