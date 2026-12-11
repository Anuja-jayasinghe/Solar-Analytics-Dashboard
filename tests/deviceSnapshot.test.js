// tests/deviceSnapshot.test.js — the nightly inverter + logger snapshot (#287): an allow-list of
// device fields only, a "changed" flag against the previous night, and never a failed telemetry run.

import { describe, it, expect } from 'vitest';
import { buildSnapshotRow, changedFields, pickFields, INVERTER_FIELDS, WATCHED } from '../shared/domain/deviceSnapshot.js';
import { takeDeviceSnapshot } from '../functions/collect_telemetry/run.js';

const RAW_INVERTER = {
  sn: '1811040244070066', userId: 'u-123', stationName: 'Home', sno: 'S1', latitude: '7.07', longitude: '80.00',
  hmiVersionAll: '4B', dspmVersionAll: '1A', version: '001F', pLimitSet: 110, pFactorLimitSet: 1,
  mpptShow: 4, dcInputTypeMppt: 3, mpptUpv1: 2, faultCodeDesc: '', inverterTemperature: 41.2, eTotal: 101304
};
const RAW_COLLECTOR = { sn: 'C1', userId: 'u-123', stationName: 'Home', version: 'H4.01', dataUploadCycle: 5, rssi: -61, rssiLevel: 3 };
const NOW = Date.UTC(2026, 11, 11, 19, 0); // 2026-12-12 00:30 Colombo

describe('pickFields() / buildSnapshotRow()', () => {
  it('keeps only allow-listed fields: no owner, station name or location', () => {
    const f = pickFields(RAW_INVERTER, INVERTER_FIELDS);
    expect(f).toMatchObject({ hmiVersionAll: '4B', pLimitSet: 110, mpptShow: 4, eTotal: 101304 });
    for (const k of ['sn', 'userId', 'stationName', 'sno', 'latitude', 'longitude']) expect(f).not.toHaveProperty(k);
  });

  it('leaves out absent and empty fields rather than storing null or 0', () => {
    const f = pickFields(RAW_INVERTER, INVERTER_FIELDS);
    expect(f).not.toHaveProperty('faultCodeDesc');
    expect(f).not.toHaveProperty('sphVersionAll');
  });

  it('flags a firmware or setting change, but not a daily reading', () => {
    const prev = pickFields(RAW_INVERTER, INVERTER_FIELDS);
    const next = { ...prev, hmiVersionAll: '4C', inverterTemperature: 35, eTotal: 101450 };
    expect(changedFields(prev, next, WATCHED.inverter)).toEqual(['hmiVersionAll']);
  });

  it('treats the first snapshot as a baseline, not a change', () => {
    const row = buildSnapshotRow({ kind: 'collector', sn: 'C1', snapshotDate: '2026-12-12', raw: RAW_COLLECTOR, prevFields: null, capturedAt: 'x' });
    expect(row).toMatchObject({ device_kind: 'collector', device_sn: 'C1', snapshot_date: '2026-12-12', changed: [] });
    expect(row.fields).toEqual({ version: 'H4.01', dataUploadCycle: 5, rssi: -61, rssiLevel: 3 });
  });
});

function fakes({ prev = {}, failTable = false, failCollector = false } = {}) {
  const written = [];
  const solis = {
    inverterDetail: async () => RAW_INVERTER,
    collectorDetail: async () => { if (failCollector) throw new Error('code 1'); return RAW_COLLECTOR; }
  };
  const db = {
    previousSnapshotFields: async (kind) => {
      if (failTable) throw new Error('relation "public.inverter_device_snapshots" does not exist');
      return prev[kind] ?? null;
    },
    upsert: async (table, rows, onConflict) => written.push({ table, rows, onConflict })
  };
  return { solis, db, written };
}
const INV = { sn: '1811040244070066', collectorSn: 'C1', stationId: 'st' };

describe('takeDeviceSnapshot()', () => {
  it('writes one row per device per local day, keyed for an idempotent re-run', async () => {
    const { solis, db, written } = fakes();
    const r = await takeDeviceSnapshot({ solis, db, inv: INV, write: true, now: NOW });
    expect(r).toMatchObject({ status: 'ok', devices: 2, changed: [] });
    expect(written.map((w) => [w.table, w.onConflict, w.rows[0].device_kind, w.rows[0].snapshot_date])).toEqual([
      ['inverter_device_snapshots', 'device_kind,device_sn,snapshot_date', 'inverter', '2026-12-12'],
      ['inverter_device_snapshots', 'device_kind,device_sn,snapshot_date', 'collector', '2026-12-12']
    ]);
  });

  it('writes nothing in a dry run', async () => {
    const { solis, db, written } = fakes();
    const r = await takeDeviceSnapshot({ solis, db, inv: INV, write: false, now: NOW });
    expect(r.devices).toBe(2);
    expect(written).toEqual([]);
  });

  it('reports what changed since the previous night', async () => {
    const { solis, db } = fakes({ prev: { collector: { version: 'H4.00', dataUploadCycle: 10 } } });
    const r = await takeDeviceSnapshot({ solis, db, inv: INV, write: true, now: NOW });
    expect(r.changed).toEqual(['collector.version', 'collector.dataUploadCycle']);
  });

  it('a missing table (migration not applied yet) still shows, in a dry run, which fields came back', async () => {
    const { solis, db, written } = fakes({ failTable: true });
    const r = await takeDeviceSnapshot({ solis, db, inv: INV, write: false, now: NOW });
    expect(r.status).toBe('ok');
    expect(r.warnings[0]).toMatch(/does not exist/);
    expect(r.fieldsKept.inverter).toContain('hmiVersionAll');
    expect(r.fieldsKept.collector).toEqual(['version', 'dataUploadCycle', 'rssi', 'rssiLevel']);
    expect(written).toEqual([]);
  });

  it('a failed write is reported, never thrown', async () => {
    const { solis, db } = fakes();
    db.upsert = async () => { throw new Error('relation "public.inverter_device_snapshots" does not exist'); };
    const r = await takeDeviceSnapshot({ solis, db, inv: INV, write: true, now: NOW });
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/does not exist/);
  });

  it('one device failing leaves the other written', async () => {
    const { solis, db, written } = fakes({ failCollector: true });
    const r = await takeDeviceSnapshot({ solis, db, inv: INV, write: true, now: NOW });
    expect(r.status).toBe('partial');
    expect(written).toHaveLength(1);
  });

  it('is skipped when the Solis adapter has no detail calls', async () => {
    expect(await takeDeviceSnapshot({ solis: {}, db: {}, inv: INV, write: true })).toBeNull();
  });
});
