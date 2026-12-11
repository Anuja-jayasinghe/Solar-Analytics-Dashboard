-- 2026-12-11_device_snapshots.sql
--
-- #287: one row per device per night with the slow-changing facts SolisCloud's inverterDetail and
-- collectorDetail report: firmware, MPPT configuration, power limits, the logger's upload cycle.
-- None of it is in the 5-minute telemetry; it dates events such as the 2026 PV-input shifts and
-- may settle the "8 PV positions vs 4 MPPTs" question (diagnostics/solis/FINDINGS-2026-10-06.md).
--
-- WHEN TO RUN: before or after the code is deployed. The nightly collector treats a missing table
-- as "not set up yet": it logs a warning, reports `snapshot: failed` and carries on; the telemetry
-- run itself does not fail. Take a DB Snapshot first (docs/MIGRATIONS.md).
--
-- PRIVACY (docs/WORKING_RULES.md §3): `fields` holds only an allow-list of device fields
-- (shared/domain/deviceSnapshot.js). No owner, user id, station name, address or GPS.
--
-- RETENTION: kept (two rows a night, about 730 a year).
--
-- ACCESS: RLS on, no policies, every privilege revoked from anon and authenticated: only the service
-- role reads and writes it.
--
-- Purely additive and idempotent: it touches no existing table.

create table if not exists public.inverter_device_snapshots (
  id             bigint       generated always as identity primary key,
  device_kind    text         not null check (device_kind in ('inverter', 'collector')),
  device_sn      text         not null,
  snapshot_date  date         not null,
  captured_at    timestamptz  not null default now(),
  fields         jsonb        not null,
  changed        text[]       not null default '{}',   -- watched fields that differ from the previous snapshot
  unique (device_kind, device_sn, snapshot_date)
);
create index if not exists inverter_device_snapshots_changed_idx
  on public.inverter_device_snapshots (snapshot_date desc) where cardinality(changed) > 0;

alter table public.inverter_device_snapshots enable row level security;
revoke all on public.inverter_device_snapshots from anon, authenticated;

-- VERIFY (expect: RLS on, 0 policies, no rows from the second query):
--
--   select c.relrowsecurity, (select count(*) from pg_policies p where p.tablename = c.relname) as policies
--     from pg_class c join pg_namespace n on n.oid = c.relnamespace
--    where n.nspname = 'public' and c.relname = 'inverter_device_snapshots';
--
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_schema = 'public' and table_name = 'inverter_device_snapshots' and grantee in ('anon', 'authenticated');
--
-- After the next nightly run: two rows for today, and later
--   select snapshot_date, device_kind, changed from public.inverter_device_snapshots where cardinality(changed) > 0;
--
-- ROLLBACK: 2026-12-11_device_snapshots_rollback.sql
