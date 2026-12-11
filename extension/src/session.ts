// The VS Code side of a terminal tab: the shared session (core/session.ts)
// shown in a webview panel, with VS Code providing settings, the clipboard,
// messages and progress.

import * as os from 'node:os';
import * as vscode from 'vscode';
import type { Disposable, MessageItem, Platform, TerminalView } from './core/platform';
import type { PersistScope, SaveResult } from './core/ctl';
import { verifyLocalMac } from './ctlKey';
import { defaultDaemonDir } from './daemon';
import { SessionHost as CoreHost, TerminalSession as CoreSession, CreateOptions } from './core/session';
import { openLink } from './links';
import { readTextFile } from './readText';
import type { HostToWebview } from './shared/messages';
import { platformName, webviewConfig } from './terminalConfig';

export type { CreateOptions } from './core/session';

export interface SessionHost extends CoreHost {
  readonly extensionUri: vscode.Uri;
  renderHtml(webview: vscode.Webview): string;
}

/** VS Code as the session's platform. */
export function vscodePlatform(log: vscode.LogOutputChannel): Platform {
  return {
    os: platformName(),
    setting: <T>(key: string, fallback: T) => vscode.workspace.getConfiguration('codeGty').get<T>(key, fallback),
    terminalSetting: <T>(key: string, fallback: T) => vscode.workspace.getConfiguration('terminal.integrated').get<T>(key, fallback),
    webviewConfig,
    get workspaceName() {
      return vscode.workspace.name;
    },
    log,
    clipboard: {
      readText: async () => vscode.env.clipboard.readText(),
      writeText: async (text) => vscode.env.clipboard.writeText(text),
    },
    windowFocused: () => vscode.window.state.focused,
    colorScheme: () => {
      const k = vscode.window.activeColorTheme.kind;
      return k === vscode.ColorThemeKind.Light || k === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
    },
    showMessage: <T extends MessageItem>(level: 'info' | 'warning', text: string, options: { modal?: boolean }, ...items: T[]) =>
      Promise.resolve(level === 'warning' ? vscode.window.showWarningMessage(text, options, ...items) : vscode.window.showInformationMessage(text, options, ...items)),
    progress: (title) => {
      let done!: () => void;
      let report: ((m: string) => void) | undefined;
      const finished = new Promise<void>((r) => (done = r));
      void vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, (p) => {
        report = (m) => p.report({ message: m });
        return finished;
      });
      return { report: (m) => report?.(m), done };
    },
    openLink,
    hostname: () => os.hostname(),
    readText: readTextFile,
    saveFile,
    setTabColor: (view, color) => (view as PanelView).setTabColor(color),
    // code-server runs VS Code in a browser: the extension host is on the server, as in Remote.
    ui: vscode.env.uiKind === vscode.UIKind.Web ? 'code-server' : 'vscode',
    inspectSetting: (key) => {
      const i = vscode.workspace.getConfiguration().inspect(key);
      if (i?.workspaceFolderValue !== undefined || i?.workspaceValue !== undefined) return 'workspace';
      return i?.globalValue !== undefined ? 'user' : undefined;
    },
    updateSetting,
    // The secret is in the daemon's directory on this machine: the extension host's, beside the shells (Remote, code-server too).
    verifyLocalMac: async (message, mac) => verifyLocalMac(defaultDaemonDir(), message, mac),
  };
}

/**
 * A file a program offered (§5.5), after the user chose Save…: VS Code's save
 * dialog, on the machine the extension host runs on (the remote one in Remote
 * and code-server), starting in the first workspace folder or the home directory.
 */
async function saveFile(name: string, bytes: Uint8Array): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const dir = folder ?? vscode.Uri.file(os.homedir());
  const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(dir, name), title: 'Save file from terminal' });
  if (!target) return undefined;
  await vscode.workspace.fs.writeFile(target, bytes);
  return target.scheme === 'file' ? target.fsPath : target.toString();
}

