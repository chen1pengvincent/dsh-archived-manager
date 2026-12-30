/**
 * HTTP wiring: one manager, one updater, the transport guards and the exact
 * route table. The updater owns survivor routes registered directly on the
 * host web server (outside this fiber's effect) so a self-update survives the
 * plugin unload; everything here is fiber-owned and disposed with it.
 */
import { createGuard } from './http/guard.js';
import { sendError } from './http/respond.js';
import { createRouteTable } from './contracts/routes.js';
import { createManager } from './manager.js';
import { createUpdater } from './updater/job.js';
import { service } from './platform/service.js';

/**
 * Build the fiber-owned exact routes.
 * @param ctx - host Cordis context.
 * @param options - `webServer`, `pluginManager`, `lockFile`, `config`.
 * @returns array of `{ kind:'exact', path, auth, handler }`.
 */
export function createRoutes(ctx, options = {}) {
  let updater;
  const manager = createManager(ctx, {
    isUpdating: () => updater?.isUpdating() ?? false,
    lockFile: options.lockFile,
    config: options.config,
  });
  const webServer = options.webServer ?? service(ctx, 'webServer');
  updater = createUpdater({
    home: manager.home,
    // Resolved lazily: the effective (legacy/category) layout is only known
    // after the manager's crash-safe migration settles.
    getLayout: () => manager.layout,
    ready: manager.ready,
    isReadOnly: () => manager.stateMode === 'readonly',
    pluginManager: options.pluginManager ?? service(ctx, 'pluginManager'),
    webServer,
    runtimeVersion: manager.version,
    enterUpdate: manager.enterUpdate,
    onBundlesChanged: typeof ctx.on === 'function' ? (listener) => ctx.on('plugin-manager/changed', listener) : undefined,
  });
  // Survivor routes are registered on the web server, outside this fiber's
  // effect, so polling keeps working while the package is replaced.
  try { updater.ensureRoutes(); }
  catch (error) { updater.closeSurvivors?.(); throw error; }
  if (ctx.effect) {
    try { ctx.effect(() => () => updater.detach(), 'archived-manager: update runtime version'); }
    catch { /* non-Cordis test context */ }
  }
  let origin;
  try { origin = webServer?.getOrigin?.(); } catch { /* older hosts expose no origin */ }
  const guard = createGuard({ origin });
  const routes = createRouteTable({ manager, updater, version: manager.version });
  return routes.map((route) => ({
    kind: 'exact',
    path: route.path,
    // Declare the host's default explicitly: these handlers expose local state
    // and destructive actions, and the host's `required` default is part of the
    // contract we rely on. Older 0.3.x hosts already support this field.
    auth: 'required',
    handler: async (request, response) => {
      if (!guard(request, response, route.method)) return;
      try {
        await route.handler(request, response);
      } catch (error) {
        sendError(response, error);
      }
    },
  }));
}
