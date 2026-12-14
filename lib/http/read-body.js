/** Bounded JSON request-body reader. */
import { ManagerError } from '../contracts/errors.js';

export const DEFAULT_BODY_LIMIT = 64 * 1024;

/**
 * Read a JSON body with a hard byte cap; oversized or malformed bodies are
 * `invalid` refusals (status 400) and the socket is destroyed.
 * @param request - Node HTTP request.
 * @param maximum - byte limit.
 * @returns parsed body, `{}` for an empty body.
 */
export function readBody(request, maximum = DEFAULT_BODY_LIMIT) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maximum) {
        tooLarge = true;
        chunks.length = 0;
        // Reject and keep draining the request instead of destroying the
        // socket: the transport must still be able to deliver the 400
        // envelope that explains the refusal to the caller.
        reject(new ManagerError('invalid', 'request body too large'));
        request.resume?.();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) return;
      if (chunks.length === 0) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ManagerError('invalid', 'invalid JSON body'));
      }
    });
    request.on('error', reject);
  });
}
