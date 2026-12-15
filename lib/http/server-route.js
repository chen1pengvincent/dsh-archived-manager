/** Register the exact route table on the injected host web server. */

/**
 * Register every route inside the caller's effect scope; a failed registration
 * releases the routes already mounted. Route paths are unique per server.
 * @param scope - Cordis fiber/context exposing `webServer`.
 * @param routes - route descriptors returned by the route table.
 * @returns disposer for all routes.
 */
export function registerRoutes(scope, routes) {
  const disposers = [];
  const disposeRoutes = () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose(); }
      catch { /* already disposed */ }
    }
  };
  try {
    for (const route of routes) disposers.push(scope.webServer.register(route));
  } catch (error) {
    disposeRoutes();
    throw error;
  }
  return disposeRoutes;
}
