// api/_lib/billRehearsal.js
//
// The dry run of the email bill intake (LR-005): put an email Resend already holds through the SAME
// pipeline as the webhook (processInboundEmail), with everything that writes or sends switched off.
// So the intake can be proven on any day, instead of waiting a month for the next bill.
// Tests: tests/billRehearsal.test.js
//
// Real: fetching the email and its PDF from Resend, the recipient, sender, DKIM and account checks, the
//       PDF reading and parsing, and the gate, with this deployment's own settings.
// Off:  Storage, every database write, the approve step and the email.
// Different on purpose: the duplicate checks are reported but do not stop the run, and the gate compares
//       with the records as they stood BEFORE this bill, so an already recorded bill is judged as new.
// Not covered: Gmail forwarding and the webhook's signature.

import { processInboundEmail, loadGateFacts, latestRecordedAccount } from './billInbound.js';
import { composeIntakeEmail } from './notify.js';

// The pipeline wants an ingestion id before it checks the record; nothing is stored under this one.
const NO_INGESTION = '00000000-0000-0000-0000-000000000000';

/** The database with only reads: a write resolves to nothing and never reaches Supabase. */
export function readOnlyDb(db) {
  const ignored = () => {
    const chain = new Proxy({}, {
      get: (_, p) => (p === 'then' ? (ok, bad) => Promise.resolve({ data: null, error: null }).then(ok, bad) : () => chain)
    });
    return chain;
  };
  return {
    from: (table) => ({
      select: (...args) => db.from(table).select(...args),
      insert: ignored,
      update: ignored,
      upsert: ignored,
      delete: ignored
    }),
    rpc: async () => ({ data: null, error: { message: 'dry run: nothing is written' } })
  };
}

/**
 * @param {string} emailId  a Resend received-email id
 * @param {object} deps
 * @param {object} deps.config  inboundConfigFromEnv()
 * @param {object} deps.db      Supabase client (read through readOnlyDb)
 * @param {object} deps.intake  createBillIntake()
 * @param {object} deps.resend  createResendApi()
 */
export async function rehearseInboundEmail(emailId, { config, db, intake, resend }) {
  const reads = readOnlyDb(db);
  const recorded = await latestRecordedAccount(reads);
  const setup = {
    mode: config.mode,
    accountMatchesRecords: recorded && config.solarAccount ? recorded === config.solarAccount : null,
    ratioBoundsSet: Boolean(config.ratioBounds),
    missing: config.problems
  };
  if (config.problems.length) return { outcome: 'not_configured', setup, checks: [] };

  const email = await resend.getReceivedEmail(emailId);
  const event = {
    type: 'email.received',
    data: {
      email_id: emailId,
      to: email?.to,
      cc: email?.cc,
      bcc: email?.bcc,
      received_for: email?.received_for,
      from: email?.from,
      subject: email?.subject
    }
  };

  const seen = { takenInBefore: false, sameFileOnRecord: false };
  const dryIntake = {
    sha256: (buffer) => intake.sha256(buffer),
    findByMessage: async (...args) => { seen.takenInBefore = Boolean(await intake.findByMessage(...args)); return null; },
    findDuplicate: async (hash) => { seen.sameFileOnRecord = Boolean(await intake.findDuplicate(hash)); return null; },
    loadTariff: () => intake.loadTariff(),
    read: (buffer, tariff) => intake.read(buffer, tariff),
    store: async () => ({ ingestionId: NO_INGESTION, filePath: null }),
    saveExtraction: async () => ({ id: NO_INGESTION })
  };

  let wouldSend = null;
  let entry = {};
  const result = await processInboundEmail(event, {
    config: { ...config, mode: 'shadow' }, // shadow never approves, and reports every check
    db: reads,
    intake: dryIntake,
    resend: { ...resend, getReceivedEmail: async () => email },
    notifier: { notify: async (outcome) => { wouldSend = outcome; } },
    log: (e) => { entry = e; },
    gateFacts: (client, args) => loadGateFacts(client, { ...args, asOfBill: true })
  });

  return {
    outcome: result.outcome === 'shadow' ? (result.wouldRecord ? 'would_record' : 'would_review') : result.outcome,
    reason: result.reason ?? null,
    senderDomain: entry.senderDomain ?? null,
    account: result.account ?? null,
    checks: (wouldSend?.checks ?? []).map(({ id, ok, unknown, message }) => ({ id, ok, unknown, message })),
    billingMonth: wouldSend?.bill?.billing_month ?? null,
    emailSubject: wouldSend ? composeIntakeEmail({ ...wouldSend, reviewUrl: config.reviewUrl }).subject : null,
    ...seen,
    setup
  };
}
