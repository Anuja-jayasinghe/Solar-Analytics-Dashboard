// tests/billRehearsal.test.js
//
// The dry run of the email bill intake (api/_lib/billRehearsal.js, /api/ceb-bills/dry-run): the real
// pipeline and gate, and nothing written or sent. All account numbers and addresses below are made up.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../api/_lib/supabaseServer.js', () => ({ supabase: {}, blockOnConfigProblem: () => false }));

const { rehearseInboundEmail, readOnlyDb } = await import('../api/_lib/billRehearsal.js');
const { createDryRunHandler, maskSubject } = await import('../api/_lib/cebBills/dry-run.js');
const { createBillIntake } = await import('../api/_lib/billIntake.js');
const { inboundConfigFromEnv } = await import('../api/_lib/billInbound.js');
const { validateExtraction } = await import('../api/_lib/cebBillParser.js');
const { eachDateKey } = await import('../shared/domain/time.js');
const { dryRunView, intakeItems } = await import('../src/v3/admin/health.js');

const SOLAR = '1234567890';
const INTAKE = 'bills-x7k2@mail.example.test';
const ID = '181850b9-0000-4000-8000-000000000001';
const ENV = {
  RESEND_WEBHOOK_SECRET: 'x',
  RESEND_API_KEY: 're_test',
  BILL_INTAKE_ADDRESS: INTAKE,
  BILL_SENDER_DOMAINS: 'edl.lk',
  SOLAR_CEB_ACCOUNT: SOLAR,
  BILL_ALERT_TO: 'owner@example.test',
  BILL_INTAKE_MODE: 'auto',
  BILL_RATIO_MIN: '0.9',
  BILL_RATIO_MAX: '1.05'
};
const BILL = {
  account_number: SOLAR,
  billing_month: 'NOVEMBER-2036',
  billing_period_start: '2036-10-03',
  billing_period_end: '2036-11-03',
  units_exported: 4210,
  earnings: 155770,
  export_rate: 37,
  meter_reading_current: 52400,
  meter_reading_previous: 48190
};
const PREVIOUS = { bill_date: '2036-10-03', meter_reading: '48190', account_number: SOLAR };
const THIS_ONE = { bill_date: '2036-11-03', meter_reading: '52400', account_number: SOLAR };

/** The records already hold this bill; `lt('bill_date', …)` hides it, as Postgres would. Writes are spied on. */
function recordedDb({ account = SOLAR } = {}) {
  const writes = vi.fn();
  const from = (table) => {
    let before = null;
    let month = false;
    const chain = {};
    for (const m of ['select', 'order', 'limit', 'gte', 'lte']) chain[m] = () => chain;
    chain.eq = (col) => { if (col === 'billing_month') month = true; return chain; };
    chain.lt = (_, v) => { before = v; return chain; };
    for (const m of ['insert', 'update', 'upsert', 'delete']) chain[m] = (...a) => { writes(table, m, ...a); return chain; };
    chain.then = (ok, bad) => {
      let data = [];
      const rows = [THIS_ONE, PREVIOUS].map((r) => ({ ...r, account_number: account })).filter((r) => !before || r.bill_date < before);
      if (table === 'ceb_data') data = month ? rows.filter((r) => r.bill_date === THIS_ONE.bill_date) : rows;
      if (table === 'inverter_data_daily_summary') data = eachDateKey('2036-10-04', '2036-11-03').map((d) => ({ summary_date: d, total_generation_kwh: '140' }));
      return Promise.resolve({ data, error: null }).then(ok, bad);
    };
    return chain;
  };
  return { db: { from, rpc: vi.fn() }, writes };
}

const intake = () => ({
  sha256: () => 'sha',
  findByMessage: vi.fn(async () => ({ id: 'old' })),
  findDuplicate: vi.fn(async () => ({ id: 'old' })),
  loadTariff: async () => 37,
  read: async () => ({ extracted: BILL, validation: validateExtraction(BILL, 37) }),
  store: vi.fn(),
  saveExtraction: vi.fn()
});

