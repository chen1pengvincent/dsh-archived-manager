# Changelog

## 0.5.0 (2026-12-15)

DSH 0.3.x compatibility and robustness release. Requires DSH 0.3.x
(`engines.dsh: ^0.3.0-rc.1`, 0.3.0-rc.1 through <0.4.0) and is **not compatible
with older kernels (DSH < 0.3.0)**; users on DSH < 0.3.0 should keep
[v0.4.4](https://github.com/chen1pengvincent/dsh-archived-manager/releases/tag/v0.4.4).

### Added
- `engines.dsh: ^0.3.0-rc.1` so future session-format changes fail closed at
  activation instead of touching data; verified against DSH 0.3.0-rc.1 and 0.3.0-rc.2.
- Self-update is now an in-page confirmation + polling flow backed by
  process-global job routes that survive the plugin unload; the external control
  page, `window.open`, `pageSeen` gate and `lib/update-view.js` are gone.
- Crash-safe, idempotent migration of `$DSH_HOME/archived-manager` into `dshPath`
  categories (`data` trash, `state` journals, `cache` update tarballs, `backup`
  quarantine), with a journal, per-item resume, EXDEV verified-copy fallback and
  a `MOVED.txt` pointer. Downgrade after the first migrated start is unsupported;
  0.4.4 will show an empty Recently Deleted while the files remain on disk.
- Atomic writes with fsync and cross-process writer locks; schema-versioned state
  documents with corruption quarantine.
- Session roots come from public `sessionPersistence` snapshots (`location`) and
  `sessionProjections.getProjectionsFromCache`; configurable session/state/trash/
  cache/backup roots, including roots outside the harness home and roots spelled
  through symlinks (macOS `$TMPDIR`).
- Identity-checked projection-cache cleanup after permanent purge (fails soft,
  never deletes on mismatch or id reuse).
- Retained-worktree checkouts are surfaced in list/diagnose/preview as a
  non-blocking warning; the plugin never deletes worktrees.
- `scripts/dev/` local test runner, pack and read-only verify tooling; artifacts
  are written to `.local-builds/` and never installed by the scripts.
- New tests: state-directory migration (fresh/legacy/corrupt/crash/EXDEV/lock),
  durable state, symlinked-root spelling, projection-cache identity matrix,
  retained worktrees, in-page update job state machine, server/client reload
  resume, unknown-format and >256 MiB fail-closed behavior.
- Plugin icon (`icon.svg`, `./icon` export) and localized plugin-manager metadata.

### Fixed
- Deleting or trashing a Session now emits the Host-forwarded `api-session/removed` event so
  connected clients drop the row immediately; previously a deleted Session could linger under
  “未分组” with its old title and fail to open until the next full list pull.
- The client calls the DSH 0.3 standard `useTheme(selector)` prop; the no-argument call crashed the
  settings section render and left Settings → 会话管理 blank.
- Accept released `side` and `rewind` session origins.
- Unarchive archived sessions whose log is missing (native DSH semantics);
  destructive actions stay blocked.
- Record `apply_patch` `diffs[].path` files, deduped with write/edit/presented.
- Use `ctx.desktopFiles` for file reveal/open (removed `sessionController` APIs).
- Migration failure/read-only modes keep reading both legacy and category trash
  roots and report status through existing warnings and `/health`.
- `diagnose` no longer swallows an internal error into an opaque lock reason.
- Several migration hardening fixes: per-batch preflight isolation, verified
  EXDEV copies, EXDEV corrupt-file quarantine, crash-resume leftover cleanup.
- `sessionPersistence.stat` failures are unconfirmed/protected, never "missing".
- The updater follows the effective (legacy or category) layout after boot.
- Update confirm tokens are consumed only after pre-start checks pass; `start`
  rejects unknown body fields; an actively polled survivor route is not expired.
- Restore after a sessions-root change returns a clear `migration-required`
  message instead of a confusing `protected-content` error.
- Client locale registration is effect-owned (no module-global `localeReady`);
  the plugin stylesheet is removed by its disposer.

### Adversarial-review fixes (2026-12-15)
- **Self-update** now uses the verified GitHub Release tarball strategy for
  every install source (release / registry / git / link): cached download
  verification → `removeBundle` → `installBundle` → read-back verification,
  with restore-on-failure from the previous release tarball. The public
  `updateBundle` path was removed because it cannot downgrade and rejects
  git sources without a pinned spec.
- **Restore after trash** now uses the host's real `sessionPersistence` root
  (custom JSONL roots inside or outside `$DSH_HOME` are supported); a host root
  change after archiving is rejected at preview with `migration-required` and
  the trash entry is kept. Restore/repair/unarchive refresh the DSH Session list
  on the client, so recovered Sessions appear in the sidebar without a manual
  reload.
- `api-session/removed` is also emitted when a hide/purge is only partially
  complete and the logs are already moved/deleted, and when a repair finishes a
  deletion; subagent-origin Sessions are excluded (the DSH client treats that
  event for a subagent as “stopped”, not “removed”).
- **Migration safety**: root overrides pointing at the legacy layout are treated
  as already in place (no unlink/remove of the source); read-only migrations
  block every write and never quarantine legacy documents; resume replans
  changed documents/batches instead of wedging in `readonly`; EXDEV copies keep
  empty directories; `.incoming-*` leftovers are ignored by the trash reader.
- **Cross-process safety**: pending journal, trash manifests, archive-time ledger
  and update state guard read-modify-write under a `<document>.lock` writer lock;
  dead-lock takeover uses an exclusive claim + re-read + PID re-check, fresh
  malformed/empty locks wait for a grace period, and busy warnings name the lock
  path.
- **UI / accessibility**: retained-worktree warnings appear in the row badge,
  details, confirmation preview and diagnostics; the update confirmation/progress
  dialog joins the modal/focus-trap/Escape/focus-restore system and locks
  background actions; stale/failed empty states are retryable; selection notices
  clear; disabled retention controls are truly disabled; deterministic 4xx
  responses no longer read as “result unknown”; English dictionaries cover all
  host error codes and active locale controls dates/sorting; theme tokens and
  contrast were updated to the DSH 0.3.0-rc.2 palette.
- **Host hardening**: loopback Host aliases (`localhost` / `127.x` / `[::1]`)
  accepted; Origin must match the Host authority; malformed/oversized JSON
  bodies return 400; archive-time and pending documents are size-capped and
  corrupt copies are quarantined under `backup/archived-manager/`; archive ids
  are validated before reading projected metadata; unknown internal errors no
  longer echo raw messages/paths; cold-title budget is charged by actual bytes;
  `BATCH_RE` rejects `.`/`..`/leading dots.

### Documentation
- Install commands are written for DSH 0.3.0: Desktop uses the plugin manager, the CLI needs
  `dsh plugin --profile <name> add …`, and `add --link` is replaced by `link:$PWD`.
- README now describes actual behavior (no `.ACP.sqlite` or attachment deletion),
  the required DSH version, downgrade consequences and residual private
  couplings.
