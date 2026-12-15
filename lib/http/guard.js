/**
 * Request admission: exact method, loopback peer, the configured Host/Origin
 * pair, same-origin and the plugin's CSRF header. These guards are the reason
 * archive mutations cannot be reached cross-site or from a remote browser.
 */
import { sendJson } from './respond.js';
import { allowedOriginHeader, isLoopbackAddress, matchesOriginHost } from '../platform/request-origin.js';

/**
 * @param options - `origin` from the host web server (optional).
 * @returns `guard(request, response, method)` predicate.
 */
export function createGuard({ origin } = {}) {
  let hostOrigin;
  try { hostOrigin = origin ? new URL(origin) : undefined; }
  catch { hostOrigin = undefined; }
  return function guard(request, response, method) {
    if (request.method !== method) {
      response.writeHead(405, { allow: method });
      response.end();
      return false;
    }
    const address = request.socket && request.socket.remoteAddress;
    if (!isLoopbackAddress(address)) {
      sendJson(response, 403, { ok: false, code: 'origin', error: 'loopback only' });
      return false;
    }
    if (hostOrigin && (!matchesOriginHost(origin, request.headers.host)
      || !allowedOriginHeader(origin, request.headers.host, request.headers.origin))) {
      sendJson(response, 403, { ok: false, code: 'origin', error: 'unexpected host origin' });
      return false;
    }
    const originHeader = request.headers.origin;
    if (originHeader !== undefined && originHeader !== '') {
      let same = false;
      try { same = new URL(originHeader).host === request.headers.host; }
      catch { same = false; }
      if (!same) {
        sendJson(response, 403, { ok: false, code: 'origin', error: 'cross-origin refused' });
        return false;
      }
    }
    if (method === 'POST' && request.headers['x-archived-manager'] !== '1') {
      sendJson(response, 403, { ok: false, code: 'origin', error: 'missing x-archived-manager header' });
      return false;
    }
    return true;
  };
}

/** Refusal reason for a non-loopback deployment, surfaced in existing status text. */
export const REMOTE_ACCESS_NOTICE = '插件只接受本机回环地址的请求；通过远程访问打开 DSH 时，会话管理操作不可用。';