const resend = () => ({
  getReceivedEmail: vi.fn(async () => ({
    to: [INTAKE],
    received_for: [INTAKE],
    from: 'eBill@edl.lk',
    subject: `EDL e-Bill - ${SOLAR}`,
    headers: { from: 'EDL <eBill@edl.lk>' },
    authentication: { dkim: 'pass' }
  })),
  listAttachments: async () => [{ filename: 'b.pdf', content_type: 'application/pdf', size: 10, download_url: 'u' }],
  download: async () => Buffer.from('%PDF-1.7 x'),
  sendEmail: vi.fn()
});

describe('rehearseInboundEmail', () => {
  it('judges an already recorded bill as if it were new, and writes and sends nothing', async () => {
    const { db, writes } = recordedDb();
    const dry = intake();
    const mail = resend();
    const out = await rehearseInboundEmail(ID, { config: inboundConfigFromEnv(ENV), db, intake: dry, resend: mail });
    expect(out.outcome).toBe('would_record');
    expect(out.checks.every((c) => c.ok)).toBe(true);
    expect(out.checks.map((c) => c.id)).toContain('units');
    expect(out).toMatchObject({ takenInBefore: true, sameFileOnRecord: true, billingMonth: 'NOVEMBER-2036' });
    expect(out.setup).toEqual({ mode: 'auto', accountMatchesRecords: true, ratioBoundsSet: true, missing: [] });
    expect(writes).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled(); // even though the configured mode is auto
    expect(dry.store).not.toHaveBeenCalled();
    expect(dry.saveExtraction).not.toHaveBeenCalled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });

  it('shows a wrong account setting', async () => {
    const { db, writes } = recordedDb();
    const out = await rehearseInboundEmail(ID, { config: inboundConfigFromEnv({ ...ENV, SOLAR_CEB_ACCOUNT: '999' }), db, intake: intake(), resend: resend() });
    expect(out).toMatchObject({ outcome: 'config_error', reason: 'account_mismatch', emailSubject: '[Solar bills] Solar bill rejected: check SOLAR_CEB_ACCOUNT' });
    expect(out.setup.accountMatchesRecords).toBe(false);
    expect(writes).not.toHaveBeenCalled();
  });

  it('names the settings that are missing instead of running', async () => {
    const mail = resend();
    const out = await rehearseInboundEmail(ID, { config: inboundConfigFromEnv({ ...ENV, BILL_ALERT_TO: '' }), db: recordedDb().db, intake: intake(), resend: mail });
    expect(out.outcome).toBe('not_configured');
    expect(out.setup.missing).toEqual(['BILL_ALERT_TO']);
    expect(mail.getReceivedEmail).not.toHaveBeenCalled();
  });
});

describe('readOnlyDb', () => {
  it('never passes a write or an rpc to the real client', async () => {
    const { db, writes } = recordedDb();
    const reads = readOnlyDb(db);
    await reads.from('ceb_bill_ingestions').update({ status: 'x' }).eq('id', '1').eq('status', 'received');
    await reads.from('ceb_data').delete().eq('id', 1);
    await reads.from('ceb_data').insert({});
    expect((await reads.rpc('approve_ceb_extraction')).error).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
    expect(reads.storage).toBeUndefined();
  });
});

describe('the real intake over the read-only database (how the endpoint wires it)', () => {
  it('reads still work, and storing is impossible', async () => {
    const queried = [];
    const db = {
      from: (table) => ({
        select: () => {
          queried.push(table);
          const chain = new Proxy({}, { get: (_, p) => (p === 'maybeSingle' ? async () => ({ data: table === 'system_settings' ? { setting_value: '37' } : { id: 'found' }, error: null }) : () => chain) });
          return chain;
        }
      }),
      storage: { from: () => { throw new Error('storage must not be reached'); } }
    };
    const real = createBillIntake({ db: readOnlyDb(db), extractText: async () => '' });
    expect(await real.findDuplicate('h')).toEqual({ id: 'found' });
    expect(await real.findByMessage('email_forward', 'm')).toEqual({ id: 'found' });
    expect(await real.loadTariff()).toBe(37);
    expect(queried).toEqual(['ceb_bill_ingestions', 'ceb_bill_ingestions', 'system_settings']);
    await expect(real.store({ buffer: Buffer.from('%PDF-'), filename: 'x.pdf', ownerId: 'o' })).rejects.toThrow();
  });
});

