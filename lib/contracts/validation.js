/** Shared request/identity validation for the archive manager. */
import { ManagerError } from './errors.js';

/** A released session id: UUID with or without the `session-` prefix. */
export const ID_RE = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A quarantine batch name (bounded, path-free): one path segment that is not
 * `.`/`..` and does not begin with a dot, so the name can never address a
 * parent directory or a reserved dotted sibling.
 */
export const BATCH_RE = /^[0-9A-Za-z][0-9A-Za-z:._-]{0,79}$/;
/** Per-request session cap. */
export const MAX_IDS = 200;

/**
 * Validate and return one session id.
 * @param value - untrusted id.
 * @returns the id.
 * @throws {ManagerError} `invalid` for anything else.
 */
export function assertId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new ManagerError('invalid', 'invalid session id');
  return value;
}

/**
 * Normalize an id list: non-empty, bounded, unique, validated.
 * @param ids - untrusted list.
 * @returns unique ids in first-seen order.
 */
export function normalizeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new ManagerError('invalid', 'ids required');
  if (ids.length > MAX_IDS) throw new ManagerError('invalid', 'too many ids');
  return [...new Set(ids.map(assertId))];
}
