# Changelog

## 1.0.0 (2026-12-25)

**新大版本，适用于 DSH 0.4.x（重点验证 0.4.0-alpha.1），并继续兼容 DSH 0.3.x**：
`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`（0.3.0-rc.1 至 0.5.0 之前）。
DSH 0.3.0-rc.1 以下内核继续使用 v0.4.5。

### 兼容与前端边界
- 汇总 0.6.0 的 DSH 0.4 工作区 v3 适配：环境目录、会话记账优先、回收站记录原工作区 ID
  并在还原时精确重连、迟到服务重探测、幽灵登记清理、缺失目录回退，以及
  registry 安装副本改由 DSH 插件页更新。
- **适配过程不改前端交互**：以 0.5.2 的既有前端界面/交互为准，`client/index.js` 只同步版本
  常量 `1.0.0`；0.6.0 临时加入的 npm 来源文案与错误提示前端映射已撤回。所有新行为都在 Host
  后端与更新通道层完成。
- 当前 profile 与后续 registry 安装可直接使用 DSH 插件页更新；0.6.0 的 npm 用户可直接
  从插件页更新到 1.0.0。0.5.2 及更早的 GitHub tarball 安装需先移除旧条目，再从 npm 安装
  `dsh-archived-manager@1.0.0` 一次；数据与设置保留。

### 发布
- npm `dsh-archived-manager@1.0.0` 与 GitHub Release `v1.0.0`；GitHub Release 写明适用
  内核与固定 tarball 地址。后续在 npm 发布新版本并批准 staged 发布后，用户可在 DSH 插件页
  直接点「更新」完成整个更新。

## 0.6.0 (2026-12-25)

DSH 0.4.0-alpha.1 compatibility and npm one-click update path. Supports
DSH 0.3.x and 0.4.x (`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`,
0.3.0-rc.1 through <0.5.0).

### Added
- DSH 0.4 workspace v3 support: a workspace owns its directories in its
  default environment, so listing and re-attachment now read
  `environments[defaultEnvironmentId].resources` and keep the legacy
  `Workspace.path` fallback for DSH 0.3.x.
- A session's own workspace accounting (`resolveBySession`) outranks its
  recorded directory for the listed workspace, and re-attachment also finds a
  workspace through secondary environment directories when `resolveByPath`
  only knows the main one.
- A trash entry captures the Session's owner Workspace id before the move
  detaches it. Restore re-attaches to that exact owner even when several
  Workspaces share one directory or the session works in a secondary folder;
  it never guesses a different Workspace from the path. Old trash entries
  without an owner id retain the path fallback, including when the directory no
  longer exists and `resolveByPath` rejects.
- Optional capabilities are re-probed when read: the DSH 0.4 workspace
  registry finishes opening after web-server plugins can be applied, so the
  frozen activation-time snapshot falsely reported it unavailable.
- `clearRegistry` also detaches a DSH 0.4 ghost account hidden by the
  `sessionIds` getter, and list lookup no longer labels an intentionally
  ungrouped 0.4 Session as belonging to a Workspace merely because its cwd
  matches a directory.
- npm registry distribution as `dsh-archived-manager`. Once installed from
  npm, DSH's Plugins page shows newer npm releases with its own Update action.
  The plugin's in-page updater now leaves registry copies to the host page so
  their registry source and future one-click updates survive; Release-tarball,
  Git and local `link:` installs keep the verified-tarball update/restore flow.
  A registry-sourced row now has a proper source label, and the refusal keeps
  its actionable message and 409 status over HTTP.

### Upgrading
- DSH 0.3.x and 0.4.x both accept this release. DSH < 0.3.0-rc.1 stays on
  the preserved v0.4.5 release.
- The current GitHub-tarball install of 0.5.2 is not an npm source, so the DSH
  Plugins page shows no update for it. Remove it in **Plugins**, then install
  `dsh-archived-manager@0.6.0` once from npm (or a pinned Release package).
  Session data is not removed by the uninstall/reinstall.
- v0.5.2 and earlier in-page updaters verify an exact `engines.dsh` string and
  reject this release's widened declaration by design; do not cross versions
  with them.
- No plugin state format change; DSH 0.4's workspace storage v3 is read through
  the public workspace registry and is never rewritten directly by this plugin.

## 0.5.2 (2026-12-18)

DSH 0.3.0-rc.4 regression and architecture-governance release. The
compatibility boundary is unchanged: `engines.dsh: ^0.3.0-rc.1` accepts
0.3.0-rc.1 through <0.4.0 (including RC3, RC4 and stable 0.3.x).

### Changed
- Optional host-service lookup (`service(ctx, name)`) now has one fail-soft
  implementation in `lib/platform/service.js`; eight duplicate copies were
  migrated without changing fallback or error semantics.
- Retired internal forwarding modules (`lib/update.js`, `lib/update-release.js`,
  `lib/archive-times.js`, `lib/occupancy.js`) after migrating all callers to the
  authoritative modules; removed the unused `lib/platform/redact.js`.
- Architecture coverage now checks resolved/acyclic static and literal dynamic
  imports and a formatting-tolerant single-service guard; `docs/architecture-governance.md`
  records the ownership map and decisions. README routing, version badge and
  pinned install URLs now point at v0.5.2.

### Fixed
- `scripts/dev/pack.mjs` and `test-matrix.mjs` now read the installed DSH
  version for compatibility records instead of defaulting to 0.3.0-rc.2 / rc.1.

### Verification
- 303/303 tests pass with the DSH 0.3.0-rc.4 bundled Node 24.22.3 and in the
  Electron-as-node/app.asar run; baseline 0.5.1 was 296/296.
- Real DSH 0.3.0-rc.4 host shadow E2E: host 41/41, hidden-model projection 33/33,
  client-boot 49/49; contract preflight passes.
- No user-visible behavior change.

## 0.5.1 (2026-12-15)

Client UX patch for DSH 0.3.x. The compatibility boundary is unchanged:
`engines.dsh: ^0.3.0-rc.1` accepts 0.3.0-rc.1 through <0.4.0. New-kernel users
should install v0.5.1; older kernels (DSH < 0.3.0) remain on the preserved
[v0.4.5](https://github.com/chen1pengvincent/dsh-archived-manager/releases/tag/v0.4.5)
release and its pinned tarball.

### Added
- A pre-action occupancy wizard for `running`, `occupied`,
  `restart-required` and `occupancy-unavailable`: re-run diagnostics, continue
  only after the lock is released, or explicitly record the item for later.
- Exact per-session pending reminders that clear after a successful repair and
  cannot be accidentally carried over by tab switches or stale responses.
- UTF-8-aware request chunking with a 60 KiB budget and at most 200 sessions per
  operation; the visible batch size is reported before submission.
- A dedicated new-kernel Release repository, separate from the legacy 0.4.x
  repository and its Latest pointer. Target packages must retain the exact
  `engines.dsh` declaration; verification happens before removing the existing
  installation.

### Fixed
- Busy/active-session diagnostics no longer incorrectly prescribe only a DSH
  restart; lock state and the available next action determine the guidance.
- Asynchronous diagnostics and destructive-action responses are guarded against
  out-of-order completion and selection changes.
- Restarting never auto-executes pending deletions; every continuation requires
  fresh validation and explicit confirmation.

### Documentation and verification
- README now provides separate pinned v0.5.1 and v0.4.5 installation tracks and
  warns old-kernel users not to use `latest`, `main` or unversioned Git sources.
- 296/296 tests pass; release packaging and verification run on the DSH 0.3.0-rc.2
  bundled Node 24 runtime, with an additional rejection check for DSH 0.2.2.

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
