// api/_lib/cebBills/dry-run.js — served at /api/ceb-bills/dry-run by api/ceb-bills/[action].js
//
// Admin only. Test the email bill intake on an email Resend already holds, writing and sending nothing
// (api/_lib/billRehearsal.js).
//
//   GET                   -> { emails: [{ id, receivedAt, senderDomain, subject, attachments }] }, newest first
//   POST { emailId }      -> what the intake would do with it, with every check
//
// Subjects are returned without e-mail addresses (Gmail's forwarding notice names the owner) and with long
// numbers (the account) cut to their last 3 digits.

import { handlePreflightAndMethod } from '../httpSecurity.js';
import { supabase, blockOnConfigProblem } from '../supabaseServer.js';
import { verifyAdminToken } from '../verifyAdminToken.js';
import { withRequestLog } from '../log.js';
import { createBillIntake } from '../billIntake.js';
import { extractPdfText } from '../pdfText.js';
import { createResendApi } from '../resendApi.js';
import { addressOf, inboundConfigFromEnv } from '../billInbound.js';
import { readOnlyDb, rehearseInboundEmail } from '../billRehearsal.js';

export const LIST_LIMIT = 20;
const EMAIL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const maskSubject = (text) => String(text ?? '')
  .replace(/[^\s<>",;()]+@[^\s<>",;()]+/g, '[address]')
  .replace(/\d{6,}/g, (n) => `…${n.slice(-3)}`)
  .slice(0, 160);

/** @param {object} [overrides]  tests replace the auth, environment, database and services */
export function createDryRunHandler(overrides = {}) {
  const verify = overrides.verify ?? verifyAdminToken;
  return async function dryRun(req, res) {
    if (handlePreflightAndMethod(req, res, ['GET', 'POST'])) return;
    const user = await verify(req, res);
    if (!user) return;
    if (!overrides.db && blockOnConfigProblem(res)) return;

    const config = inboundConfigFromEnv(overrides.env ?? process.env);
    if (!config.resendApiKey) return res.status(503).json({ error: 'Email intake is not configured: RESEND_API_KEY is not set' });
    const resend = overrides.resend ?? createResendApi({ apiKey: config.resendApiKey });
    res.setHeader('Cache-Control', 'private, no-store');

    try {
      if (req.method === 'GET') {
        const emails = await resend.listReceived(LIST_LIMIT);
        return res.status(200).json({
          emails: emails.map((e) => ({
            id: e.id,
            receivedAt: e.created_at,
            senderDomain: addressOf(e.from)?.split('@').pop() ?? null,
            subject: maskSubject(e.subject),
            attachments: Array.isArray(e.attachments) ? e.attachments.length : 0
          }))
        });
      }

      const emailId = req.body?.emailId;
      if (typeof emailId !== 'string' || !EMAIL_ID_RE.test(emailId)) return res.status(400).json({ error: 'emailId must be a received email id' });
      const db = overrides.db ?? supabase;
      const intake = overrides.intake ?? createBillIntake({ db: readOnlyDb(db), extractText: extractPdfText });
      return res.status(200).json(await rehearseInboundEmail(emailId, { config, db, intake, resend }));
    } catch (err) {
      console.error('[INTAKE] dry run failed:', err?.message);
      return res.status(500).json({ error: 'The dry run failed. The reason is in the function log.' });
    }
  };
}

export default withRequestLog('ceb-bills/dry-run', createDryRunHandler());
