/**
 * Identity-checked cleanup of the DSH projection-cache record after a
 * permanent purge.
 *
 * There is no first-class delete API in DSH 0.3.0: the record lives in the
 * `session_projcache` storage domain (per-record layout, version 7) and the
 * only handle is the documented diagnostic `ctx.storageDomain.get(name)`.
 * This adapter therefore:
 *   1. proves the record still belongs to the purged session lifecycle through
 *      the public `getProjectionsFromCache(header, …)` read (rows are bound to
 *      `formatVersion`/`createdAt`/`cwd`/`isSeeded`);
 *   2. re-checks `stat()` so a recreated id is never mistaken for the same
 *      lifecycle;
 *   3. refuses when the session is live/resident, and never unlinks files;
 *   4. fails soft: any doubt leaves the record in place and reports
 *      `skipped` + a user-readable warning. A cleanup failure never turns a
 *      successful log purge into a failed operation.
 */
const IDENTITY_FIELDS = Object.freeze(['version', 'createdAt', 'cwd', 'isSeeded']);

function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

/** Whether two headers name the same session lifecycle. */
export function sameLifecycle(a, b) {
  if (!a || !b) return false;
  for (const field of IDENTITY_FIELDS) {
    if (a[field] !== b[field]) return false;
  }
  return true;
}

/**
 * @param options.ctx - host context.
 * @param options.registry - registry adapter (live/resident guards).
 */
export function createProjectionCache({ ctx, registry }) {
  const skipped = (warning) => ({ status: 'skipped', warning });

  /**
   * Remove the projection-cache record of one permanently deleted session.
   * @param id - session id.
   * @param header - the immutable header read before the logs were deleted.
   * @returns `{ status: 'cleaned' | 'absent' | 'skipped', warning? }`.
   */
  async function cleanup(id, header) {
    if (!header || typeof header !== 'object') return skipped('未能读取会话头，投影缓存未清理');
    // The identity proof is bound to header.id: never delete a record for a
    // different id than the header proved.
    if (typeof header.id !== 'string' || header.id !== id) return skipped('会话头与目标不一致，投影缓存未清理');
    if (registry.agentOf(id) || await registry.residentSession?.(id)) return skipped('会话仍在 DSH 中加载，投影缓存未清理');
    const projections = service(ctx, 'sessionProjections');
    const storage = service(ctx, 'storageDomain');
    if (typeof projections?.getProjectionsFromCache !== 'function' || typeof storage?.get !== 'function') {
      return skipped('当前 DSH 未提供投影缓存清理接口');
    }
    // The read itself is the identity proof: rows are bound to the header
    // lifecycle and an unrelated/recreated session yields no rows.
    let block;
    try {
      block = projections.getProjectionsFromCache(header, ['title']);
      if (block === undefined) block = projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true });
    } catch {
      return skipped('投影缓存身份核对失败，已保留记录');
    }
    if (block === undefined) return { status: 'absent' };
    // Re-check the persisted lifecycle before deleting; a new session under the
    // same id is a different lifecycle and must keep its cache record.
    const persistence = service(ctx, 'sessionPersistence');
    if (typeof persistence?.stat === 'function') {
      let snapshot;
      try { snapshot = await persistence.stat(id); }
      catch { return skipped('无法复核会话身份，投影缓存未清理'); }
      if (snapshot && !sameLifecycle(snapshot.header, header)) return skipped('会话身份已变化，投影缓存未清理');
    }
    let table;
    try {
      table = storage.get('session_projcache')?.table('sessions');
    } catch {
      table = undefined;
    }
    if (!table || typeof table.delete !== 'function') return skipped('投影缓存域不可用');
    try {
      // Delete the proven lifecycle's id (header.id === id after the guard).
      const existed = await table.delete(header.id);
      return existed === false ? { status: 'absent' } : { status: 'cleaned' };
    } catch (error) {
      return skipped('投影缓存清理失败：' + (error?.message || String(error)));
    }
  }
  return { cleanup };
}
