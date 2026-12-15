/**
 * One frozen capability snapshot per manager. The composition root resolves
 * every optional service here and injects plain adapters into lower modules —
 * no lower module reads `ctx`.
 */
function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

const functions = (target, names) => Object.fromEntries(names.map((name) => [name, typeof target?.[name] === 'function']));

/**
 * @param ctx - host context.
 * @param config - normalized plugin config (root overrides).
 * @returns frozen capability record with availability flags and method probes.
 */
export function probeCapabilities(ctx, config = {}) {
  const sessionPersistence = service(ctx, 'sessionPersistence');
  const sessionProjections = service(ctx, 'sessionProjections');
  const storageDomain = service(ctx, 'storageDomain');
  const workspaceRegistry = service(ctx, 'workspaceRegistry');
  const desktopFiles = service(ctx, 'desktopFiles');
  const pluginManager = service(ctx, 'pluginManager');
  const worktrees = service(ctx, 'worktrees');
  const dshPath = service(ctx, 'dshPath');
  const dshHomePath = service(ctx, 'dshHomePath');
  const webServer = service(ctx, 'webServer');
  let origin;
  try { origin = typeof webServer?.getOrigin === 'function' ? webServer.getOrigin() : undefined; }
  catch { origin = undefined; }
  return Object.freeze({
    config,
    sessionPersistence: {
      available: Boolean(sessionPersistence),
      ...functions(sessionPersistence, ['stat', 'list', 'open']),
    },
    projections: {
      available: Boolean(sessionProjections),
      ...functions(sessionProjections, ['getProjectionsFromCache', 'summaryKeys']),
    },
    storageDomain: { available: Boolean(storageDomain), ...functions(storageDomain, ['get']) },
    workspaceRegistry: {
      available: Boolean(workspaceRegistry),
      ...functions(workspaceRegistry, ['list', 'unarchiveSession', 'resolveByPath']),
      events: typeof ctx.on === 'function' || typeof ctx.waterfall === 'function',
    },
    desktopFiles: {
      available: Boolean(desktopFiles),
      ...functions(desktopFiles, ['canOpen', 'hostDesktop', 'open', 'applications']),
    },
    pluginManager: {
      available: Boolean(pluginManager),
      ...functions(pluginManager, ['listBundles', 'installBundle', 'removeBundle', 'setBundleEnabled', 'updateBundle', 'listVersions']),
    },
    worktrees: { available: Boolean(worktrees), ...functions(worktrees, ['cleanupOf']) },
    homePaths: { dshPath: typeof dshPath === 'function', dshHomePath: typeof dshHomePath === 'function' },
    webServer: { available: Boolean(webServer), register: typeof webServer?.register === 'function', origin },
    fs: { available: typeof service(ctx, 'fs') === 'object' },
    events: {
      archive: typeof ctx.on === 'function',
      archiveWaterfall: typeof ctx.waterfall === 'function',
    },
  });
}
