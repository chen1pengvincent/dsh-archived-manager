/**
 * Stable error taxonomy shared by HTTP routes, the client and the tests.
 *
 * `ManagerError` and `UpdateError` keep their historical names and `code`
 * values because tests and the Web client already branch on them. `HostError`
 * is the common base so the HTTP layer can map one refusal vocabulary.
 */
import { CODES } from './codes.js';

/** Filesystem failures mapped onto the stable wire vocabulary, without raw paths. */
const FS_ERRORS = Object.freeze({
  EACCES: { code: 'permission-denied', message: '没有访问该文件或目录的权限。' },
  EPERM: { code: 'permission-denied', message: '没有访问该文件或目录的权限。' },
  EROFS: { code: 'permission-denied', message: '目标文件系统为只读，无法写入。' },
  ENOENT: { code: 'directory-missing', message: '所需的文件或目录已不存在，请刷新后重试。' },
  ENOTDIR: { code: 'directory-missing', message: '路径类型与预期不符，请刷新后重试。' },
  EISDIR: { code: 'directory-missing', message: '路径类型与预期不符，请刷新后重试。' },
  ENOSPC: { code: 'storage', message: '磁盘空间不足，操作未完成。' },
  EDQUOT: { code: 'storage', message: '磁盘空间不足，操作未完成。' },
  EBUSY: { code: 'occupied', message: '文件正被其他进程占用，请稍后重试。' },
  EEXIST: { code: 'files-exist', message: '目标位置已存在同名内容。' },
  EXDEV: { code: 'storage', message: '文件位于不同磁盘，无法直接移动。' },
  EMFILE: { code: 'storage', message: '系统打开的文件过多，请稍后重试。' },
  ENFILE: { code: 'storage', message: '系统打开的文件过多，请稍后重试。' },
});

/**
 * User-readable reason for one thrown value: a known host refusal keeps its
 * message; a filesystem error becomes its friendly mapped text; anything else
 * (including internal defects) has no reason to expose.
 * @param error - thrown value.
 * @returns the safe reason, or undefined when the error should stay opaque.
 */
export function errorReason(error) {
  const code = typeof error?.code === 'string' ? error.code : undefined;
  if (code !== undefined && Object.hasOwn(CODES, code)) return error instanceof Error ? error.message : String(error);
  if (code !== undefined && Object.hasOwn(FS_ERRORS, code)) return FS_ERRORS[code].message;
  return undefined;
}

/**
 * Map any thrown value onto the HTTP wire envelope. Known refusals keep their
 * code/message; filesystem errors map to friendly text (never the raw path);
 * everything else is an opaque `storage` failure.
 * @param error - thrown value.
 * @returns `{ code, message }`.
 */
export function describeError(error) {
  const code = typeof error?.code === 'string' ? error.code : undefined;
  if (code !== undefined && Object.hasOwn(CODES, code)) {
    return { code, message: error instanceof Error ? error.message : String(error) };
  }
  if (code !== undefined && Object.hasOwn(FS_ERRORS, code)) return { ...FS_ERRORS[code] };
  return { code: 'storage', message: '操作未能完成，请核对当前状态后重试。' };
}

/** Base refusal: a stable machine code plus a user-readable message. */
export class HostError extends Error {
  /**
   * @param code - stable wire code (`invalid`, `files-missing`, `storage`, …).
   * @param message - user-readable reason, never a raw internal stack.
   */
  constructor(code, message) {
    super(message);
    this.name = 'HostError';
    this.code = code;
  }
}

/** A refusal raised by the archive manager's own state machine. */
export class ManagerError extends HostError {
  constructor(code, message) {
    super(code, message);
    this.name = 'ManagerError';
  }
}

/** A refusal raised by the package updater (network, release, deployment). */
export class UpdateError extends HostError {
  constructor(code, message) {
    super(code, message);
    this.name = 'UpdateError';
  }
}
