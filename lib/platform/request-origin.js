/**
 * Loopback/Host/Origin authority helpers shared by the archive routes and the
 * updater's survivor routes.
 *
 * DSH's own request fence accepts any loopback authority (`localhost`, `[::1]`,
 * 127/8) for a loopback listener and requires an attached Origin to name the
 * same authority as Host. The plugin mirrors that rule instead of demanding one
 * exact spelling from `webServer.getOrigin()`, so `http://localhost:<port>` and
 * `http://127.0.0.1:<port>` behave identically.
 */
import { isIP } from 'node:net';

/** Whether a peer socket address is a loopback address. */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false;
  if (address === '::1' || address === '::ffff:127.0.0.1') return true;
  if (address.startsWith('127.')) return isIP(address) === 4;
  if (address.startsWith('::ffff:127.')) return isIP(address.slice(7)) === 4;
  return false;
}

/** Whether a WHATWG URL hostname names a loopback authority. */
export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  return hostname.startsWith('127.') && isIP(hostname) === 4;
}

/** Effective port of a parsed URL (default ports included). */
function effectivePort(url) {
  if (url.port !== '') return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

/**
 * Whether a request `Host` authority names the same origin the server reports.
 * The exact authority always matches; when the server's own origin is loopback,
 * another loopback spelling on the same port (localhost ↔ 127.0.0.1 ↔ [::1]) is
 * accepted too.
 */
export function matchesOriginHost(origin, authority) {
  let base;
  try { base = new URL(origin); } catch { return false; }
  if (typeof authority !== 'string' || authority === '' || /[\s/\\?#@]/u.test(authority)) return false;
  let candidate;
  try { candidate = new URL(`${base.protocol}//${authority}`); } catch { return false; }
  if (candidate.protocol !== base.protocol) return false;
  if (effectivePort(candidate) !== effectivePort(base)) return false;
  if (candidate.hostname === base.hostname) return true;
  return isLoopbackHostname(base.hostname) && isLoopbackHostname(candidate.hostname);
}

/**
 * Validate an attached `Origin` header against the server origin and the
 * request `Host`. Absent/empty headers pass (non-browser clients); an attached
 * one must use the server's scheme and name an accepted authority.
 */
export function allowedOriginHeader(origin, authority, originHeader) {
  if (originHeader === undefined || originHeader === '') return true;
  let base;
  let parsed;
  try { base = new URL(origin); parsed = new URL(originHeader); } catch { return false; }
  if (parsed.protocol !== base.protocol) return false;
  if (!matchesOriginHost(origin, parsed.host)) return false;
  return parsed.host === authority;
}
