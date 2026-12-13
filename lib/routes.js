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
import { createUpdater } from './update.js';

/** Read an optional service without throwing. */
function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

/**
 * Build the fiber-owned exact routes.
 * @param ctx - host Cordis context.
 * @param options - `webServer`, `pluginManager`, `lockFile`, `config`.
 * @returns array of `{ kind:'exact', path, handler }`.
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
    pluginManager: options.pluginManager ?? service(ctx, 'pluginManager'),
    webServer,
    runtimeVersion: manager.version,
    enterUpdate: manager.enterUpdate,
    onBundlesChanged: typeof ctx.on === 'function' ? (listener) => ctx.on('plugin-manager/changed', listener) : undefined,
    onUpdateState: typeof ctx.on === 'function' ? (listener) => ctx.on('plugin-manager/update-state', listener) : undefined,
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
