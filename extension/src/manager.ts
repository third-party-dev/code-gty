// Owns the sidecar process, the list of terminal tabs and the commands.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { UnknownSequence } from '../vt/terminal';
import { EnvPatch } from './env';
import type { Platform } from './core/platform';
import { CreateOptions, SessionHost, TerminalSession, vscodePlatform } from './session';
import { defaultDaemonDir } from './daemon';
import { ensureLocalKey } from './ctlKey';
import type { SidecarClient as Sidecar } from './core/sidecarClient';
import { SessionInfo, SidecarClient } from './sidecar';
import { cliDirFor, locateSidecar, writeCliShims } from './sidecarBinary';
import { affectsWebview, LaunchPlan, planLaunch } from './terminalConfig';
import { renderTerminalHtml } from './html';
import { lostSessions, TabOrigin, TabRecord } from './lostTabs';
import { PersistedState } from './shared/messages';

export const VIEW_TYPE = 'codeGty.terminal';
/** workspaceState: the sessions this workspace's tabs show (lostTabs.ts). */
const TABS_KEY = 'codeGty.tabs';

export class TerminalManager implements SessionHost, vscode.WebviewPanelSerializer<PersistedState> {
  private client: Sidecar | undefined;
  private starting: Promise<Sidecar> | undefined;
  private readonly sessions = new Set<TerminalSession>();
  private active: TerminalSession | undefined;
  private readonly contributed = new Map<string, EnvPatch>();
  private readonly openEmitter = new vscode.EventEmitter<TerminalSession>();
  private readonly closeEmitter = new vscode.EventEmitter<TerminalSession>();
  readonly onDidOpen = this.openEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private readonly sequenceEmitter = new vscode.EventEmitter<{ session: TerminalSession; sequence: UnknownSequence }>();
  /** OSC and APC sequences libghostty-vt does not implement, for other extensions. */
  readonly onDidReceiveSequence = this.sequenceEmitter.event;
  private readonly userVarEmitter = new vscode.EventEmitter<{ session: TerminalSession; name: string; value: string }>();
  /** OSC 1337 SetUserVar, for other extensions. */
  readonly onDidChangeUserVar = this.userVarEmitter.event;
  private readonly profileEmitter = new vscode.EventEmitter<{ session: TerminalSession; profile: string | undefined }>();
  readonly onDidChangeSettingsProfile = this.profileEmitter.event;
  readonly extensionUri: vscode.Uri;
  readonly extensionVersion: string;
  private module: WebAssembly.Module | undefined;
  private readonly statusItem: vscode.StatusBarItem;
  private closing = false;
  /** The `gty` shim's directory, once written for the sidecar in use (§8.4). */
  private cliDir: string | undefined;
  private cliFor: string | undefined;
  readonly platform: Platform;

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly log: vscode.LogOutputChannel,
  ) {
    this.extensionUri = context.extensionUri;
    this.tabs = { ...context.workspaceState.get<TabRecord>(TABS_KEY) };
    this.platform = vscodePlatform(log);
    this.extensionVersion = String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '0.0.0');
    this.statusItem = vscode.window.createStatusBarItem('codeGty.programStatus', vscode.StatusBarAlignment.Left, 50);
    this.statusItem.name = 'Ghostty Program Status';
    this.statusItem.command = 'codeGty.focus';
    context.subscriptions.push(
      this.openEmitter,
      this.closeEmitter,
      this.sequenceEmitter,
      this.userVarEmitter,
      this.profileEmitter,
      this.statusItem,
      vscode.window.onDidChangeActiveColorTheme((t) => {
        const dark = t.kind === vscode.ColorThemeKind.Dark || t.kind === vscode.ColorThemeKind.HighContrast;
        for (const s of this.sessions) s.colorSchemeChanged(dark);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (affectsWebview(e)) for (const s of this.sessions) void s.settingsReloaded().catch((err: Error) => this.log.error(`settings changed: ${err.message}`));
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => this.scheduleOrphanScan()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.scheduleOrphanScan()),
      { dispose: () => clearTimeout(this.orphanTimer) },
      { dispose: () => this.dispose() },
    );
    // A tab already on screen when this host starts may belong to a host that crashed.
    this.scheduleOrphanScan();
    const lost = setTimeout(() => void this.reopenLost(), 2000);
    context.subscriptions.push({ dispose: () => clearTimeout(lost) });
  }

  // ---- tabs VS Code did not save (lostTabs.ts) -------------------------------

  private readonly tabs: TabRecord;
  /** Sessions a tab of this host has claimed or is about to. */
  private readonly handled = new Set<number>();
  /** Tabs VS Code restored: it saves these again whatever happens. */
  private readonly restoredTabs = new WeakSet<object>();

  private recordTab(id: number, origin: TabOrigin | undefined): void {
    if (this.tabs[id] === origin) return;
    if (origin) this.tabs[id] = origin;
    else delete this.tabs[id];
    void this.context.workspaceState.update(TABS_KEY, { ...this.tabs }).then(undefined, (e: Error) => this.log.warn(`Could not record the open tabs: ${e.message}`));
  }

  onSessionKept(s: TerminalSession): void {
    this.handled.add(s.id);
    this.recordTab(s.id, this.restoredTabs.has(s) ? 'restored' : 'opened');
  }

  /** Once, at startup: reopens the terminals whose tabs went with a lost remote connection. */
  private async reopenLost(): Promise<void> {
    if (this.closing || !this.persistentSessions || !vscode.workspace.isTrusted || !Object.keys(this.tabs).length) return;
    try {
      const list = await this.listSessions();
      // An empty list may also be a daemon that did not answer: nothing to conclude.
      if (this.closing || !list.length) return;
      for (const id of Object.keys(this.tabs).map(Number)) {
        if (!this.handled.has(id) && !list.some((i) => i.id === id && !i.exited)) this.recordTab(id, undefined);
      }
      const shown = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith(VIEW_TYPE)).length;
      for (const info of lostSessions(this.tabs, list, this.handled, shown - this.sessions.size)) {
        this.log.warn(`Session ${info.id} lost its tab in the last reload; reopening it`);
        this.attach(info, vscode.ViewColumn.Active, true);
      }
    } catch (e) {
      this.log.error(`Reopening lost terminal tabs failed: ${(e as Error).message}`);
    }
  }

  // ---- tabs orphaned by an extension host restart ----------------------------
  //
  // When the extension host crashes, VS Code starts a new one but keeps the
  // terminal tabs that were already open. It hands the new host only the tabs it
  // has not drawn yet (deserializeWebviewPanel); the others stay on screen,
  // connected to the dead host, and silently stop working. This host cannot get
  // hold of those panels, so it replaces each one when it is shown: a new tab in
  // the same group reclaims the session the daemon kept, and the dead one closes.

  private orphanTimer: ReturnType<typeof setTimeout> | undefined;
  private adopting = false;

  /** Waits for VS Code to revive the tabs it can (deserializeWebviewPanel) before looking. */
  private scheduleOrphanScan(delayMs = 2000): void {
    if (this.closing) return;
    clearTimeout(this.orphanTimer);
    this.orphanTimer = setTimeout(() => void this.adoptOrphans(), delayMs);
  }

  /** The group's visible tab, when it is a terminal tab that no panel of this host owns. */
  private orphanIn(group: vscode.TabGroup): vscode.Tab | undefined {
    const tab = group.activeTab;
    if (!(tab?.input instanceof vscode.TabInputWebview) || !tab.input.viewType.endsWith(VIEW_TYPE)) return undefined;
    const owned = this.all.some((s) => {
      try {
        return s.panel.visible && s.panel.viewColumn === group.viewColumn;
      } catch {
        return false; // disposed
      }
    });
    return owned ? undefined : tab;
  }

  private async adoptOrphans(): Promise<void> {
    if (this.closing || this.adopting || !vscode.workspace.isTrusted) return;
    this.adopting = true;
    try {
      for (const group of vscode.window.tabGroups.all) {
        const tab = this.orphanIn(group);
        if (tab) await this.adopt(tab, group);
      }
    } catch (e) {
      this.log.error(`Reopening orphaned terminal tabs failed: ${(e as Error).message}`);
    } finally {
      this.adopting = false;
    }
  }

  private async adopt(tab: vscode.Tab, group: vscode.TabGroup): Promise<void> {
    let info: SessionInfo | undefined;
    if (this.persistentSessions) {
      try {
        info = this.sessionForTab(tab.label, await this.listSessions());
      } catch (e) {
        this.log.warn(`Could not list kept sessions: ${(e as Error).message}`);
      }
    }
    // Revived meanwhile, or closed or switched away from by the user.
    const dead = this.orphanIn(group);
    if (dead?.label !== tab.label) return;
    this.log.warn(`Tab "${tab.label}" lost its extension host; reopening it${info ? ` with session ${info.id}` : ' with a new shell'}`);
    // The new tab first: closing the group's only tab would close the group.
    const preserveFocus = !group.isActive;
    if (info) this.attach(info, group.viewColumn, preserveFocus);
    else this.create({}, group.viewColumn, preserveFocus);
    await vscode.window.tabGroups.close(dead, true);
  }

  /**
   * The kept session a dead tab showed: one no window owns, preferring one
   * with the tab's title, then one from this workspace, then the newest.
   */
  private sessionForTab(label: string, list: SessionInfo[]): SessionInfo | undefined {
    const taken = new Set(this.all.map((s) => s.id));
    const here = vscode.workspace.name;
    const score = (i: SessionInfo) => Number((i.meta?.name ?? i.meta?.title) === label) * 2 + Number(i.meta?.workspace === here);
    return list
      .filter((i) => !i.exited && !i.attached && !taken.has(i.id))
      .sort((a, b) => score(b) - score(a) || b.created - a.created)[0];
  }

  // ---- SessionHost -------------------------------------------------------

  sidecar(): Promise<Sidecar> {
    if (this.client && !this.client.isDead) return Promise.resolve(this.client);
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const override = vscode.workspace.getConfiguration('codeGty').get<string | null>('sidecarPath');
      const bin = locateSidecar(this.context.extensionPath, override);
      if (!bin.verified) this.log.warn(`Using unverified sidecar at ${bin.path}`);
      this.prepareCli(bin.path);
      this.prepareLocalKey();
      const options = {
        log: (line: string) => this.log.info(line),
        onDied: (reason: string) => {
          if (this.closing) return;
          this.log.error(`Sidecar died: ${reason}`);
          if (this.client === client) this.client = undefined;
        },
      };
      const client: Sidecar = this.persistentSessions
        ? SidecarClient.forDaemon({ ...options, binary: bin.path, dir: defaultDaemonDir(), vt: this.vtPath })
        : new SidecarClient(bin.path, options);
      const hello = await client.start();
      this.log.info(`Sidecar ${client.persistent ? 'daemon connected' : 'started'}: pid ${hello.pid}, build ${hello.build}, ${hello.os}`);
      this.client = client;
      return client;
    })();
    const clear = () => (this.starting = undefined);
    this.starting.then(clear, clear);
    return this.starting;
  }

  /**
   * The local secret for signed saves (§9.1), in the daemon's directory: made
   * here if neither the daemon nor the native app has made it yet (always the
   * case with persistentSessions off). Without it, saves need the token.
   */
  private prepareLocalKey(): void {
    try {
      ensureLocalKey(defaultDaemonDir());
    } catch (e) {
      this.log.warn(`No local secret for gty --persist (${(e as Error).message}); saves need GTY_CTL_TOKEN`);
    }
  }

  get shuttingDown(): boolean {
    return this.closing;
  }

  /** Sessions outlive the window (in the sidecar daemon), like terminal.integrated.enablePersistentSessions. */
  get persistentSessions(): boolean {
    const own = vscode.workspace.getConfiguration('codeGty').inspect<boolean>('persistentSessions');
    const set = own?.workspaceFolderValue ?? own?.workspaceValue ?? own?.globalValue;
    if (set !== undefined) return set;
    return vscode.workspace.getConfiguration('terminal.integrated').get<boolean>('enablePersistentSessions', true);
  }

  private get vtPath(): string {
    return path.join(this.context.extensionPath, 'media', 'ghostty-vt.wasm');
  }

  /** The libghostty-vt module, compiled once and instantiated per session. */
  vtModule(): WebAssembly.Module {
    if (!this.module) this.module = new WebAssembly.Module(fs.readFileSync(this.vtPath));
    return this.module;
  }

  onSequence(s: TerminalSession, sequence: UnknownSequence): void {
    this.sequenceEmitter.fire({ session: s, sequence });
  }

  onProfileChanged(session: TerminalSession, profile: string | undefined): void {
    this.profileEmitter.fire({ session, profile });
  }

  onUserVar(session: TerminalSession, name: string, value: string): void {
    this.userVarEmitter.fire({ session, name, value });
  }

  /** Shows what the active terminal's program reports (OSC 7501) in the status bar. */
  onStatusChanged(s: TerminalSession): void {
    const active = this.activeSession;
    if (s !== active && active && this.sessions.has(s)) return;
    const records = active ? [...active.status.values()].sort((a, b) => b.updated - a.updated) : [];
    const r = records.find((x) => x.id === '') ?? records[0];
    if (!r) {
      this.statusItem.hide();
      return;
    }
    const icon = { idle: '$(circle-outline)', working: '$(sync~spin)', done: '$(check)', blocked: '$(bell)', error: '$(error)', clear: '' }[r.state];
    const pct = r.progress >= 0 ? ` ${r.progress}%` : '';
    this.statusItem.text = `${icon} ${r.app || active!.title}${pct}${r.message ? `: ${r.message.slice(0, 60)}` : ''}`;
    this.statusItem.tooltip = records.map((x) => `${x.id || x.app || 'program'}: ${x.state}${x.message ? ` — ${x.message}` : ''}`).join('\n');
    this.statusItem.show();
  }

  planLaunch(cwd: string | undefined, opts: CreateOptions, ctl?: { token?: string }): LaunchPlan {
    const env: EnvPatch = {};
    for (const patch of this.contributed.values()) Object.assign(env, patch);
    Object.assign(env, opts.env ?? {});
    const cli = vscode.workspace.getConfiguration('codeGty').get<boolean>('cli', true) ? this.cliDir : undefined;
    return planLaunch(this.context.extensionPath, cwd, { shellPath: opts.shellPath, shellArgs: opts.shellArgs, env }, cli, ctl?.token);
  }

  /**
   * Writes the `gty` shim for this sidecar (PLAN-osc1337-osc50-control §8.4):
   * next to it, or in the extension's storage if that directory cannot be
   * written. Without either, terminals get no `gty` (logged once).
   */
  private prepareCli(sidecar: string): void {
    if (this.cliFor === sidecar) return;
    this.cliFor = sidecar;
    this.cliDir = undefined;
    const dirs = [cliDirFor(sidecar), path.join(this.context.globalStorageUri.fsPath, 'cli')];
    for (const dir of dirs) {
      try {
        this.cliDir = writeCliShims(dir, sidecar);
        return;
      } catch (e) {
        this.log.info(`Cannot write the gty command into ${dir}: ${(e as Error).message}`);
      }
    }
    this.log.warn('No gty command in the terminals: neither directory could be written');
  }

  renderHtml(webview: vscode.Webview): string {
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', f)).toString();
    return renderTerminalHtml({ cspSource: webview.cspSource, nonce: crypto.randomBytes(16).toString('base64'), media });
  }

  onSessionFocused(s: TerminalSession): void {
    this.active = s;
    this.onStatusChanged(s);
  }

  onSessionClosed(s: TerminalSession): void {
    this.sessions.delete(s);
    if (!this.closing) this.recordTab(s.id, undefined);
    if (this.active === s) this.active = [...this.sessions].pop();
    this.closeEmitter.fire(s);
  }

  reopen(s: TerminalSession): void {
    const panel = this.createPanel(s.title, vscode.ViewColumn.Active);
    s.bindPanel(panel);
    this.restoredTabs.delete(s);
    if (this.tabs[s.id]) this.recordTab(s.id, 'opened');
    this.active = s;
  }

  // ---- WebviewPanelSerializer -------------------------------------------

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: PersistedState | undefined): Promise<void> {
    // With persistent sessions the tab reclaims its shell from the sidecar
    // daemon; otherwise (or if it is gone) a fresh shell starts in the same
    // directory.
    if (!vscode.workspace.isTrusted) {
      panel.dispose();
      return;
    }
    const claim = this.persistentSessions && typeof state?.sessionId === 'number' ? state.sessionId : undefined;
    const s = new TerminalSession(this, panel, this.nextNumber(), { cwd: state?.cwd, name: state?.renamed, claim }, true);
    this.restoredTabs.add(s);
    if (claim !== undefined) this.handled.add(claim);
    this.track(s);
  }

  // ---- public operations ------------------------------------------------

  create(opts: CreateOptions = {}, column: vscode.ViewColumn = vscode.ViewColumn.Active, preserveFocus = false): TerminalSession | undefined {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('code-gty needs a trusted workspace, because a terminal runs code.', 'Manage Workspace Trust').then((c) => {
        if (c) void vscode.commands.executeCommand('workbench.trust.manage');
      });
      return undefined;
    }
    const number = this.nextNumber();
    const panel = this.createPanel(opts.name ?? `Ghostty ${number}`, column, preserveFocus);
    const s = new TerminalSession(this, panel, number, opts, false);
    this.track(s);
    return s;
  }

  get activeSession(): TerminalSession | undefined {
    for (const s of this.sessions) {
      try {
        if (s.panel.active) return s;
      } catch {
        // A panel that is being disposed throws on access.
      }
    }
    return this.active && this.sessions.has(this.active) ? this.active : undefined;
  }

  get all(): TerminalSession[] {
    return [...this.sessions];
  }

  contributeEnvironment(key: string, patch: EnvPatch): vscode.Disposable {
    this.contributed.set(key, patch);
    return new vscode.Disposable(() => this.contributed.delete(key));
  }

  /** Sessions the sidecar daemon keeps, in this window and others. */
  async listSessions(): Promise<SessionInfo[]> {
    const c = await this.sidecar();
    return c.persistent ? c.list() : [];
  }

  /** Opens a kept session in this window, taking it from whichever window has it. */
  attach(info: SessionInfo, column: vscode.ViewColumn = vscode.ViewColumn.Active, preserveFocus = false): TerminalSession | undefined {
    const here = this.all.find((s) => s.id === info.id && !s.isExited);
    if (here) {
      here.panel.reveal(undefined, false);
      return here;
    }
    const number = this.nextNumber();
    const title = info.meta?.name ?? info.meta?.title ?? `Ghostty ${number}`;
    const panel = this.createPanel(title, column, preserveFocus);
    const s = new TerminalSession(this, panel, number, { cwd: info.meta?.cwd, name: info.meta?.name, claim: info.id }, true);
    this.handled.add(info.id);
    this.track(s);
    return s;
  }

  /** Ends a kept session, wherever it is shown. */
  async killSession(id: number): Promise<void> {
    const here = this.all.find((s) => s.id === id && !s.isExited);
    if (here) {
      here.kill();
      return;
    }
    (await this.sidecar()).kill(id);
  }

  async restartSidecar(): Promise<void> {
    this.client?.dispose();
    this.client = undefined;
    await this.sidecar();
  }

  private createPanel(title: string, column: vscode.ViewColumn, preserveFocus = false): vscode.WebviewPanel {
    const retain = vscode.workspace.getConfiguration('codeGty').get<boolean>('retainContextWhenHidden', true);
    return vscode.window.createWebviewPanel(VIEW_TYPE, title, { viewColumn: column, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: retain,
      enableFindWidget: false,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    });
  }

  private track(s: TerminalSession): void {
    this.sessions.add(s);
    this.active = s;
    this.openEmitter.fire(s);
  }

  private nextNumber(): number {
    const used = new Set([...this.sessions].map((s) => s.number));
    let n = 1;
    while (used.has(n)) n++;
    return n;
  }

  /** VS Code is closing or reloading this window. */
  shutdown(): void {
    this.closing = true;
  }

  private dispose(): void {
    this.closing = true;
    if (this.client?.persistent) {
      // The daemon keeps the sessions; leave it the latest state.
      for (const s of this.sessions) s.checkpointNow();
    } else {
      for (const s of this.sessions) s.kill();
    }
    this.client?.dispose();
  }
}
