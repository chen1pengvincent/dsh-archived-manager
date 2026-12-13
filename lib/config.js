/**
 * Plugin configuration as a hand-written Standard Schema object.
 *
 * Cordis validates `Config` through the Standard Schema interface, so the
 * plugin stays dependency-free (no zod/valibot). Only operator-level root
 * overrides live here: the user-visible retention setting stays in the
 * plugin-private state document so Settings → Session Manager keeps exactly
 * the same interaction (Lead decision Q7).
 */
import { isAbsolute } from 'node:path';

const ROOT_FIELDS = Object.freeze(['sessionsRoot', 'stateRoot', 'trashRoot', 'updateCacheRoot', 'backupRoot']);

/** Validate and normalize one root override. */
function rootIssue(field, value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    return { message: `${field} must be an absolute path` };
  }
  return undefined;
}

/** The plugin Config object consumed by Cordis (`~standard`). */
export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-archived-manager',
    /** @param value - configuration row from the profile. */
    validate(value) {
      if (value === undefined || value === null) return { value: {} };
      if (typeof value !== 'object' || Array.isArray(value)) return { issues: [{ message: 'config must be an object' }] };
      const issues = [];
      const normalized = {};
      for (const field of ROOT_FIELDS) {
        const issue = rootIssue(field, value[field]);
        if (issue) issues.push({ path: [field], ...issue });
        else if (typeof value[field] === 'string' && value[field].trim() !== '') normalized[field] = value[field];
      }
      if (issues.length > 0) return { issues };
      return { value: normalized };
    },
  }),
});

/** Frozen defaults for an absent config row. */
export const CONFIG_DEFAULTS = Object.freeze({});

/** Normalize a raw config value without throwing (defensive for direct callers). */
export function normalizeConfig(value) {
  const result = Config['~standard'].validate(value);
  return result.issues ? {} : result.value;
}
