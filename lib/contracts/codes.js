/**
 * One row per stable wire code the Host may return. `http` is the status the
 * route envelope uses, `category` groups the failure for the UI, and `i18n`
 * names the client dictionary key used as a fallback message.
 *
 * Codes are additive: never rename or repurpose one, because user automation
 * and older clients may still receive it.
 */
export const CODES = Object.freeze({
  invalid: { http: 400, category: 'input', retryable: false, i18n: 'errInvalid' },
  confirm: { http: 409, category: 'input', retryable: false, i18n: 'errConfirm' },
  'state-changed': { http: 409, category: 'conflict', retryable: true, i18n: 'errStateChanged' },
  'repair-required': { http: 409, category: 'state', retryable: false, i18n: 'errRepairRequired' },
  'repair-unneeded': { http: 409, category: 'state', retryable: false, i18n: 'errRepairUnneeded' },
  'files-missing': { http: 409, category: 'state', retryable: true, i18n: 'errFilesMissing' },
  'files-exist': { http: 409, category: 'conflict', retryable: true, i18n: 'errFilesExist' },
  'not-archived': { http: 409, category: 'conflict', retryable: true, i18n: 'errNotArchived' },
  'not-found': { http: 409, category: 'conflict', retryable: true, i18n: 'errNotFound' },
  'registry-pending': { http: 409, category: 'state', retryable: true, i18n: 'errRegistryPending' },
  exists: { http: 409, category: 'conflict', retryable: true, i18n: 'errExists' },
  running: { http: 409, category: 'occupancy', retryable: true, i18n: 'errRunning' },
  occupied: { http: 409, category: 'occupancy', retryable: true, i18n: 'errOccupied' },
  'occupancy-unavailable': { http: 409, category: 'occupancy', retryable: true, i18n: 'errOccupancyUnavailable' },
  'restart-required': { http: 409, category: 'occupancy', retryable: false, i18n: 'errRestartRequired' },
  updating: { http: 409, category: 'conflict', retryable: true, i18n: 'errUpdating' },
  'protected-content': { http: 409, category: 'state', retryable: false, i18n: 'errProtected' },
  'unsupported-format': { http: 409, category: 'environment', retryable: false, i18n: 'errUnsupportedFormat' },
  'migration-required': { http: 409, category: 'state', retryable: true, i18n: 'errMigrationRequired' },
  'migration-busy': { http: 409, category: 'state', retryable: true, i18n: 'errMigrationBusy' },
  'config-readonly': { http: 409, category: 'environment', retryable: true, i18n: 'errConfigReadonly' },
  'desktop-unavailable': { http: 409, category: 'environment', retryable: false, i18n: 'errDesktopUnavailable' },
  unmapped: { http: 409, category: 'environment', retryable: false, i18n: 'errUnmapped' },
  'directory-missing': { http: 409, category: 'state', retryable: false, i18n: 'errDirectoryMissing' },
  'permission-denied': { http: 409, category: 'environment', retryable: false, i18n: 'errPermissionDenied' },
  unreachable: { http: 409, category: 'environment', retryable: true, i18n: 'errPermissionDenied' },
  storage: { http: 503, category: 'environment', retryable: true, i18n: 'errStorage' },
  origin: { http: 403, category: 'input', retryable: false, i18n: 'errOrigin' },
  // Updater vocabulary, kept stable on the wire.
  unavailable: { http: 409, category: 'update', retryable: true, i18n: 'errUpdateUnavailable' },
  busy: { http: 409, category: 'update', retryable: true, i18n: 'errUpdateBusy' },
  prepared: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  expired: { http: 410, category: 'update', retryable: false, i18n: 'errUpdateExpired' },
  page: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  state: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  host: { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
  unknown: { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
  overridden: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  version: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  release: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  asset: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  network: { http: 503, category: 'update', retryable: true, i18n: 'errUpdateUnavailable' },
  size: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  archive: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  digest: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  'package-mismatch': { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  'target-changed': { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
  'installation-changed': { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
  'remove-unconfirmed': { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
  'install-unconfirmed': { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
  downgrade: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  'same-version': { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  source: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  target: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  link: { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  'link-confirmation': { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  'registry-host': { http: 409, category: 'update', retryable: false, i18n: 'errUpdateRegistryHost' },
  'stop-profile': { http: 409, category: 'update', retryable: false, i18n: 'errUpdateState' },
  'bundle-in-use': { http: 409, category: 'update', retryable: true, i18n: 'errUpdateState' },
});

/** HTTP status for one wire code; unknown codes map to `409` like 0.4.4 did. */
export function httpStatus(code) {
  return CODES[code]?.http ?? 409;
}
