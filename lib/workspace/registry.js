/**
 * Workspace/archive-registry adapter: archive set, unarchive mutations,
 * post-restore re-attachment and live-agent/resident lookups. All reads are
 * public `ctx.workspaceRegistry` / `ctx.agents` / `ctx.sessions` surfaces.
 */
import { ManagerError } from '../contracts/errors.js';

function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

/** @param options.ctx - host context. */
export function createRegistry({ ctx }) {
  function archivedSet() {
    const registry = service(ctx, 'workspaceRegistry');
    try {
      const ids = registry?.archivedSessionIds;
      return Array.isArray(ids) ? new Set(ids) : undefined;
    } catch {
      return undefined; // The service exists but has not finished opening its domain.
    }
  }

  function archived() {
    return archivedSet() ?? new Set();
  }

  /** Native unarchive action; rejects when the registry service is unavailable. */
  async function unarchiveSession(id) {
    const registry = service(ctx, 'workspaceRegistry');
    if (typeof registry?.unarchiveSession !== 'function') throw new ManagerError('storage', '归档登记暂不可用');
    return registry.unarchiveSession(id);
  }

  async function reattach(id, workspacePath) {
    const registry = service(ctx, 'workspaceRegistry');
    if (typeof workspacePath !== 'string') return { attached: false, warning: '会话已恢复到原位置；没有原工作区记录，请在侧栏检查未分组会话。' };
    if (!registry || typeof registry.list !== 'function') return { attached: false, warning: '会话已恢复到原位置；工作区服务不可用，尚未重新关联原工作区。' };
    try {
      const entity = typeof registry.resolveByPath === 'function'
        ? await registry.resolveByPath(workspacePath)
        : registry.list().find((item) => item?.path === workspacePath);
      if (typeof entity?.attachSession === 'function') {
        await entity.attachSession(id);
        if (Array.isArray(entity.sessionIds) && !entity.sessionIds.includes(id)) throw new Error('workspace membership was not restored');
        return { attached: true };
      }
    } catch {
      return { attached: false, warning: '会话已恢复到原位置；重新关联原工作区失败，请在侧栏检查未分组会话。' };
    }
    return { attached: false, warning: '会话已恢复到原位置；原工作区已不存在，请在侧栏检查未分组会话。' };
  }

  async function clearRegistry(id) {
    const registry = service(ctx, 'workspaceRegistry');
    if (typeof registry?.list !== 'function' || typeof registry.unarchiveSession !== 'function') {
      throw new ManagerError('registry-pending', '会话登记服务暂不可用');
    }
    // Keep the host admission gate in place until the workspace slots are gone.
    for (const entity of registry.list()) {
      if (!entity?.sessionIds?.includes(id)) continue;
      if (typeof entity.detachSession !== 'function') throw new ManagerError('registry-pending', '无法解除会话的工作区登记');
      await entity.detachSession(id);
    }
    if (registry.list().some((entity) => entity?.sessionIds?.includes(id))) {
      throw new ManagerError('registry-pending', '工作区登记尚未清除');
    }
    if (archivedSet()?.has(id)) await registry.unarchiveSession(id);
    const remaining = archivedSet();
    if (remaining === undefined || remaining.has(id)) throw new ManagerError('registry-pending', '归档登记尚未清除');
  }

  function agentOf(id) {
    const agents = service(ctx, 'agents');
    if (!agents || typeof agents.get !== 'function') return undefined;
    const candidates = id.startsWith('session-') ? [id, id.slice('session-'.length)] : [id, 'session-' + id];
    for (const candidate of candidates) {
      const agent = agents.get(candidate);
      if (agent) return agent;
    }
    return undefined;
  }

  async function runningAgent(id) {
    const agent = agentOf(id);
    return agent && agent.status === 'running' ? agent : undefined;
  }

  async function residentSession(id) {
    const sessions = service(ctx, 'sessions');
    return Boolean(sessions && typeof sessions.get === 'function' && sessions.get(id));
  }

  return { archivedSet, archived, reattach, unarchiveSession, clearRegistry, agentOf, runningAgent, residentSession };
}