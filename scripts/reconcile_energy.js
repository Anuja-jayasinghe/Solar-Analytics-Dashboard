// scripts/reconcile_energy.js
// Monthly cross-check: stored daily generation against SolisCloud's own daily and monthly
// rollups (#288). READ-ONLY on both sides: two SolisCloud calls, one Supabase select, no writes.
//
// Usage:
//   node scripts/reconcile_energy.js                  the previous month (Colombo time)
//   node scripts/reconcile_energy.js --month 2025-04  any month; the current one stops at yesterday
//   node scripts/reconcile_energy.js --json           machine-readable output
//
// Exit codes:
//   0  every comparable day agrees (days SolisCloud has no record for are reported, not failed)
//   1  a stored day is missing or disagrees, the month total disagrees, or the check could not run
//
// Needs SUPABASE_URL, SUPABASE_SERVICE_KEY (service_role), SOLIS_API_URL/ID/SECRET.

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { solisFetch } from '../api/_lib/solisAuth.js';
import { exitOnServiceKeyProblem } from '../api/_lib/serviceKeyGuard.js';
import { addDays, localDateKey } from '../shared/domain/time.js';
import { formatReconcileReport, monthDays, previousMonth, reconcileMonth } from '../shared/domain/energyReconcile.js';

const SN = process.env.INVERTER_SN || '1811040244070066';

function parseArgs(argv) {
  const a = { month: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--month') a.month = argv[++i];
    else if (argv[i] === '--json') a.json = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return a;
}

async function solis(path, body) {
  const res = await solisFetch(path, body);
  if (String(res?.code) !== '0') throw new Error(`${path}: ${res?.msg ?? 'unknown error'} (code ${res?.code})`);
  return res.data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const today = localDateKey(Date.now());
  const month = args.month ?? previousMonth(today);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`--month must be YYYY-MM, got ${month}`);
  if (month > today.slice(0, 7)) throw new Error(`${month} has not started`);
  // The current month is still open: check it up to yesterday, and skip the month total.
  const lastDay = month === today.slice(0, 7) ? addDays(today, -1) : null;
  const days = monthDays(month, lastDay);
  if (!days.length) throw new Error(`nothing to check in ${month} yet`);

  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('Missing SUPABASE_URL / SUPABASE_SERVICE_KEY');
  exitOnServiceKeyProblem(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  const { data: stored, error } = await supabase
    .from('inverter_data_daily_summary')
    .select('summary_date, total_generation_kwh')
    .eq('inverter_sn', SN)
    .gte('summary_date', days[0])
    .lte('summary_date', days[days.length - 1]);
  if (error) throw new Error(`inverter_data_daily_summary: ${error.message}`);

  const solisDays = await solis('/v1/api/inverterMonth', { sn: SN, money: 'LKR', month, timeZone: 8 });
  // The month total is a second opinion: if inverterYear fails, the daily check still stands.
  let solisMonths = null;
  try {
    solisMonths = await solis('/v1/api/inverterYear', { sn: SN, money: 'LKR', year: month.slice(0, 4) });
  } catch (err) {
    console.warn(`⚠️ inverterYear unavailable, month total not compared: ${err.message}`);
  }
  if (!Array.isArray(solisDays)) throw new Error('inverterMonth: expected an array of daily records');

  const result = reconcileMonth({ month, stored, solisDays, solisMonths: Array.isArray(solisMonths) ? solisMonths : null, lastDay });
  console.log(args.json ? JSON.stringify(result, null, 2) : formatReconcileReport(result));
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`❌ Energy reconciliation could not run: ${err.message}`);
  process.exit(1);
});
