// tests/energyReconcile.test.js — the monthly stored-vs-SolisCloud energy check (#288).

import { describe, it, expect } from 'vitest';
import { formatReconcileReport, monthDays, previousMonth, reconcileMonth } from '../shared/domain/energyReconcile.js';

const stored = (pairs) => pairs.map(([d, kwh]) => ({ summary_date: d, total_generation_kwh: kwh }));
const solis = (pairs) => pairs.map(([d, kwh]) => ({ dateStr: d, energy: kwh, date: 0 }));
// February 2026 has 28 days.
const feb = monthDays('2026-02');
const full = (kwh) => feb.map((d) => [d, kwh]);

describe('monthDays() / previousMonth()', () => {
  it('lists every day, stopping at lastDay', () => {
    expect(feb).toHaveLength(28);
    expect(monthDays('2024-02')).toHaveLength(29);
    expect(monthDays('2026-12', '2026-12-03')).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
  });
  it('crosses New Year', () => {
    expect(previousMonth('2027-01-03')).toBe('2026-12');
    expect(previousMonth('2026-12-11')).toBe('2026-11');
  });
});

describe('reconcileMonth()', () => {
  it('passes a month that agrees and compares the month total', () => {
    const r = reconcileMonth({
      month: '2026-02', stored: stored(full(150.04)), solisDays: solis(full(150.0)), solisMonths: solis([['2026-02', 4200]])
    });
    expect(r.ok).toBe(true);
    expect(r.monthTotal).toMatchObject({ storedKwh: 4201.1, solisKwh: 4200, ok: true });
  });

  it('lets a small steady daily bias through per day, but the month total catches it', () => {
    const r = reconcileMonth({
      month: '2026-02',
      stored: stored(full(151.4)), // 1.4 kWh: inside the collector's 1.5 kWh
      solisDays: solis(full(150.0)),
      solisMonths: solis([['2026-02', 4200]])
    });
    expect(r.days.every((d) => d.status === 'match')).toBe(true);
    expect(r.ok).toBe(false); // the month total catches a steady bias the per-day check lets through
    expect(r.mismatches).toEqual([]);
    expect(r.monthTotal).toMatchObject({ storedKwh: 4239.2, solisKwh: 4200, ok: false });
  });

  it('flags a day outside tolerance', () => {
    const s = full(150);
    s[9] = [feb[9], 120];
    const r = reconcileMonth({ month: '2026-02', stored: stored(s), solisDays: solis(full(150)) });
    expect(r.ok).toBe(false);
    expect(r.mismatches.map((d) => [d.date, d.diffKwh])).toEqual([['2026-02-10', -30]]);
  });

  it('flags a day we lack that SolisCloud has', () => {
    const r = reconcileMonth({ month: '2026-02', stored: stored(full(150).slice(1)), solisDays: solis(full(150)) });
    expect(r.ok).toBe(false);
    expect(r.missingStored.map((d) => d.date)).toEqual(['2026-02-01']);
    expect(r.monthTotal).toBeNull(); // a partial sum would be a fabricated shortfall
  });

  it('keeps a day SolisCloud lacks as unknown, never 0, and does not fail on it (April 2025 shape)', () => {
    const theirs = full(150).filter(([d]) => d < '2026-02-14' || d > '2026-02-21');
    const r = reconcileMonth({ month: '2026-02', stored: stored(full(150)), solisDays: solis(theirs) });
    expect(r.ok).toBe(true);
    expect(r.unknownInSolis).toHaveLength(8);
    expect(r.unknownInSolis.every((d) => d.solisKwh === null && d.diffKwh === null)).toBe(true);
  });

  it('treats a stored null as missing, not as 0', () => {
    const s = full(150);
    s[0] = [feb[0], null];
    const r = reconcileMonth({ month: '2026-02', stored: stored(s), solisDays: solis(full(150)) });
    expect(r.missingStored.map((d) => d.storedKwh)).toEqual([null]);
  });

  it('a real measured 0 on both sides matches', () => {
    const r = reconcileMonth({ month: '2026-02', stored: stored(full(0)), solisDays: solis(full(0)) });
    expect(r.ok).toBe(true);
    expect(r.days.every((d) => d.status === 'match')).toBe(true);
  });

  it('fails a month total that disagrees with inverterYear', () => {
    const r = reconcileMonth({
      month: '2026-02', stored: stored(full(150)), solisDays: solis(full(150)), solisMonths: solis([['2026-02', 3000]])
    });
    expect(r.ok).toBe(false);
    expect(r.monthTotal.ok).toBe(false);
  });

  it('an open month stops at lastDay and skips the month total', () => {
    const r = reconcileMonth({
      month: '2026-02', lastDay: '2026-02-05', stored: stored(full(150)), solisDays: solis(full(150)), solisMonths: solis([['2026-02', 1]])
    });
    expect(r.days).toHaveLength(5);
    expect(r.monthTotal).toBeNull();
    expect(r.ok).toBe(true);
  });

  it('reports in plain text', () => {
    const s = full(150);
    s[9] = [feb[9], 120];
    const text = formatReconcileReport(reconcileMonth({ month: '2026-02', stored: stored(s), solisDays: solis(full(150)) }));
    expect(text).toMatch(/^Energy reconciliation for 2026-02: DISAGREES/);
    expect(text).toContain('2026-02-10: stored 120 kWh, SolisCloud 150 kWh');
  });
});
