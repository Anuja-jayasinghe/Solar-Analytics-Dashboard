// functions/collect_telemetry/paging.js — read every page of a SolisCloud list endpoint (#286).
//
// Two pagination schemes are in play. The developer portal documents a cursor (`minId`, with
// `total` always 0 and a short page meaning the end); in October 2026 the live API still paged by
// `pageNo` and reported a real `total`, and `minId` repeated page 1 because alarm ids are not
// unique (diagnostics/solis/FINDINGS-2026-10-06.md). So this pages by `pageNo` but trusts neither
// `pages` nor `total` to end early:
//   * a full page means "there may be more", whatever `pages` says;
//   * a short or empty page is the end;
//   * a non-zero `total` that has been reached is the end (saves one empty call);
//   * a page identical to one already read means the API ignored `pageNo`: fail loudly rather
//     than return a silent partial result. So does running past `maxPages`.

export async function readAllPages(fetchPage, { pageSize = 100, maxPages = 200, label = 'list' } = {}) {
  const all = [];
  const seen = new Set();
  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    const data = await fetchPage(pageNo, pageSize);
    const records = data?.records ?? data?.page?.records ?? [];
    if (!records.length) return all;

    const fingerprint = JSON.stringify(records);
    if (seen.has(fingerprint)) {
      throw new Error(`${label}: page ${pageNo} repeats an earlier page; SolisCloud may have switched to cursor paging (#286)`);
    }
    seen.add(fingerprint);
    all.push(...records);

    const total = Number(data?.total ?? data?.page?.total ?? 0);
    if (records.length < pageSize) return all;
    if (total > 0 && all.length >= total) return all;
  }
  throw new Error(`${label}: more than ${maxPages} pages of ${pageSize}; refusing a partial result (#286)`);
}
