// @ts-check
// Shared Vitest project membership used by both vitest.config.mts and tools/lint/test-hygiene.mjs.

/**
 * Heavy tests that start a full AgentHost, real git/child processes, QuickJS engines, or
 * multi-socket encrypted network servers. Listed explicitly (never coarse directory globs) so
 * fast unit tests never pay cold fork startup or duplicate Vite transform overhead.
 */
export const INTEGRATION_TESTS = [
  'src/backend/agent-host/integration/**/*.test.ts',
  'src/backend/agent-host/sessions.test.ts',
  'src/backend/agent-host/git/nested-repo-rebind.test.ts',
  'src/backend/agent-host/git/push-tags.test.ts',
  'src/backend/agent-host/git/stash.test.ts',
  'src/backend/agent-host/session-router/router.test.ts',
  'src/backend/agent-host/acp/antigravity.test.ts',
  'src/backend/agent-host/claude/connection.test.ts',
  'src/backend/agent-host/opencode/connection.test.ts',
  'src/backend/agent-host/pi/connection.test.ts',
  'src/backend/agent-host/worktrees/copy.test.ts',
  'src/backend/agent-host/mini-apps/runner.test.ts',
  'src/backend/agent-host/git/no-push.test.ts',
  'src/backend/agent-host/mini-apps/page-calls.test.ts',
  'src/backend/agent-host/mini-apps/programs.test.ts',
  'src/backend/agent-host/worktrees/git.test.ts',
  'src/backend/agent-host/worktrees/task-folder.test.ts',
  'src/backend/agent-host/plugin-runtime/client.test.ts',
  'src/backend/agent-host/plugin-runtime/files.test.ts',
  'src/backend/agent-host/plugin-runtime/hooks.test.ts',
  'src/backend/agent-host/plugin-runtime/network.test.ts',
  'src/backend/agent-host/plugin-runtime/remote-api.test.ts',
  'src/backend/agent-host/ssh/ssh.test.ts',
  'src/server/daemon/plugin-host.test.ts',
  'src/server/daemon/service.test.ts',
  // Runs a real Vite build of vite.viewers.config.mts and evaluates the emitted ESM viewer bundles
  // in fresh Node subprocesses to catch circular chunk back-refs and missing-host-bridge crashes.
  'src/backend/main/artifacts/viewers.test.ts',
  // Exercises electron-updater's GenericDifferentialDownloader, which closes its file descriptor
  // on error while an attached WriteStream may still flush a buffered chunk; isolate its OS FD
  // table in a forked worker so recycled FDs cannot corrupt concurrent unit-thread filesystem tests.
  'src/backend/main/update-http.test.ts',
  'src/backend/plugin-host/plugins.test.ts',
  'src/backend/remote-host/client-forwards.test.ts',
  'src/backend/remote-host/data-lane.test.ts',
  'src/backend/remote-host/direct.test.ts',
  'src/backend/remote-host/p2p.test.ts',
  'src/backend/remote-host/plugin-remote.test.ts',
  'src/common/node/relay-net.test.ts',
  'src/backend/remote-host/server.test.ts',
  'src/backend/remote-host/ssh-install.test.ts',
  'src/backend/remote-host/user-forwards.test.ts',
  'src/backend/remote-host/web.test.ts',
  'src/backend/terminal-host/shell.test.ts',
]

/**
 * Unit tests that mutate module mocks (`vi.mock` / `vi.resetModules`), globals (`vi.stubGlobal`),
 * or `process.env`. Run them in isolated worker threads so the fast `unit` pool stays non-isolated
 * (`isolate: false`) without cross-file state leaks.
 */
export const ISOLATED_UNIT_TESTS = [
  'src/frontend/renderer/src/web/hosted/other-hosts.test.ts',
  'src/backend/main/apps/frames.test.ts',
  'src/backend/agent-host/bots/bot-chats.test.ts',
  'src/backend/agent-host/bots/bots.test.ts',
  'src/backend/agent-host/bots/webhooks.test.ts',
  'src/backend/agent-host/claude/claude-root-sandbox.test.ts',
  'src/backend/agent-host/mcp-router/router.test.ts',
  'src/backend/agent-host/pi/extension.test.ts',
  'src/backend/agent-host/system/process-tree.test.ts',
  'src/backend/agent-host/search/index-without-fts.test.ts',
  'src/backend/agent-host/agent-config/settings-file.test.ts',
  'src/backend/agent-host/sqlite.test.ts',
  'src/backend/device-host/host.test.ts',
  'src/backend/device-host/ios-physical-setup.test.ts',
  'src/backend/main/account/refresh.test.ts',
  'src/backend/main/app-icon.test.ts',
  'src/backend/main/browser/draft-transfer.test.ts',
  'src/backend/main/browser/extension.test.ts',
  'src/backend/main/browser/external.test.ts',
  'src/backend/main/browser/overlay.test.ts',
  'src/backend/main/browser/upload.test.ts',
  'src/backend/main/browser/views.test.ts',
  'src/backend/main/computer-overlay.test.ts',
  'src/backend/main/computer-use.test.ts',
  'src/backend/main/editors.test.ts',
  'src/backend/main/host-sessions.test.ts',
  'src/backend/main/ipc.test.ts',
  'src/backend/main/open-file.test.ts',
  'src/backend/main/remote-host.test.ts',
  'src/backend/main/remote-update-flow.test.ts',
  'src/backend/main/update-provider.test.ts',
  'src/backend/remote-host/client-relay-preference.test.ts',
  'src/backend/remote-host/relay-regions-rules.test.ts',
  'src/backend/remote-host/start.test.ts',
  'src/frontend/renderer/src/app/host-sessions.test.ts',
  'src/frontend/renderer/src/features/remote-desktop/remote-desktop-client.test.ts',
  'src/frontend/renderer/src/stores/artifacts-isolation.test.ts',
  'src/frontend/renderer/src/stores/media-grants.test.ts',
  'src/frontend/renderer/src/stores/store-sync.test.ts',
  'src/frontend/renderer/src/stores/web-previews.test.ts',
  'src/frontend/renderer/src/web/api.test.ts',
  'src/frontend/renderer/src/web/hosted/hosts.test.ts',
  'src/frontend/renderer/src/web/relay/start.test.ts',
  'src/frontend/renderer/src/web/sandbox-html.test.ts',
  'src/frontend/renderer/src/web/sandbox-shim.test.ts',
  'src/common/shared/artifact-runtime/runtime.test.ts',
  'src/common/shared/log/requests.test.ts',
  'src/common/shared/remote/noise.test.ts',
  'src/common/shared/url-parse-polyfill.test.ts',
  'src/backend/main/browser/tools.test.ts',
  'src/backend/main/notification-sound.test.ts',
  'src/backend/main/notifications.test.ts',
]
