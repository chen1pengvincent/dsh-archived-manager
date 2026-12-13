/**
 * Compatibility facade for the verified session container module.
 *
 * The byte-level safety core now lives in `lib/sessions/inspection.js`; this
 * path stays importable because it is the documented entry for the released
 * format checks and existing host plugins/tests reference it.
 */
export {
  protectedContent,
  assertDirectory,
  readRegularFile,
  decodeLog,
  inspectSession,
  lightSessionStats,
  verifyInspection,
  deleteSession,
  moveSession,
} from './sessions/inspection.js';
