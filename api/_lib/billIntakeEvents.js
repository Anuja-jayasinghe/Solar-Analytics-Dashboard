// api/_lib/billIntakeEvents.js
//
// The durable record of the email bill intake (LR-005): one row in `bill_intake_events` per email
// handled, saying how it ended and why. The Vercel function log says the same, but Hobby keeps it too
// briefly to investigate a monthly pipeline.
//
// Writing never fails the webhook: an error is one console warning. A missing table (migration
// 2026-12-09_bill_intake_events.sql not applied) is reported and skipped.
//
// A row carries ids, codes, the sender's DOMAIN and at most the last 3 digits of an account
// (docs/WORKING_RULES.md §3). Free text is scrubbed of addresses and long numbers.

import { isMissingTable } from './log.js';

export const INTAKE_EVENTS_TABLE = 'bill_intake_events';

/** Free text (an error message) made safe to store: no addresses, no long numbers, bounded. */
export function scrub(text, max = 300) {
  if (text === null || text === undefined || text === '') return null;
  return String(text)
    .replace(/[^\s<>",;]+@[^\s<>",;]+/g, '[address]')
    .replace(/\d{6,}/g, '[number]')
    .slice(0, max);
}

const short = (v, max = 80) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, max));

/** The table row for one intake log entry (api/_lib/billInbound.js). */
export function intakeEventRow(entry = {}, { requestId = null, release = null } = {}) {
  return {
    request_id: short(requestId, 100),
    release: short(release, 40),
    email_id: short(entry.emailId),
    mode: short(entry.mode, 10),
    outcome: short(entry.outcome, 30) ?? 'unknown',
    reason: short(entry.reason, 60),
    sender_domain: short(entry.senderDomain),
    dkim: short(entry.dkim, 20),
    account_tail: short(entry.account, 8),
    would_record: typeof entry.wouldRecord === 'boolean' ? entry.wouldRecord : null,
    failed_checks: Array.isArray(entry.failed) ? entry.failed.map((f) => String(f).slice(0, 30)) : null,
    emailed: short(entry.emailed, 30),
    ingestion_id: short(entry.ingestionId, 40),
    detail: scrub(entry.detail)
  };
}

/** Write one row. Never throws. Returns true when it was written. */
export async function recordIntakeEvent(db, row) {
  try {
    const { error } = await db.from(INTAKE_EVENTS_TABLE).insert(row);
    if (!error) return true;
    console.warn(
      isMissingTable(error)
        ? `[INTAKE] ${INTAKE_EVENTS_TABLE} does not exist yet (migration 2026-12-09_bill_intake_events.sql): not persisting`
        : `[INTAKE] could not record the event: ${error.message}`
    );
  } catch (err) {
    console.warn('[INTAKE] could not record the event:', err?.message);
  }
  return false;
}
