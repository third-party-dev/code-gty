// Which kept sessions lost their tab. vscode-free, for the unit tests.
//
// VS Code saves a webview tab for the next window only while the extension's
// serializer is registered, or if the tab was itself restored. When a remote
// connection is lost for good ("Cannot reconnect. Please reload the window."),
// the serializer goes with the extension host, so the reload drops every tab
// opened in that window. Their shells still run in the sidecar daemon.

/** How a session's tab came to be: opened in its window, or restored by VS Code (which it always saves again). */
export type TabOrigin = 'opened' | 'restored';

/** Session id -> origin of its tab, as the last window of this workspace left it. */
export type TabRecord = Record<string, TabOrigin>;

/**
 * The sessions to reopen. `waiting` counts the terminal tabs VS Code has
 * restored but not handed over yet (background tabs, until shown): they claim
 * their sessions later. VS Code saves the opened tabs all together or not at
 * all, so they are lost only if too few tabs wait to account for them.
 */
export function lostSessions<T extends { id: number; exited: boolean; attached: boolean; created: number }>(
  record: TabRecord,
  sessions: T[],
  handled: ReadonlySet<number>,
  waiting: number,
): T[] {
  const free = sessions.filter((s) => !s.exited && !s.attached && !handled.has(s.id));
  const opened = free.filter((s) => record[s.id] === 'opened');
  const restored = free.filter((s) => record[s.id] === 'restored');
  if (waiting >= opened.length + restored.length) return [];
  return opened.sort((a, b) => a.created - b.created);
}
