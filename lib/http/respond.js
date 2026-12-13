/** JSON response envelope used by every route since 0.4.4. */
import { CODES, httpStatus } from '../contracts/codes.js';

/**
 * Write one JSON response with the plugin's no-store headers.
 * @param response - Node HTTP response.
 * @param status - HTTP status.
 * @param body - JSON-serializable payload.
 */
export function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

/** Map any thrown refusal onto the stable wire envelope. */
export function sendError(response, error) {
  const known = typeof error?.code === 'string' && Object.hasOwn(CODES, error.code);
  const code = known ? error.code : 'storage';
  sendJson(response, httpStatus(code), { ok: false, code, error: error instanceof Error ? error.message : String(error) });
}
