/**
 * Workspace/archive-registry adapter: archive set, unarchive mutations,
 * post-restore re-attachment and live-agent/resident lookups. All reads are
 * public `ctx.workspaceRegistry` / `ctx.agents` / `ctx.sessions` surfaces.
 */
import { ManagerError } from '../contracts/errors.js';
import { service } from '../platform/service.js';

const pathKey = (path) => path.replace(/[\\/]+$/, '');

/**
 * Every directory a Workspace owns. DSH 0.4 stores the directories in the
 * Workspace's default environment (`environments[defaultEnvironmentId]`);
 * DSH 0.3 stored one directory directly on the Workspace as `path`. Read both,
 * preferring the environment's resources, so one build runs on either kernel.
 */
export function workspaceDirectories(registry, entity) {
  const directories = [];
  const add = (value) => {
    if (typeof value === 'string' && value !== '' && !directories.includes(value)) directories.push(value);
  };
  const environments = registry?.environments;
  const environmentId = entity?.defaultEnvironmentId;
  let environment;
  if (environmentId !== undefined && environments && typeof environments.get === 'function') {
    try { environment = environments.get(environmentId); } catch { environment = undefined; }
  }
  if (Array.isArray(environment?.resources)) {
    for (const resource of environment.resources) {
      if (resource?.kind === 'dir') add(resource.path);
    }
  }
  if (directories.length === 0 && environmentId !== undefined && environments
      && typeof environments.mainDirectory === 'function') {
    try { add(environments.mainDirectory(environmentId)); } catch { /* environment was removed */ }
  }
  // DSH 0.3 compatibility: version 2 workspace records carry the directory here.
  add(entity?.path);
  return directories;
}

/** The workspace whose default environment contains `directory`, in registry order. */
function findWorkspaceByDirectory(registry, directory) {
  if (typeof directory !== 'string' || directory === '' || typeof registry?.list !== 'function') return undefined;
  const wanted = pathKey(directory);
  for (const entity of registry.list()) {
    if (workspaceDirectories(registry, entity).some((candidate) => pathKey(candidate) === wanted)) return entity;
  }
  return undefined;
}

/** A workspace by durable id, on registries that expose `get` or only `list`. */
function findWorkspaceById(registry, id) {
  if (typeof id !== 'string' || id === '') return undefined;
  if (typeof registry?.get === 'function') {
    try { return registry.get(id); } catch { return undefined; }
  }
  if (typeof registry?.list === 'function') return registry.list().find((entity) => entity?.id === id);
  return undefined;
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

  /**
   * The Workspace that durably accounts a Session, before any trash move has
   * detached it. DSH 0.4 exposes `resolveBySession`; DSH 0.3 has no equivalent.
   */
  function ownerOf(id) {
    const registry = service(ctx, 'workspaceRegistry');
    if (typeof registry?.resolveBySession !== 'function') return undefined;
    try { return registry.resolveBySession(id); } catch { return undefined; }
  }

  /** Native unarchive action; rejects when the registry service is unavailable. */
  async function unarchiveSession(id) {
    const registry = service(ctx, 'workspaceRegistry');
    if (typeof registry?.unarchiveSession !== 'function') throw new ManagerError('storage', '归档登记暂不可用');
    return registry.unarchiveSession(id);
  }

  async function reattach(id, workspacePath, workspaceId) {
    const registry = service(ctx, 'workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') return { attached: false, warning: '会话已恢复到原位置；工作区服务不可用，尚未重新关联原工作区。' };
    try {
      // DSH 0.4 keeps a session's accounting through archive, and a session may
      // work in a secondary directory or share a directory with another
      // workspace, so the session's own owner is authoritative when exposed.
      if (typeof registry.resolveBySession === 'function') {
        const owner = registry.resolveBySession(id);
        if (owner) return { attached: true };
      }
      const attach = async (entity) => {
        if (typeof entity?.attachSession !== 'function') return false;
        await entity.attachSession(id);
        if (Array.isArray(entity.sessionIds) && !entity.sessionIds.includes(id)) throw new Error('workspace membership was not restored');
        return true;
      };
      // Several DSH 0.4 Workspaces may share a directory, and a Session's
      // membership no longer follows its directory. The owner captured when
      // the trash entry was written is therefore the only safe target; never
      // guess a different Workspace by path when that owner has gone away.
      if (typeof workspaceId === 'string' && workspaceId !== '') {
        const preferred = findWorkspaceById(registry, workspaceId);
        if (preferred && await attach(preferred)) return { attached: true };
        return { attached: false, warning: '会话已恢复到原位置；原工作区已不存在，请在侧栏检查未分组会话。' };
      }
      if (typeof workspacePath !== 'string' || workspacePath === '') {
        return { attached: false, warning: '会话已恢复到原位置；没有原工作区记录，请在侧栏检查未分组会话。' };
      }
      let entity;
      if (typeof registry.resolveByPath === 'function') {
        // A deleted directory makes resolveByPath reject with ENOENT; the
        // registry still keeps its environment strings, so let the fallback
        // below match those legacy entries.
        try { entity = await registry.resolveByPath(workspacePath); } catch { entity = undefined; }
      }
      if (!entity) entity = findWorkspaceByDirectory(registry, workspacePath);
      if (await attach(entity)) return { attached: true };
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
    // DSH 0.4's `sessionIds` getter hides a ghost account whose Session log is
    // no longer indexed, while `resolveBySession` still sees the durable
    // membership. Include that owner so the admission gate can actually clear.
    const owner = typeof registry.resolveBySession === 'function' ? registry.resolveBySession(id) : undefined;
    // Keep the host admission gate in place until the workspace slots are gone.
    const entities = registry.list();
    if (owner && !entities.some((entity) => entity?.id === owner.id)) entities.push(owner);
    for (const entity of entities) {
      if (entity !== owner && !entity?.sessionIds?.includes(id)) continue;
      if (typeof entity.detachSession !== 'function') throw new ManagerError('registry-pending', '无法解除会话的工作区登记');
      await entity.detachSession(id);
    }
    const stillOwned = typeof registry.resolveBySession === 'function'
      ? Boolean(registry.resolveBySession(id))
      : registry.list().some((entity) => entity?.sessionIds?.includes(id));
    if (stillOwned) {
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

  return { archivedSet, archived, ownerOf, reattach, unarchiveSession, clearRegistry, agentOf, runningAgent, residentSession };
}
