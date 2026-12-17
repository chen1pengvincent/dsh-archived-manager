# Architecture governance

This file is the living progress log, architecture decision record and optimization pool for behavior-preserving governance. It does not replace the upgrade, compatibility or accessibility guides.

## Fixed constraints

- Preserve DSH 0.3.x / RC4 compatibility and every published package contract.
- Preserve browser interaction, display copy, data formats, HTTP routes and destructive-operation safeguards.
- Prefer deletion and complete caller migration over parallel implementations.
- Keep fail-soft optional-service behavior distinct from operation-specific validation and errors.
- Every completed batch's final tree must pass the full Node test suite; the per-batch counts below are authoring checkpoints and the merged PR history may compress test additions into fewer commits.

## Baseline and architecture map

Baseline: `f774a0d` (`0.5.1`). The pre-change suite reported 296 passing tests. The production source had 45 host JavaScript modules under `lib/` (6,660 `wc -l` lines) plus the standalone `client/index.js` (3,400 lines), with no cycles or unresolved relative imports.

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

### ADR-002: retained facades are a conservative compatibility surface

`lib/host.js` and `lib/session-files.js` described themselves as compatibility facades and were named as such when the host split introduced them. Package `exports` never exposed either subpath, but they remain as a conservative compatibility surface for repository tests and any absolute-path consumers. The retired internal forwarding modules (`update.js`, `update-release.js`, `archive-times.js`, `occupancy.js`) had no callers left inside the repository after migration; `platform/redact.js` had no callers at all. Reintroduce a facade only for a demonstrated consumer or a versioned compatibility decision.

## Progress

- **Batch 1 — optional host-service SSOT:** added the canonical helper, migrated all eight copies and added direct fail-soft behavior plus single-implementation checks. Authoring checkpoint: 300 tests, all passed.
- **Batch 2 — retire internal forwarding modules:** moved all production and test callers to the authoritative modules, deleted four single-purpose facades and the unused `platform/redact.js`. Added exact export-identity coverage for the two retained facades. Authoring checkpoint: 302 tests, all passed.
- **Batch 3 — enforceable module boundaries:** added production import-resolution and cycle checks (static and literal dynamic imports), made the architecture scan path-portable and widened the single-service-implementation guard to tolerate formatting. The merged history reaches the same final state in one test commit (`74f5280`, 303 tests); every commit after it is 303/303. Two earlier rebased commits (`669c10e`, `2f14415`) split the helper move before `platform/service.js` existed and are not test checkpoints; the final HEAD passes 303/303.

## Optimization pool

| Priority | Candidate | Disposition |
| --- | --- | --- |
| Done | Retire `occupancy.js`, `archive-times.js`, `update-release.js` and `update.js` forwarding modules | All callers migrated; obsolete files deleted |
| Done | Remove unused `platform/redact.js` | No callers or documented consumers; deleted |
| Done | Keep production imports resolved and acyclic | `test/architecture.test.mjs` enforces resolved/acyclic static and literal dynamic imports |
| Done | Preserve the two explicit compatibility facades | `test/compatibility.test.mjs` enforces their exact exports and identities |
| Deferred | Move every host-service access into the manager composition root | Requires a broader adapter redesign; not justified by duplication alone |
| Rejected | Split modules solely by line count | No behavior or ownership benefit without a coherent extraction boundary |
