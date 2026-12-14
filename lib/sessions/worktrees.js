/**
 * Retained-worktree observation. Archiving a session lets native DSH clean up
 * a checkout it created unless `retainOnArchive` is on; this plugin never
 * deletes worktrees, but it must surface a retained checkout before the user
 * purges the last record that points at it.
 *
 * The public read is `getProjectionsFromCache(header, ['worktree',
 * 'workingDirectory'])` — the same zero-I/O projection the native archive
 * cleanup uses — plus the optional public `ctx.worktrees.cleanupOf(id, null)`
 * diagnostic.
 */
function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

/**
 * @param options.ctx - host context.
 * @param options.support - leaf helpers (`latestLog`).
 */
export function createWorktreeObserver({ ctx, support }) {
  /**
   * @param inspection - verified session inspection.
   * @returns `{ retained: true, paths, cleanup? }` or `undefined`.
   */
  async function observe(inspection) {
    const header = support.latestLog(inspection)?.header;
    return header ? observeHeader(header) : undefined;
  }

  /**
   * Observe retained checkouts from a known header without touching the log.
   * @param header - stored Session header.
   */
  async function observeHeader(header) {
    if (!header || typeof header !== 'object') return undefined;
    const projections = service(ctx, 'sessionProjections');
    if (typeof projections?.getProjectionsFromCache !== 'function') return undefined;
    let block;
    try {
      block = projections.getProjectionsFromCache(header, ['worktree', 'workingDirectory']);
      if (block === undefined) block = projections.getProjectionsFromCache(header, ['worktree', 'workingDirectory'], { acceptLowerFormatVersion: true });
    } catch { return undefined; }
    const creations = block?.values?.worktree;
    if (!Array.isArray(creations) || creations.length === 0) return undefined;
    // A forked session inherits its parent's creation record with `owned:false`;
    // native DSH cleanup only manages checkouts it created for this session, so
    // an inherited record is not a retained checkout to warn about.
    const owned = creations.filter((creation) => creation?.owned !== false);
    if (owned.length === 0) return undefined;
    const paths = owned
      .map((creation) => creation?.worktree?.path ?? creation?.path)
      .filter((path) => typeof path === 'string' && path.length > 0);
    if (paths.length === 0) return undefined;
    let cleanup;
    try { cleanup = await service(ctx, 'worktrees')?.cleanupOf?.(header.id, null); }
    catch { cleanup = undefined; }
    return { retained: true, paths, ...(cleanup && typeof cleanup === 'object' ? { cleanup: cleanup.state ?? cleanup.status ?? null } : {}) };
  }
  return { observe, observeHeader };
}
