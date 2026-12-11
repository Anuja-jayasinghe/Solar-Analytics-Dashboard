// shared/domain/deviceSnapshot.js
//
// The nightly device snapshot (#287): the slow-changing facts about the inverter and its logger that
// explain behaviour changes and are in none of the 5-minute telemetry. Firmware, MPPT configuration,
// power limits, the logger's upload cycle. Pure: no I/O. Used by functions/collect_telemetry;
// tests/deviceSnapshot.test.js.
//
// PRIVACY (docs/WORKING_RULES.md §3): an ALLOW-list, not a deny-list. `inverterDetail` has 781
// fields, including the owner's user id, station name and location; only the fields named here are
// ever stored, so a field SolisCloud adds later is dropped until someone chooses to keep it.
//
// Field names are SolisCloud's own, as `docs/SOLIS_API_FIELD_CATALOG.md` lists them. A field the
// answer does not carry is left out, never stored as null or 0.

const FIRMWARE_INVERTER = [
  'version', 'version2', 'hmiVersionAll', 'dspmVersionAll', 'dspsVersionAll',
  'hmilcdVersionAll', 'cpldVersionAll', 'sphVersionAll', 'afciVersionAll'
];
const CONFIG_INVERTER = [
  'model', 'productModel', 'nationalStandards', 'acOutputType', 'dcInputtype', 'dcInputTypeMppt',
  'mpptShow', 'mpptUpv1', 'mpptUpv2', 'mpptUpv3', 'pLimitSet', 'pFactorLimitSet'
];
const STATE_INVERTER = [
  'state', 'stateExceptionFlag', 'faultCodeDesc', 'inverterTemperature', 'dataTimestamp',
  'fullHour', 'eMonth', 'eYear', 'eTotal',
  'pow1', 'pow2', 'pow3', 'pow4', 'pow5', 'pow6', 'pow7', 'pow8',
  'pow1Str', 'pow2Str', 'pow3Str', 'pow4Str', 'pow5Str', 'pow6Str', 'pow7Str', 'pow8Str'
];

const FIRMWARE_COLLECTOR = ['version'];
const CONFIG_COLLECTOR = ['model', 'dataUploadCycle', 'collectorMode', 'connectionOperator'];
const STATE_COLLECTOR = ['state', 'rssi', 'rssiLevel', 'currentWorkingTime', 'totalWorkingTime', 'dataTimestamp'];

export const INVERTER_FIELDS = Object.freeze([...FIRMWARE_INVERTER, ...CONFIG_INVERTER, ...STATE_INVERTER]);
export const COLLECTOR_FIELDS = Object.freeze([...FIRMWARE_COLLECTOR, ...CONFIG_COLLECTOR, ...STATE_COLLECTOR]);

/** A change in any of these is flagged: firmware and settings, not readings that move every day. */
export const WATCHED = Object.freeze({
  inverter: Object.freeze([...FIRMWARE_INVERTER, ...CONFIG_INVERTER]),
  collector: Object.freeze([...FIRMWARE_COLLECTOR, ...CONFIG_COLLECTOR])
});

/** Copy only the allow-listed fields that are present. */
export function pickFields(raw, allow) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of allow) {
    const v = raw[k];
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
}

/**
 * The watched fields whose value differs from the previous snapshot. With no previous snapshot,
 * nothing has "changed" (the first row is a baseline, not an event). A watched field present on
 * only one side counts as changed.
 */
export function changedFields(prev, next, watched) {
  if (!prev) return [];
  return watched.filter((k) => String(prev[k] ?? '') !== String(next[k] ?? ''));
}

/**
 * One snapshot row, ready for `inverter_device_snapshots`.
 * @param {'inverter'|'collector'} kind
 * @param {string} sn
 * @param {string} snapshotDate  local date key (one row per device per night; a re-run overwrites it)
 * @param {object} raw           the `data` of inverterDetail / collectorDetail
 * @param {object|null} prevFields  `fields` of the latest EARLIER snapshot of this device, or null
 */
export function buildSnapshotRow({ kind, sn, snapshotDate, raw, prevFields, capturedAt }) {
  const allow = kind === 'inverter' ? INVERTER_FIELDS : COLLECTOR_FIELDS;
  const fields = pickFields(raw, allow);
  return {
    device_kind: kind,
    device_sn: sn,
    snapshot_date: snapshotDate,
    captured_at: capturedAt,
    fields,
    changed: changedFields(prevFields, fields, WATCHED[kind])
  };
}
