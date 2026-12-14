/** JSON response envelope used by every route since 0.4.4. */
import { httpStatus } from '../contracts/codes.js';
import { describeError } from '../contracts/errors.js';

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
  const { code, message } = describeError(error);
  sendJson(response, httpStatus(code), { ok: false, code, error: message });
}