/**
 * `gty … --persist` in VS Code (§4.3): `update()` in the scope the value
 * comes from now (workspace if set there, else user), or the one asked for.
 * `onDidChangeConfiguration` then updates every tab in every window.
 */
async function updateSetting(key: string, change: (current: unknown) => unknown, scope: PersistScope): Promise<SaveResult> {
  if (scope === 'file') return { ok: false, error: 'noPersist', message: 'VS Code saves to user or workspace settings, not to a file' };
  const config = vscode.workspace.getConfiguration();
  const i = config.inspect(key);
  const target = scope === 'auto' ? (i?.workspaceValue !== undefined || i?.workspaceFolderValue !== undefined ? 'workspace' : 'user') : scope;
  if (target === 'workspace' && !vscode.workspace.workspaceFolders?.length && !vscode.workspace.workspaceFile) {
    return { ok: false, error: 'noPersist', message: 'no workspace is open, so there are no workspace settings' };
  }
  try {
    await config.update(key, change(target === 'user' ? i?.globalValue : i?.workspaceValue), target === 'user' ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace);
  } catch (e) {
    return { ok: false, error: 'badSettingsFile', message: `VS Code could not write ${key}: ${(e as Error).message}` };
  }
  return { ok: true, scope: target };
}

/** A webview panel as the session's view. */
class PanelView implements TerminalView {
  /** The usual icon, which a colour dot replaces. */
  private defaultIcon: vscode.WebviewPanel['iconPath'];
  constructor(readonly panel: vscode.WebviewPanel) {
    this.defaultIcon = panel.iconPath;
  }
  /** `SetColors=tab=`: a dot of this colour (`#rrggbb`) as the tab's icon, or the usual icon (undefined). */
  setTabColor(color: string | undefined): void {
    if (color === undefined) {
      this.panel.iconPath = this.defaultIcon;
      return;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="${color}"/></svg>`;
    this.panel.iconPath = vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
  }
  get active(): boolean {
    return this.panel.active;
  }
  get visible(): boolean {
    return this.panel.visible;
  }
  get title(): string {
    return this.panel.title;
  }
  set title(t: string) {
    this.panel.title = t;
  }
  post(msg: HostToWebview): void {
    void this.panel.webview.postMessage(msg);
  }
  reveal(): void {
    this.panel.reveal(undefined, false);
  }
  dispose(): void {
    this.panel.dispose();
  }
  onMessage(fn: (raw: unknown) => void): Disposable {
    return this.panel.webview.onDidReceiveMessage(fn);
  }
  onViewState(fn: (s: { active: boolean; visible: boolean }) => void): Disposable {
    return this.panel.onDidChangeViewState((e) => fn({ active: e.webviewPanel.active, visible: e.webviewPanel.visible }));
  }
  onDispose(fn: () => void): Disposable {
    return this.panel.onDidDispose(fn);
  }
}

function panelView(host: SessionHost, panel: vscode.WebviewPanel): PanelView {
  panel.iconPath = {
    light: vscode.Uri.joinPath(host.extensionUri, 'media', 'icon-light.svg'),
    dark: vscode.Uri.joinPath(host.extensionUri, 'media', 'icon-dark.svg'),
  };
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(host.extensionUri, 'media')],
  };
  panel.webview.html = host.renderHtml(panel.webview);
  return new PanelView(panel);
}

export class TerminalSession extends CoreSession {
  constructor(
    private readonly vsHost: SessionHost,
    panel: vscode.WebviewPanel,
    number: number,
    options: CreateOptions,
    restored: boolean,
  ) {
    super(vsHost, panelView(vsHost, panel), number, options, restored);
  }

  get panel(): vscode.WebviewPanel {
    return (this.view as PanelView).panel;
  }

  /** Shows the session in another panel (a closed tab brought back). */
  bindPanel(panel: vscode.WebviewPanel): void {
    this.bindView(panelView(this.vsHost, panel));
  }
}
