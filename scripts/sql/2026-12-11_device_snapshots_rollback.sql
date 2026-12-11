-- 2026-12-11_device_snapshots_rollback.sql
--
-- Undoes 2026-12-11_device_snapshots.sql. The snapshot history is lost: take a DB Snapshot first.
-- The collector keeps working without the table (it reports `snapshot: failed` and carries on).

drop table if exists public.inverter_device_snapshots;
