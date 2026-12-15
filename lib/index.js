/**
 * dsh-archived-manager — plugin entry.
 *
 * Scope routes and their observers to the injected Cordis web server. The
 * updater owns survivor routes registered outside the fiber effect so a
 * self-update survives the plugin reload.
 */
import { registerRoutes } from './http/server-route.js';
import { createRoutes } from './routes.js';
import { Config } from './config.js';

/** Cordis plugin name (also the client bundle id). */
export const name = 'archived-manager';

/** Dependency-free Standard Schema config (operator root overrides only). */
export { Config };

/**
 * Register the plugin routes.
 * @param ctx - host Cordis context.
 * @param config - validated plugin config.
 */
export function apply(ctx, config) {
  ctx.inject(['webServer'], (host) => {
    const routes = createRoutes(host, { webServer: host.webServer, config });
    host.effect(() => registerRoutes(host, routes), 'archived-manager: http routes');
  });
}
