// tests/alarmPaging.test.js — the collector reads every alarm page, whichever pagination scheme
// SolisCloud answers with, and never returns a silent partial result (#286).

import { describe, it, expect, vi } from 'vitest';
import { readAllPages } from '../functions/collect_telemetry/paging.js';

const recs = (from, n) => Array.from({ length: n }, (_, i) => ({ id: `a${from + i}` }));

describe('readAllPages()', () => {
  it('reads past page 1 when the answer is cursor-style: total 0, no pages, a full first page', async () => {
    const pages = [recs(0, 100), recs(100, 100), recs(200, 7)];
    const fetchPage = vi.fn(async (pageNo) => ({ total: 0, records: pages[pageNo - 1] ?? [] }));
    const all = await readAllPages(fetchPage, { pageSize: 100 });
    expect(all).toHaveLength(207);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('ignores a `pages` of 1 while full pages keep coming', async () => {
    const pages = [recs(0, 100), recs(100, 5)];
    const fetchPage = vi.fn(async (pageNo) => ({ page: { pages: 1, total: 0, records: pages[pageNo - 1] } }));
    expect(await readAllPages(fetchPage)).toHaveLength(105);
  });

  it('stops at a reached non-zero total without an extra empty call (October 2026 shape)', async () => {
    const fetchPage = vi.fn(async () => ({ total: 100, pages: 1, records: recs(0, 100) }));
    expect(await readAllPages(fetchPage)).toHaveLength(100);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('returns [] for an empty first page', async () => {
    expect(await readAllPages(async () => ({ total: 0, records: [] }))).toEqual([]);
  });

  it('fails loudly when the API ignores pageNo and repeats page 1', async () => {
    const fetchPage = async () => ({ total: 0, records: recs(0, 100) });
    await expect(readAllPages(fetchPage, { label: 'alarmList' })).rejects.toThrow(/page 2 repeats/);
  });

  it('fails loudly past the page cap instead of returning part of the range', async () => {
    const fetchPage = async (pageNo) => ({ total: 0, records: recs(pageNo * 10, 10) });
    await expect(readAllPages(fetchPage, { pageSize: 10, maxPages: 3 })).rejects.toThrow(/more than 3 pages/);
  });
});