describe('/api/ceb-bills/dry-run', () => {
  const res = () => {
    const r = { statusCode: 200, headers: {} };
    r.setHeader = (k, v) => { r.headers[k] = v; };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.end = () => r;
    return r;
  };
  const admin = async () => ({ id: 'user_admin' });

  it('is admin only', async () => {
    const mail = resend();
    const handler = createDryRunHandler({ verify: async (_q, s) => { s.status(403).json({}); return null; }, env: ENV, db: {}, resend: mail });
    const r = res();
    await handler({ method: 'POST', headers: {}, body: { emailId: ID } }, r);
    expect(r.statusCode).toBe(403);
    expect(mail.getReceivedEmail).not.toHaveBeenCalled();
  });

  it('lists received emails with account numbers cut short and no addresses', async () => {
    const mail = { listReceived: async () => [{ id: ID, created_at: '2036-11-04T03:00:00Z', from: 'EDL <eBill@edl.lk>', subject: `Bill - ${SOLAR}`, attachments: [{}] }] };
    const r = res();
    await createDryRunHandler({ verify: admin, env: ENV, db: {}, resend: mail })({ method: 'GET', headers: {} }, r);
    expect(r.body.emails).toEqual([{ id: ID, receivedAt: '2036-11-04T03:00:00Z', senderDomain: 'edl.lk', subject: 'Bill - …890', attachments: 1 }]);
    expect(maskSubject(null)).toBe('');
    expect(maskSubject('(Gmail Forwarding Confirmation - Receive Mail from owner@example.test)')).toBe('(Gmail Forwarding Confirmation - Receive Mail from [address])');
  });

  it('refuses a malformed id, and says only that it failed when something breaks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = res();
    await createDryRunHandler({ verify: admin, env: ENV, db: {}, resend: resend() })({ method: 'POST', headers: {}, body: { emailId: '../secrets' } }, bad);
    expect(bad.statusCode).toBe(400);
    const broke = res();
    await createDryRunHandler({ verify: admin, env: ENV, db: { from: () => { throw new Error('secret detail'); } }, resend: resend(), intake: intake() })({ method: 'POST', headers: {}, body: { emailId: ID } }, broke);
    expect(broke.statusCode).toBe(500);
    expect(JSON.stringify(broke.body)).not.toContain('secret detail');
    vi.restoreAllMocks();
  });
});

describe('Admin → Health rows', () => {
  it('says what happened to each email, and marks a wrong setting as bad', () => {
    const [row] = intakeItems([{ id: 1, at: '2036-11-04T03:00:00Z', outcome: 'config_error', reason: 'account_mismatch', sender_domain: 'edl.lk', account_tail: '…890', emailed: 'account_mismatch', mode: 'shadow' }]);
    expect(row).toMatchObject({ label: '2036-11-04 08:30', value: 'Rejected: wrong setting', tone: 'bad' });
    expect(row.tip).toContain('account_mismatch');
    expect(row.tip).toContain('you were emailed');
  });

  it('turns a dry run into a headline and rows, unknown never shown as a pass', () => {
    const view = dryRunView({
      outcome: 'would_review',
      setup: { mode: 'shadow', accountMatchesRecords: true, ratioBoundsSet: false, missing: [] },
      checks: [{ id: 'units', ok: false, unknown: true, message: 'Units check unknown' }]
    });
    expect(view).toMatchObject({ headline: 'Would go to the review queue', tone: 'warn' });
    expect(view.rows.find((r) => r.key === 'check:units')).toMatchObject({ value: 'unknown', tone: 'warn' });
    expect(view.rows.find((r) => r.key === 'setup:ratio')).toMatchObject({ value: 'no', tone: 'bad' });
    expect(dryRunView(null)).toBeNull();
  });
});
