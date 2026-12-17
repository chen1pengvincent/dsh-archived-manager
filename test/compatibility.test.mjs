import test from 'node:test';
import assert from 'node:assert/strict';
import * as hostFacade from '../lib/host.js';
import * as sessionFilesFacade from '../lib/session-files.js';
import { createManager, PACKAGE_VERSION } from '../lib/manager.js';
import { createRoutes } from '../lib/routes.js';
import { ManagerError } from '../lib/contracts/errors.js';
import { resolveHome } from '../lib/platform/paths.js';
import * as inspection from '../lib/sessions/inspection.js';

test('the host compatibility facade preserves its exact export identities', () => {
  assert.deepEqual(Object.keys(hostFacade).sort(), ['ManagerError', 'PACKAGE_VERSION', 'createManager', 'createRoutes', 'resolveHome']);
  assert.equal(hostFacade.createManager, createManager);
  assert.equal(hostFacade.PACKAGE_VERSION, PACKAGE_VERSION);
  assert.equal(hostFacade.createRoutes, createRoutes);
  assert.equal(hostFacade.ManagerError, ManagerError);
  assert.equal(hostFacade.resolveHome, resolveHome);
});

test('the session-files compatibility facade preserves its exact export identities', () => {
  const names = [
    'protectedContent',
    'assertDirectory',
    'readRegularFile',
    'decodeLog',
    'inspectSession',
    'lightSessionStats',
    'verifyInspection',
    'deleteSession',
    'moveSession',
  ];
  assert.deepEqual(Object.keys(sessionFilesFacade).sort(), [...names].sort());
  for (const name of names) assert.equal(sessionFilesFacade[name], inspection[name], name);
});
