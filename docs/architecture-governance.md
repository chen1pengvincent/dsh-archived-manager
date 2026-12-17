# Architecture governance

This file is the living progress log, architecture decision record and optimization pool for behavior-preserving governance. It does not replace the upgrade, compatibility or accessibility guides.

## Fixed constraints

- Preserve DSH 0.3.x / RC4 compatibility and every published package contract.
- Preserve browser interaction, display copy, data formats, HTTP routes and destructive-operation safeguards.
- Prefer deletion and complete caller migration over parallel implementations.
- Keep fail-soft optional-service behavior distinct from operation-specific validation and errors.
- Every completed batch must pass the full Node test suite before commit.

## Baseline and architecture map

Baseline: `f774a0d` (`0.5.1`). The pre-change suite reported 296 passing tests. The production graph contained 46 JavaScript modules and 10,106 lines, with no cycles or unresolved relative imports.

```text
lib/index.js (plugin lifecycle)
  └─ routes.js (HTTP composition and survivor update routes)
      ├─ manager.js (manager composition and operation serialization)
      │   ├─ contracts/* (errors, validation, capabilities)
      │   ├─ platform/* (paths, durable writes, concurrency)
      │   ├─ state/* (ledger, settings, journals, crash-safe migration)
      │   ├─ sessions/* + workspace/* (archive workflows and host adapters)
      │   └─ desktop/* (verified native file actions)
      └─ updater/* (release verification, cache and self-update)
client/* (standalone browser UI; outside host-state authority)
```

The manager owns composition and serializes mutations; leaf modules own their individual workflows. Several adapters still receive `ctx` directly despite the older composition-root comment claiming otherwise. Governance documents the actual graph rather than introducing a broad dependency-inversion rewrite in a compatibility batch.

## State ownership

| State or rule | Authoritative owner | Consumers |
| --- | --- | --- |
| Archive-time ledger and native archive observation | `lib/state/ledger.js` | Manager and host events |
| Retention settings, pending purges and update state | `lib/state/*` | Manager, operations and updater |
| Resolved roots and path-boundary rules | `lib/platform/paths.js` | Manager, catalog, inspection and desktop actions |
| Archived/live workspace membership | `lib/workspace/registry.js` | Manager and session workflows |
| Session locations, logs and trash entries | `lib/sessions/*` | Manager and HTTP routes |
| Optional host-service acquisition | `lib/platform/service.js` | Host-facing adapters and composition |
| Browser-local ephemeral UI state | `client/*` | Browser only; never persisted as host authority |

## Decisions

### ADR-001: optional host-service lookup has one fail-soft implementation

Eight modules repeated the same `service(ctx, name)` helper. The implementation now lives in `platform/service.js`; callers keep their existing fallback and error decisions. This removes parallel copies without changing host access, route behavior or service-availability semantics. The helper intentionally catches both an absent `ctx.get` and a provider/fiber exception, matching every replaced copy exactly.

### ADR-002: explicit compatibility facades are not ordinary dead code

`lib/host.js` and `lib/session-files.js` document downstream host-test, plugin or documentation consumers even though package `exports` does not expose their subpaths. They remain until their consumers are identified or a versioned compatibility decision is made. Internal forwarding modules with no such contract can be retired after all callers move to the authoritative modules.

## Progress

- **Batch 1 — optional host-service SSOT:** added the canonical helper, migrated all eight copies and added direct fail-soft behavior plus single-implementation checks. Full suite: 300 tests, all passed.
- **Batch 2 — retire internal forwarding modules:** moved all production and test callers to the authoritative modules, deleted four single-purpose facades and the unused `platform/redact.js`. Added exact export-identity coverage for the two explicit compatibility facades that remain. Full suite: 302 tests, all passed.
- **Batch 3 — enforceable module boundaries:** added production import-resolution and cycle checks, made the architecture scan path-portable and retained the single-service-implementation guard. Full suite: 303 tests, all passed.

## Optimization pool

| Priority | Candidate | Disposition |
| --- | --- | --- |
| Done | Retire `occupancy.js`, `archive-times.js`, `update-release.js` and `update.js` forwarding modules | All callers migrated; obsolete files deleted |
| Done | Remove unused `platform/redact.js` | No callers or documented consumers; deleted |
| Done | Keep production imports resolved and acyclic | `test/architecture.test.mjs` enforces the dependency graph |
| Done | Preserve the two explicit compatibility facades | `test/compatibility.test.mjs` enforces their exact exports and identities |
| Deferred | Move every host-service access into the manager composition root | Requires a broader adapter redesign; not justified by duplication alone |
| Rejected | Split modules solely by line count | No behavior or ownership benefit without a coherent extraction boundary |
