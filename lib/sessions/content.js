/**
 * Recorded-file extraction from public session events.
 *
 * A "recorded file" is a path named by a successful file-changing tool result
 * or by `deliverables/presented`; it is metadata only, never proof the file
 * still exists. `write`/`edit` results carry `meta.path`; `apply_patch` (and
 * patch-mode writes) carry `{diffs:[{path,oldText,newText}],stopped}` with only
 * completed/failed operations whose target is known, so a stopped patch never
 * invents a path.
 */
import { basename, dirname, isAbsolute } from 'node:path';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const RECORDING_TOOLS = new Set(['write', 'edit', 'apply_patch']);

/** Build the accumulator used while decoding one newest-generation log. */
export function createFileRecords() {
  const calls = new Map(), found = new Map();
  const add = (path, source) => {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return;
    const previous = found.get(path);
    if (previous) { if (!previous.sources.includes(source)) previous.sources.push(source); }
    else found.set(path, { path, name: basename(path), directory: dirname(path), sources: [source] });
  };
  function record(event) {
    const data = event.data;
    if (!object(data)) return;
    if (event.type === 'tool/call' && RECORDING_TOOLS.has(data.name) && typeof data.callId === 'string') {
      calls.set(String(data.turn) + ':' + data.callId, data.name);
    }
    if (event.type === 'tool/result' && event.surfaceOp === 'append' && object(data.message)) {
      const key = String(data.turn) + ':' + data.message.source?.callId;
      const tool = calls.get(key);
      calls.delete(key);
      if (tool && data.message.isError !== true) {
        add(data.meta?.path, tool);
        if (Array.isArray(data.meta?.diffs)) for (const diff of data.meta.diffs) add(diff?.path, tool);
      }
    }
    if (event.type === 'deliverables/presented' && Array.isArray(data.files)) {
      for (const file of data.files) add(file?.path, 'presented');
    }
  }
  return { found, record };
}
