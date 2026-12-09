import { useState } from 'react';
import { Glass } from '../ui/Glass.jsx';
import { Info } from '../ui/Info.jsx';
import { Note } from '../ui/Note.jsx';
import { useResource } from '../data/context.js';
import { MAINTENANCE, alertItems, dryRunView, errorItems, freshnessItems, intakeItems, localStamp, runItems, sectionProblem, workflowUrl } from './health.js';
import { useAdminApi, useAdminLoad } from './useAdmin.js';

const TONE = { good: 'var(--good)', warn: 'var(--warn)', bad: 'var(--bad)', neutral: 'var(--ink2)' };

/** Is data arriving? Derived from the read API only. Maintenance opens the matching GitHub workflow (dry run first). */
export function HealthTab() {
  const live = useResource('live');
  const totals = useResource('totals');
  const items = freshnessItems({ totals: totals.data, todayKey: live.data?.todayKey ?? null });
  const loading = (totals.loading || live.loading) && !totals.data;
  return (
    <section className="v3-twocol">
      <Glass card aria-label="Data freshness" style={{ gap: 12 }}>
        <div>
          <h2 className="v3-h2">Is data arriving?</h2>
          <div className="v3-sub">From the daily totals and the bills already in the system</div>
        </div>
        {(totals.error || live.error) && <Note tone="bad">Could not read the data status ({(totals.error ?? live.error).code ?? 'error'}).</Note>}
        {loading ? <div className="v3-skeleton" style={{ height: 100 }} aria-busy="true" aria-label="Loading" /> : (
          <div className="v3-healthlist">
            {items.map((i) => (
              <div key={i.label} className="v3-healthrow">
                <span className="v3-mut">{i.label}{(i.tone === 'warn' || i.tone === 'bad') && i.tip && <Info label={`About ${i.label.toLowerCase()}`} text={i.tip} />}</span>
                <b style={{ color: TONE[i.tone] }}>{i.value}</b>
              </div>
            ))}
          </div>
        )}
      </Glass>

      <Monitoring />

      <IntakeTest />

      <Glass card aria-label="Maintenance" style={{ gap: 12 }}>
        <div>
          <h2 className="v3-h2">Maintenance</h2>
          <div className="v3-sub">Always a dry run first; take a snapshot before anything that writes</div>
        </div>
        <div className="v3-maint">
          {MAINTENANCE.map((m) => (
            <div key={m.id} className="v3-maintrow">
              <div><b>{m.label}</b><div className="v3-sub" style={{ marginTop: 2 }}>{m.note}</div></div>
              <a className="v3-btn" href={workflowUrl(m.id)} target="_blank" rel="noopener noreferrer">Open in GitHub</a>
            </div>
          ))}
        </div>
        <Note>These open the workflow on GitHub. Nothing here changes data by itself.</Note>
      </Glass>
    </section>
  );
}

function Rows({ items, empty }) {
  if (!items.length) return <div className="v3-sub" style={{ margin: 0 }}>{empty}</div>;
  return (
    <div className="v3-healthlist">
      {items.map((i) => (
        <div key={i.key} className="v3-healthrow">
          <span className="v3-mut">{i.label}{i.tip && <Info label={`About ${i.label}`} text={i.tip} />}</span>
          <b style={{ color: TONE[i.tone] }}>{i.value}</b>
        </div>
      ))}
    </div>
  );
}

function Section({ title, section, items, empty }) {
  const problem = sectionProblem(section);
  return (
    <div>
      <h3 className="v3-sub" style={{ margin: '0 0 4px' }}><b>{title}</b></h3>
      {problem ? <Note>{problem}</Note> : <Rows items={items} empty={empty} />}
    </div>
  );
}

/** Collector runs, open alerts and recent errors (issue #241), from GET /api/ops/status. Admin only. */
function Monitoring() {
  const api = useAdminApi();
  const { data, error, loading } = useAdminLoad(api.opsStatus);
  return (
    <Glass card aria-label="Monitoring" style={{ gap: 12 }}>
      <div>
        <h2 className="v3-h2">Monitoring</h2>
        <div className="v3-sub">Alerts are emailed as they open; this is the same picture on demand</div>
      </div>
      {error && <Note tone="bad">Could not read the monitoring status ({error.code ?? 'error'}).</Note>}
      {loading && !data ? <div className="v3-skeleton" style={{ height: 100 }} aria-busy="true" aria-label="Loading" /> : data && (
        <>
          <Section title="Open alerts" section={data.alerts} items={alertItems(data.alerts?.rows ?? [])} empty="None. Everything the watchdog checks is fine." />
          <Section title="Collector runs" section={data.runs} items={runItems(data.runs?.rows ?? [])} empty="No runs recorded in the log yet." />
          <Section title="Bill emails" section={data.intake} items={intakeItems(data.intake?.rows ?? [])} empty="No bill email recorded yet." />
          <Section title="Recent errors" section={data.errors} items={errorItems(data.errors?.rows ?? [])} empty="No errors recorded in the past 30 days." />
        </>
      )}
    </Glass>
  );
}

/** The dry run of the email bill intake (LR-005): any received email through the real checks, changing nothing. */
function IntakeTest() {
  const api = useAdminApi();
  const { data, error, loading } = useAdminLoad(api.listBillEmails);
  const [chosen, setChosen] = useState('');
  const [run, setRun] = useState({ busy: false, result: null, error: null });
  const emails = data?.emails ?? [];
  const emailId = chosen || emails.find((e) => e.attachments > 0)?.id || emails[0]?.id || '';
  const view = dryRunView(run.result);

  const start = async () => {
    setRun({ busy: true, result: null, error: null });
    try {
      setRun({ busy: false, result: await api.dryRunBillEmail(emailId), error: null });
    } catch (err) {
      setRun({ busy: false, result: null, error: err });
    }
  };

  return (
    <Glass card aria-label="Test the bill email intake" style={{ gap: 12 }}>
      <div>
        <h2 className="v3-h2">Test the bill email intake</h2>
        <div className="v3-sub">Puts a received email through the real checks. Stores nothing, sends nothing.</div>
      </div>
      {error && <Note tone="bad">Could not list the received emails: {error.message}</Note>}
      {loading && !data ? <div className="v3-skeleton" style={{ height: 40 }} aria-busy="true" aria-label="Loading" /> : data && !emails.length && <Note>No received email to test with.</Note>}
      {emails.length > 0 && (
        <div className="v3-intaketest">
          <select className="v3-field" value={emailId} disabled={run.busy} aria-label="Received email" onChange={(e) => { setChosen(e.target.value); setRun({ busy: false, result: null, error: null }); }}>
            {emails.map((e) => <option key={e.id} value={e.id}>{`${localStamp(e.receivedAt)} · ${e.subject || e.senderDomain || 'no subject'}`}</option>)}
          </select>
          <button type="button" className="v3-btn" disabled={run.busy || !emailId} onClick={start}>{run.busy ? 'Running…' : 'Dry run'}</button>
        </div>
      )}
      {run.error && <Note tone="bad">{run.error.message}</Note>}
      {view && (
        <div aria-live="polite">
          <b style={{ color: TONE[view.tone] }}>{view.headline}</b>
          <div style={{ marginTop: 6 }}><Rows items={view.rows} empty="" /></div>
          {run.result.sameFileOnRecord && <Note>This PDF is already on record. A real run would stop there as a duplicate; the checks above treat it as new.</Note>}
        </div>
      )}
    </Glass>
  );
}
