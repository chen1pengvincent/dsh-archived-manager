/**
 * Compatibility facade for the archive manager manager/routes pair.
 *
 * The implementation is split into the small modules under `contracts/`,
 * `platform/`, `state/`, `sessions/`, `workspace/`, `desktop/`, `updater/` and
 * `http/`; this path stays importable because existing host tests, plugins and
 * documentation reference it.
 */
export { createManager, PACKAGE_VERSION } from './manager.js';
export { createRoutes } from './routes.js';
export { ManagerError } from './contracts/errors.js';
export { resolveHome } from './platform/paths.js';
