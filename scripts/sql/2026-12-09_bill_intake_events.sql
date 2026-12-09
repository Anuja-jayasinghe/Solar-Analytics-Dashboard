-- 2026-12-09_bill_intake_events.sql
--
-- LR-005: one durable row for every email the bill intake handled, with why it ended as it did.
--
-- WHY: the December 2026 bill was discarded with a 200 answer. The reason existed only in the Vercel
-- function log, which Hobby keeps too briefly: six days later nothing said what had happened.
--
-- WHEN TO RUN: before or after the code is deployed. The writer treats a missing table as "not set up
-- yet": it logs one warning and carries on. Take a DB Snapshot first (docs/MIGRATIONS.md).
--
-- PRIVACY (docs/WORKING_RULES.md §3): no e-mail addresses, no subjects, no full account numbers, no
-- bill figures. The sender appears as its domain only, an account as its last 3 digits.
--
-- RETENTION: kept (about a dozen rows a year).
--
-- ACCESS: RLS on, no policies, every privilege revoked from anon and authenticated: only the service
-- role (the API) reads and writes it.
--
-- Purely additive and idempotent: it touches no existing table.

create table if not exists public.bill_intake_events (
  id             bigint       generated always as identity primary key,
  at             timestamptz  not null default now(),
  request_id     text,
  release        text,
  email_id       text,
  mode           text,
  outcome        text         not null,
  reason         text,
  sender_domain  text,
  dkim           text,
  account_tail   text,
  would_record   boolean,
  failed_checks  text[],
  emailed        text,
  ingestion_id   text,        -- no foreign key: deleting a bill must not erase its history
  detail         text
);
create index if not exists bill_intake_events_at_idx on public.bill_intake_events (at desc);

alter table public.bill_intake_events enable row level security;
revoke all on public.bill_intake_events from anon, authenticated;

-- VERIFY (expect: RLS on, 0 policies, no rows from the second query):
--
--   select c.relrowsecurity, (select count(*) from pg_policies p where p.tablename = c.relname) as policies
--     from pg_class c join pg_namespace n on n.oid = c.relnamespace
--    where n.nspname = 'public' and c.relname = 'bill_intake_events';
--
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_schema = 'public' and table_name = 'bill_intake_events' and grantee in ('anon', 'authenticated');
--
-- ROLLBACK: 2026-12-09_bill_intake_events_rollback.sql
