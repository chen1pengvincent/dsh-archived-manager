# Changelog

## 0.5.0 (2026-12-14)

DSH 0.3.0-rc.1 compatibility and robustness release. Requires DSH 0.3.0+; users
on DSH < 0.3.0 should keep 0.4.4.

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

### Documentation
- Install commands are written for DSH 0.3.0: Desktop uses the plugin manager, the CLI needs
  `dsh plugin --profile <name> add …`, and `add --link` is replaced by `link:$PWD`.
- README now describes actual behavior (no `.ACP.sqlite` or attachment deletion),
  the required DSH version, downgrade consequences and residual private
  couplings.
