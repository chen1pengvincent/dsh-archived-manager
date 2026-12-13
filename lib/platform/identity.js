/** File identity helpers shared by verified inspection and durable state writes. */
import { createHash } from 'node:crypto';

/**
 * Stable fingerprint of one filesystem entry: everything a replacement would
 * change except the path itself. Used to prove a file did not change between a
 * check and a destructive step (same protocol as the shipped atomic-write and
 * JSONL persistence code).
 * @param stat - `fs.Stats` for the entry.
 * @returns a colon-joined identity string.
 */
export function statIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, stat.nlink].join(':');
}

/** SHA-256 digest of one byte buffer. @param bytes - content. @returns lowercase hex. */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A sortable, unique stamp for quarantine/batch directory names. */
export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(36).slice(2, 6);
}
