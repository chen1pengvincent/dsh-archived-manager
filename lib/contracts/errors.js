/**
 * Stable error taxonomy shared by HTTP routes, the client and the tests.
 *
 * `ManagerError` and `UpdateError` keep their historical names and `code`
 * values because tests and the Web client already branch on them. `HostError`
 * is the common base so the HTTP layer can map one refusal vocabulary.
 */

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
