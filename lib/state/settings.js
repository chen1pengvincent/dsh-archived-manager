/** Retention-setting vocabulary and validation (schema version 1). */
import { ManagerError } from '../contracts/errors.js';

/** The only offered retention windows (0 = disabled). */
export const RETENTION_DAYS = new Set([0, 7, 30, 90]);

/**
 * Validate one retention value.
 * @param raw - untrusted days value.
 * @returns integer days.
 * @throws {ManagerError} `invalid` for an unsupported window.
 */
export function retentionDays(raw) {
  const days = Number(raw);
  if (raw === undefined || raw === null || !Number.isInteger(days) || !RETENTION_DAYS.has(days)) {
    throw new ManagerError('invalid', 'trashRetentionDays must be one of 0, 7, 30, 90');
  }
  return days;
}
