# Changelog

## 1.0.3 (2026-12-30)

**兼容性修订（不改变界面、数据目录与迁移状态）：**

- **DSH 0.4.0-rc.2 适配核对**：继续支持 DSH 0.3.0-rc.1 至 0.5.0 之前的内核（`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`）。在 0.4.0-rc.2 上确认插件可加载并核对宿主契约：工作区 v3 的 `environments` 目录解析、`resolveBySession` 会话归属，以及更新流程的存活路由。29 项 0.4 升级项中涉及本插件的 `workspace-environment` 已有适配，`workspace-session-stop-session-ids` 不适用本插件。
- **路由鉴权显式声明**：23 条 exact 路由与更新流程的 3 条存活路由均声明 `auth: 'required'`（该字段自 DSH 0.2.3-alpha.1 引入，默认即 required；本插件 engines 下界 0.3.0-rc.1 起完整支持），测试断言所有路由带此字段。Origin/Host 守卫与写操作的 `x-archived-manager` 校验不变。
- **测试**：新增全部路由与存活路由的鉴权断言；客户端版本详情用例改为从 `package.json` 读取版本，避免后续版本升级再改测试。全量 322 项测试通过。
- **发布**：版本 1.0.3；主仓 GitHub Release `Latest` 仍为 v0.4.5，新内核发布同步到 dsh03 独立 Release 仓库；npm 上的 1.0.3 由维护者单独发布（若 npm 尚未列出该版本，请使用固定 tarball）。

## 1.0.2 (2026-12-25)

**代码、界面与交互内容与 1.0.1 完全相同**，仅将版本号从 1.0.1 调整为 1.0.2：
1.0.1 曾被提交到 npm staged publishing 暂存区，因 npm 暂存审批要求交互式 2FA（账号未开启 2FA），
该未发布暂存草稿在审批或清除前锁定了同版本号 `1.0.1` 的直接发布（registry `E409`）。
为避免阻塞发布，跳过从未在 npm 上线的 1.0.1，直接发布 `1.0.2` 至 npm `latest`。

- 变更明细（npm 来源标签 `npm 安装`、双语 `errUpdateRegistryHost` 提示、`registry-host` 错误码与
  `capabilityIssue` 保护）请见下方 1.0.1 条目；界面布局、样式、按钮和操作流程保持不变。
- GitHub Release 使用 `v1.0.2`（主仓 `Latest` 仍为 `v0.4.5`，`dsh03` 增量发布 `v1.0.2` 供非 npm 安装页内更新使用）。

## 1.0.1 (2026-12-25)

**仅修正 npm 安装来源的显示文案与对应更新提示，界面布局、样式、按钮和操作流程保持不变。**

### 修复（经维护者确认的文案级修正）
- 修复 1.0.0 从 npm 安装时版本详情把来源显示为「来源未确认」的问题：`sourceKind === 'registry'` 复用既有
  `registrySource` 文案（`npm 安装` / `npm install`）。
- registry 来源且不可在页内更新时，在同一个 `div.am-help` 节点上显示双语 `errUpdateRegistryHost`
  （`此版本从 npm 安装，请在 DSH 的「插件 → 会话管理」详情页更新` / `Installed from npm; use the update action on the DSH plugin page`），
  替代 1.0.0 中文提示经 `hostDetail` 处理后在英文界面显示「请查看系统日志」的误导文案；非 registry 来源仍走原 `hostDetail` 逻辑。
- 后端 `prepare` 对 `registry` 副本恢复抛出专用 `registry-host` 错误码（HTTP 409），`codes.js` 与前端错误码映射同步恢复，
  竞态直接调用更新接口时也能得到明确的双语引导而非通用状态错误；`canUpdate: false` 与 `status.capabilityReason` 保持不变。

### 不变边界
- `engines.dsh` 仍为 `^0.3.0-rc.1 || ^0.4.0-alpha.1`；DSH 0.4 工作区归属解析、实时能力探测、会话还原重连等 0.4 适配全部保留。
- 其余前端代码、DOM 结构、class 名、样式和语言包文件均不变；非 npm 来源的更新流程不变。

### 发布
- npm `dsh-archived-manager@1.0.1`；主仓 Release `v1.0.1`（GitHub `Latest` 仍保留 `v0.4.5`）与
  独立 Release 仓库 `dsh03` 增量 Release `v1.0.1`（既有 tag 与 Release 全部保留，供非 npm 安装页内更新与回滚校验使用）。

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
