/**
 * The single route table: method, path, body limit and handler. Paths and
 * response envelopes are unchanged from 0.4.4; HTTP admission/error mapping is
 * applied by `lib/routes.js` so the table stays transport-only.
 */
import { sendJson } from '../http/respond.js';
import { readBody } from '../http/read-body.js';
import { ManagerError } from './errors.js';

/**
 * Read one JSON request body that must be an object (never `null`, a scalar,
 * or an array), so field access in every handler is total and a malformed body
 * is a stable `invalid` refusal instead of a storage error.
 */
async function objectBody(request, maximum) {
  const payload = await readBody(request, maximum);
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new ManagerError('invalid', 'invalid request body');
  return payload;
}

/**
 * @param options.manager - archive manager API.
 * @param options.updater - updater API.
 * @param options.version - installed plugin version.
 */
export function createRouteTable({ manager, updater, version }) {
  const routes = [
    {
      path: '/archived-manager/preview',
      method: 'POST',
      handler: async (request, response) => {
        sendJson(response, 200, { ok: true, ...await manager.preview(await objectBody(request, 4 * 1024 * 1024)) });
      },
    },
    {
      path: '/archived-manager/repair',
      method: 'POST',
      handler: async (request, response) => {
        const { items } = await objectBody(request);
        const results = await manager.repair(items);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/files',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        sendJson(response, 200, { ok: true, ...await manager.files(payload) });
      },
    },
    {
      path: '/archived-manager/open-folder',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        sendJson(response, 200, { ok: true, ...await manager.openFolder(payload) });
      },
    },
    {
      path: '/archived-manager/list',
      method: 'GET',
      handler: async (request, response) => {
        const report = await manager.list();
        const migrationWarnings = await manager.migrationWarnings();
        sendJson(response, 200, {
          ok: true,
          items: report.items,
          removed: report.removed,
          removedWarnings: [...(report.removedWarnings ?? []), ...migrationWarnings],
          attachments: report.attachments,
          version: manager.version,
        });
      },
    },
    {
      path: '/archived-manager/removed',
      method: 'GET',
      handler: async (request, response) => {
        const removed = await manager.listRemoved();
        const migrationWarnings = await manager.migrationWarnings();
        sendJson(response, 200, { ok: true, removed, removedWarnings: [...(removed.warnings || []), ...migrationWarnings] });
      },
    },
    {
      path: '/archived-manager/hide',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const results = await manager.hide(payload.ids, payload.previewToken);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/purge',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const results = await manager.purge(payload.ids, payload.confirm, payload.previewToken);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/unarchive',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const results = await manager.unarchive(payload.ids);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/restore',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const results = await manager.restore(payload.items, payload.previewToken);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/discard',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const results = await manager.discard(payload.items, payload.confirm, payload.previewToken);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/forget',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const results = await manager.forget(payload.ids);
        sendJson(response, 200, { ok: results.every((result) => result.ok), results });
      },
    },
    {
      path: '/archived-manager/empty-trash',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request, 4 * 1024 * 1024);
        const result = await manager.emptyTrash(payload.confirm, payload.items, payload.previewToken);
        sendJson(response, 200, { ...result, ok: result.failed === 0 });
      },
    },
    {
      path: '/archived-manager/settings',
      method: 'GET',
      handler: async (request, response) => {
        sendJson(response, 200, { ok: true, settings: await manager.readSettings() });
      },
    },
    {
      path: '/archived-manager/settings/save',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request, 4 * 1024 * 1024);
        const saved = await manager.saveSettings(payload);
        sendJson(response, 200, { ok: true, settings: saved.settings, swept: saved.swept });
      },
    },
    {
      path: '/archived-manager/pending',
      method: 'GET',
      handler: async (request, response) => {
        sendJson(response, 200, { ok: true, ...(await manager.pendingView()) });
      },
    },
    {
      path: '/archived-manager/pending/add',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const items = await manager.addPending(payload.items, payload.reason);
        sendJson(response, 200, { ok: true, items });
      },
    },
    {
      path: '/archived-manager/pending/forget',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        const items = await manager.forgetPending(payload.items);
        sendJson(response, 200, { ok: true, items });
      },
    },
    {
      path: '/archived-manager/pending/clear',
      method: 'POST',
      handler: async (request, response) => {
        const items = await manager.clearPending();
        sendJson(response, 200, { ok: true, items });
      },
    },
    {
      path: '/archived-manager/diagnose',
      method: 'POST',
      handler: async (request, response) => {
        const payload = await objectBody(request);
        sendJson(response, 200, { ok: true, ...await manager.diagnose(payload.items ?? payload.ids) });
      },
    },
    {
      path: '/archived-manager/update/check',
      method: 'POST',
      handler: async (request, response) => sendJson(response, 200, { ok: true, ...await updater.check() }),
    },
    {
      path: '/archived-manager/update/prepare',
      method: 'POST',
      handler: async (request, response) => sendJson(response, 200, { ok: true, ...await updater.prepare(await objectBody(request)) }),
    },
    {
      path: '/archived-manager/health',
      method: 'GET',
      handler: async (request, response) => {
        const capabilities = manager.capabilities ?? {};
        const health = manager.healthSnapshot ? manager.healthSnapshot() : { booted: false, status: 'starting', stateMode: 'starting', warnings: [], leftovers: [] };
        sendJson(response, 200, {
          ok: true,
          version: manager.version,
          home: manager.home,
          capabilities: {
            sessionPersistence: capabilities.sessionPersistence?.available === true,
            projections: capabilities.projections?.available === true,
            storageDomain: capabilities.storageDomain?.available === true,
            workspaceRegistry: capabilities.workspaceRegistry?.available === true,
            desktopFiles: capabilities.desktopFiles?.available === true,
            pluginManager: capabilities.pluginManager?.available === true,
            worktrees: capabilities.worktrees?.available === true,
            dshPath: capabilities.homePaths?.dshPath === true,
          },
          // Best-effort migration/recovery evidence: `/health` never awaits the
          // boot or the migration lock. Before boot settles it reports
          // `status:'starting'`; the heavier reports live on /list and /removed.
          migration: health,
          stateMode: health.stateMode,
        });
      },
    },
  ];

  return routes;
}
