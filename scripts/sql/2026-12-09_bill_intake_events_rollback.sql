-- 2026-12-09_bill_intake_events_rollback.sql
--
-- Undoes 2026-12-09_bill_intake_events.sql. The intake history in the table is lost: take a DB Snapshot
-- first. The intake keeps working without it (the writer logs one warning and carries on).

drop table if exists public.bill_intake_events;
