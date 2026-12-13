/**
 * Compatibility facade for the in-page updater. Job state, survivor routes and
 * the verified-tarball deployment live in `lib/updater/job.js`; release
 * discovery and the tarball cache live beside it.
 */
export { createUpdater } from './updater/job.js';
