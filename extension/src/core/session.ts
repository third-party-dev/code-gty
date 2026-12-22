// One terminal tab: a view (a VS Code webview panel, or a tab of the native
// app) bound to a sidecar session, with the authoritative libghostty-vt
// engine in between. Shared by both hosts; what differs between them is
// behind `Platform` and `TerminalView` (./platform.ts).
//
//   sidecar --output--> HostEngine --same bytes, in order--> page mirror
//                          |  replies, paste --> sidecar
//                          +- effects --> the platform (title, cwd, clipboard,
//                                         notifications, progress, status)
//
// Flow control: the sidecar stops after a window of unacknowledged bytes.
// Bytes forwarded to a webview are acknowledged when the webview has parsed
// them; with no webview to draw them, the host acknowledges them itself and
// the next webview starts from a snapshot of the host engine.

import { AnnotationSet, MAX_ANNOTATION_CELLS } from '../../vt/annotations';
import { Vt } from '../../vt/core';
import { loadVtSync } from '../../vt/loader';
import { TrackedRef, trackedRefsSupported } from '../../vt/tracked';
import type { ProgramStatusReport, ProgressState, SemanticPromptEvent, UnknownSequence } from '../../vt/terminal';
import { RenderState } from '../../vt/render';
import { Modes } from '../../vt/terminal';
import { CellMetrics, ControlCommand, EngineOptions, HostEngine } from '../engine/hostEngine';
import { consentMode, downloadFileName, formatSize, parseOpenUrl } from './downloads';
import { AttentionRequest, featureFlags, Terminator, isLocalHost, MAX_USER_VAR_BYTES, MAX_USER_VARS, parseAnnotation, parseAttention, parseNotification, parseRemoteHost, parseUserVar, RemoteHost } from '../engine/iterm';
import type { Osc50Command } from '../engine/osc50';
import {
  CLEAR_SCROLLBACK,
  ColorValue,
  CursorShape,
  decscusr,
  dynamicColor,
  hexColor,
  paletteColor,
  parseColorValue,
  parseCursorShape,
  parseSetColors,
  resolveColor,
  RESET_CURSOR_COLOR,
} from '../engine/translate';
import type { KittyNotification, KittyOutcome } from '../engine/kittyNotify';
import { parseFileUri } from '../fileUri';
import { ExitMsg, ProcessInfoMsg } from '../protocol';
import { isMultiline } from '../shared/paste';
import { AnnotationItem, HostToWebview, parseWebviewMessage, PersistedState, WebviewConfig, WebviewToHost } from '../shared/messages';
import { BUNDLED_FAMILIES } from './config';
import { CtlContext, decodeCtlRequest, encodeCtlReply, errorReply, handleCtl, MacCheck, PersistScope, ProgramSettings, SaveResult, SettingChange } from './ctl';
import { ChallengeStore, hmacImplementation, macMatches, newToken, ProofKind, TOKEN_PATTERN } from './sign';
import {
  ActiveProfile,
  isInlineSpec,
  isPlainObject,
  overridesAfterProfileSwitch,
  profileLabel,
  ProfilePick,
  profilePicks,
  ProfileResult,
  profileValues,
  resolveProfileSpec,
  restoreProfile,
  Result,
  setOverride,
  Settings,
  unsetOverride,
  LIMITS,
  profileValues as presetValues,
} from './control';
import type { Disposable, LaunchPlan, Logger, MessageItem, Platform, TerminalView } from './platform';
import type { SessionInfo, SessionListener, SidecarClient } from './sidecarClient';

/** The least time between two AddAnnotation messages in one tab (ms). */
export const ANNOTATION_MESSAGE_INTERVAL_MS = 1000;

/** Font settings already warned about, so every tab does not warn again. */
const warnedFonts = new Set<string>();

export interface SessionHost {
  readonly platform: Platform;
  /** Reported in XTVERSION. */
  readonly extensionVersion: string;
  readonly log: Logger;
  sidecar(): Promise<SidecarClient>;
  vtModule(): WebAssembly.Module;
  /** The shell to start; `ctl.token` goes into its environment as `GTY_CTL_TOKEN` (§9.1). */
  planLaunch(cwd: string | undefined, opts: CreateOptions, ctl?: { token?: string }): LaunchPlan;
  onSessionFocused(s: TerminalSession): void;
  onSessionClosed(s: TerminalSession): void;
  /** The tab shows a session the daemon keeps (new or claimed): `s.id` is set. */
  onSessionKept?(s: TerminalSession): void;
  onSequence(s: TerminalSession, seq: UnknownSequence): void;
  onStatusChanged(s: TerminalSession): void;
  /** OSC 1337 SetUserVar: a tab's variable was set (for other extensions). */
  onUserVar?(s: TerminalSession, name: string, value: string): void;
  /** A tab's settings profile changed (a spec, or none: undefined). */
  onProfileChanged?(s: TerminalSession, spec: string | undefined): void;
  reopen(s: TerminalSession): void;
  /** VS Code is closing or reloading the window: sessions must be left running. */
  readonly shuttingDown: boolean;
}

export interface CreateOptions {
  name?: string;
  cwd?: string;
  env?: Record<string, string | null>;
  shellPath?: string;
  shellArgs?: string[];
  /** Reattach to this sidecar session (a restored or moved tab) instead of starting a shell. */
  claim?: number;
}

const encoder = new TextEncoder();

function sameProfile(a: ActiveProfile | undefined, b: ActiveProfile | undefined): boolean {
  return a === b || (!!a && !!b && a.spec === b.spec && JSON.stringify(a.values) === JSON.stringify(b.values));
}

/** Strips characters that can disguise text shown outside the terminal. */
function sanitize(s: string, max = 200): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
}

export class TerminalSession implements SessionListener {
  private sidecarClient: SidecarClient | undefined;
  private sessionId = 0;
  private spawned = false;
  private spawning = false;
  private webviewReady = false;
  /** The webview's mirror has been attached (snapshot or fresh) and receives output. */
  private attached = false;
  /** Bytes forwarded to the current webview and not acknowledged yet. */
  private inflight = 0;
  private exited = false;
  private killedByUser = false;
  private vt: Vt | undefined;
  private engine: HostEngine | undefined;
  private cols = 80;
  private rows = 24;
  private sequenceTitle: string | undefined;
  /** Set by ConEmu OSC 9;3; wins over the window title (OSC 0/2) until reset. */
  private tabTitle: string | undefined;
  private processName: string | undefined;
  private busy: boolean | undefined;
  private shellPid: number | undefined;
  private pendingResize: { cols: number; rows: number } | undefined;
  private disposables: Disposable[] = [];
  private pidWaiters: ((pid: number | undefined) => void)[] = [];
  private processWaiters: (() => void)[] = [];
  private progress: { state: ProgressState; percent: number; done: () => void; report: (m: string) => void } | undefined;
  /** OSC 7501 records by id. */
  readonly status = new Map<string, ProgramStatusReport & { updated: number }>();
  lastExitCode: number | undefined;
  private sawPrompt = false;
  cwd: string | undefined;
  renamed: string | undefined;
  /** This tab's own setting changes, by full key (PLAN-osc1337-osc50-control §4.1). */
  private overrides: Settings = {};
  /** This tab's settings profile. */
  private profile: ActiveProfile | undefined;
  /** OSC 1337 SetUserVar: this tab's variables (at most MAX_USER_VARS, each up to MAX_USER_VAR_BYTES). */
  private userVars = new Map<string, string>();
  /** OSC 1337 RemoteHost: where the shell says it runs, when it is not this machine file links are not opened here. */
  private remoteHost: RemoteHost | undefined;
  /** OSC 1337 RequestAttention: the tab is marked until it is focused. */
  private attention = false;
  /** The semantic-prompt effects of bytes the host injected itself (SetMark) are not the program's. */
  private muteSemantic = false;
  /** The profile the tab started with (`codeGty.settingsProfile` then): RIS goes back to it. */
  private startProfile: ActiveProfile | undefined;
  /** Counts resets: a switch still being read when one happens is dropped. */
  private profileEpoch = 0;
  /** Counts changes of the profile, so a re-resolution that was waiting for a file does not undo them. */
  private profileVersion = 0;
  /** Switches wait for each other, so SetProfile sequences apply in the order they were sent. */
  private profileQueue: Promise<unknown> = Promise.resolve();
  /** The profile spec the host and the title were last told about. */
  private announcedProfile: string | undefined;
  /** This session's `GTY_CTL_TOKEN` (§9.1): made with the session, kept in the checkpoint. */
  private ctlToken: string | undefined;
  /** The challenges this tab has handed out for signed saves (§9.1). */
  private readonly challenges = new ChallengeStore();
  private loggedHmac = false;
  /**
   * OSC 1337 AddAnnotation: this tab's annotations, as tracked references in
   * the host engine (so a webview made later can be told where they are). Made
   * with the engine, so they do not survive a reload or a claim: tracked
   * references are not part of a snapshot or a checkpoint (§5.6).
   */
  private annotations: AnnotationSet | undefined;
  private nextAnnotationId = 0;
  /** When the last AddAnnotation message was shown (ms), to space them. */
  private lastAnnotationMessage = 0;

  protected readonly platform: Platform;
  view!: TerminalView;

  constructor(
    private readonly host: SessionHost,
    view: TerminalView,
    readonly number: number,
    private readonly options: CreateOptions,
    private readonly restored: boolean,
  ) {
    this.platform = host.platform;
    this.cwd = options.cwd;
    this.renamed = options.name;
    this.bindView(view);
  }

  // ---- view wiring -------------------------------------------------------

  /** Shows the session in this view (a new tab, or the same tab reopened). */
  bindView(view: TerminalView): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.detachWebview();
    this.view = view;
    this.webviewReady = false;
    if (this.tabColor !== undefined) this.platform.setTabColor(view, this.tabColor);
    this.updateTitle();
    this.disposables.push(
      view.onMessage((m) => void this.onMessage(m)),
      view.onViewState((e) => {
        if (e.active) {
          this.host.onSessionFocused(this);
          this.post({ type: 'focus' });
          this.clearSeenStatus();
          this.clearAttention();
        }
        // Without retainContextWhenHidden a hidden webview is destroyed; its
        // replacement will say 'ready' and get a snapshot.
        if (!e.visible && !this.setting('retainContextWhenHidden', true)) {
          this.webviewReady = false;
          this.detachWebview();
        }
      }),
      view.onDispose(() => void this.onPanelDisposed()),
    );
  }

  private setting<T>(key: string, fallback: T): T {
    return this.platform.setting(key, fallback);
  }

  /** The tab title without the progress badge. */
  private get baseTitle(): string {
    return this.renamed || this.tabTitle || this.sequenceTitle || (this.busy && this.processName) || `Ghostty ${this.number}`;
  }

  get title(): string {
    const base = (this.attention ? '\u25cf ' : '') + this.baseTitle;
    const p = this.progress;
    if (!p || p.state === 'remove') return base;
    const badge = p.state === 'error' ? '✕' : p.state === 'pause' ? '⏸' : p.percent >= 0 ? `${p.percent}%` : '…';
    return `[${badge}] ${base}`;
  }

  get isExited(): boolean {
    return this.exited;
  }

  get isBusy(): boolean {
    return this.busy === true;
  }

  get foregroundName(): string | undefined {
    return this.processName;
  }

  /** Whether the shell is at a prompt (needs shell integration). */
  get atPrompt(): boolean {
    return this.engine?.cursorAtPrompt ?? false;
  }

  processId(): Promise<number | undefined> {
    if (this.spawned || this.exited) return Promise.resolve(this.shellPid);
    return new Promise((resolve) => this.pidWaiters.push(resolve));
  }

  // ---- host -> webview ---------------------------------------------------

  post(msg: HostToWebview): void {
    if (!this.webviewReady && msg.type !== 'init') return;
    this.view.post(msg);
  }

  /** The page config for this tab: settings, then its profile, then its overrides. */
  config(): WebviewConfig {
    return this.platform.webviewConfig({ overrides: this.overrides, profile: this.profile?.values });
  }

  pushConfig(): void {
    const config = this.config();
    this.post({ type: 'config', config });
    const e = this.engine;
    if (!e) return;
    e.setClipboardPolicy(this.clipboardPolicy());
    e.setScrollback(config.scrollback);
    e.setImages(this.setting<boolean>('images', true));
    e.setReplyStrings(this.xtversion(), this.setting<string>('answerback', ''));
  }

  /** Acknowledges what the webview will never acknowledge, and stops forwarding to it. */
  private detachWebview(): void {
    if (this.inflight && this.spawned) this.sidecarClient?.ack(this.sessionId, this.inflight);
    this.inflight = 0;
    this.attached = false;
  }

  /** Starts the webview's mirror: from a snapshot when the host engine already has state. */
  private attachWebview(): void {
    this.detachWebview();
    const e = this.engine;
    let snapshot: Uint8Array | undefined;
    if (e) {
      try {
        snapshot = e.snapshot();
      } catch (err) {
        this.host.log.error(`Snapshot failed: ${(err as Error).message}`);
      }
    }
    this.post({ type: 'attach', snapshot, cols: this.cols, rows: this.rows });
    this.attached = true;
    this.resendAnnotations();
  }

  // ---- webview -> host ---------------------------------------------------

  private async onMessage(raw: unknown): Promise<void> {
    const msg = parseWebviewMessage(raw);
    if (!msg) {
      this.host.log.warn('Dropped invalid webview message');
      return;
    }
    try {
      await this.handle(msg);
    } catch (e) {
      this.host.log.error(`Error handling ${msg.type}: ${(e as Error).message}`);
    }
  }

  private async handle(msg: WebviewToHost): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        const recreated = this.spawned;
        this.webviewReady = true;
        this.post({ type: 'init', config: this.config(), restored: this.restored && !recreated });
        this.persist();
        // A webview recreated for a running session starts from a snapshot.
        if (this.engine) this.attachWebview();
        if (this.view.active) this.post({ type: 'focus' });
        break;
      }
      case 'resize':
        this.metrics = { cellWidth: msg.cellWidth, cellHeight: msg.cellHeight, dpr: msg.dpr ?? 1 };
        this.engine?.setMetrics(this.metrics);
        await this.onResize(msg.cols, msg.rows);
        break;
      case 'input':
        if (this.exited) {
          // Like the built-in terminal: a key press after exit closes the tab.
          this.view.dispose();
          return;
        }
        if (this.spawned) this.sidecarClient?.input(this.sessionId, msg.binary ? Uint8Array.from(msg.data, (c) => c.charCodeAt(0) & 0xff) : msg.data);
        break;
      case 'ack': {
        const n = Math.min(msg.bytes, this.inflight);
        this.inflight -= n;
        if (n && this.spawned) this.sidecarClient?.ack(this.sessionId, n);
        break;
      }
      case 'copy':
        await this.platform.clipboard.writeText(msg.text);
        break;
      case 'paste':
        await this.paste(msg.text ?? (await this.platform.clipboard.readText()));
        break;
      case 'openLink':
        if (msg.kind === 'file' && this.remoteHost && !isLocalHost(this.remoteHost.host, this.platform.hostname?.())) {
          // The path names a file on the machine the shell says it is on (RemoteHost).
          this.host.log.info(`Session ${this.number}: not opening ${JSON.stringify(msg.text)} here: the shell is on ${this.remoteHost.host}`);
          break;
        }
        await this.platform.openLink(msg.kind, msg.text, this.cwd);
        break;
      case 'bell':
        break;
      case 'focusChanged':
        if (msg.focused) {
          this.host.onSessionFocused(this);
          this.clearSeenStatus();
          this.clearAttention();
        }
        break;
      case 'theme':
        this.theme = { foreground: msg.foreground, background: msg.background, cursor: msg.cursor, palette: msg.palette };
        this.engine?.setColors(this.theme);
        break;
      case 'clear':
        this.engine?.clear();
        break;
      case 'reattach':
        if (this.engine) this.attachWebview();
        break;
      case 'fontMissing':
        this.warnFontMissing(msg.fontFamily);
        break;
      case 'log':
        this.host.log[msg.level](`[webview ${this.number}] ${msg.message}`);
        break;
    }
  }

  /** The page could draw none of the configured fonts and uses a generic one. */
  private warnFontMissing(fontFamily: string): void {
    if (warnedFonts.has(fontFamily)) return;
    warnedFonts.add(fontFamily);
    const bundled = BUNDLED_FAMILIES.map((f) => `'${f}'`).join(' and ');
    void this.platform.showMessage(
      'warning',
      `None of the terminal's fonts (${fontFamily}) is available where the terminal is shown, so it uses a generic monospace font. ` +
        `In a browser (code-server, or gty's browser mode), only fonts installed on the machine running the browser can be used, and some browsers hide fonts you installed yourself. ` +
        `The bundled fonts, ${bundled}, work everywhere: set codeGty.fontFamily to one of them.`,
      {},
    );
  }

  private metrics: CellMetrics = { cellWidth: 9, cellHeight: 18, dpr: 1 };

  /** The text area in pixels, as programs read it from the PTY (TIOCGWINSZ). */
  private pixels(cols = this.cols, rows = this.rows): { width: number; height: number } {
    const px = (n: number) => Math.min(0xffff, Math.max(0, Math.round(n)));
    return { width: px(cols * this.metrics.cellWidth), height: px(rows * this.metrics.cellHeight) };
  }
  private theme: EngineOptions['colors'] | undefined;

  private async onResize(cols: number, rows: number): Promise<void> {
    if (this.spawned && this.engine) {
      if (cols === this.cols && rows === this.rows) {
        // Only the cell size changed: same grid, new pixels for the engine
        // (size reports, image placement) and the PTY (TIOCGWINSZ).
        this.engine.resize(cols, rows, this.metrics);
        const p = this.pixels();
        this.sidecarClient?.resize(this.sessionId, cols, rows, p.width, p.height);
        return;
      }
      this.cols = cols;
      this.rows = rows;
      // Same point in the stream for the host engine, the PTY and the mirror.
      this.engine.resize(cols, rows, this.metrics);
      const p = this.pixels();
      this.sidecarClient?.resize(this.sessionId, cols, rows, p.width, p.height);
      this.post({ type: 'resized', cols, rows });
      return;
    }
    if (this.exited) return;
    if (this.spawning) {
      this.pendingResize = { cols, rows };
      return;
    }
    this.spawning = true;
    try {
      if (this.options.claim) await this.claimOrSpawn(cols, rows);
      else await this.spawn(cols, rows);
    } finally {
      this.spawning = false;
    }
  }

  /**
   * Reattaches to a session the sidecar daemon kept (after a reload, or from
   * another window). Its state comes back as a snapshot; if the session is
   * gone, a new shell starts instead.
   */
  private async claimOrSpawn(cols: number, rows: number): Promise<void> {
    const id = this.options.claim!;
    this.options.claim = undefined;
    let client: SidecarClient;
    try {
      client = await this.host.sidecar();
    } catch (e) {
      this.failed(`Could not start the terminal: ${(e as Error).message}`);
      return;
    }
    // Frames that follow `claimed` can arrive before the engine exists.
    this.claiming = { output: [] };
    const got = client.persistent ? await client.claim(id, this) : undefined;
    const early = this.claiming;
    this.claiming = undefined;
    if (!got) {
      this.host.log.info(`Session ${id} is gone; starting a new shell`);
      await this.spawn(cols, rows);
      return;
    }
    this.sidecarClient = client;
    this.sessionId = id;
    // The tab's settings layers come back first: they set the engine's scrollback.
    const hadSettings = this.restoreSettings(got.meta);
    this.restoreSession1337(got.meta);
    // The shell still has the token it started with (§9.1).
    const token = got.meta?.ctlToken;
    this.ctlToken = typeof token === 'string' && TOKEN_PATTERN.test(token) ? token : undefined;
    try {
      this.engine = this.createEngine(got.cols, got.rows, got.exact ? got.data : undefined);
    } catch (e) {
      this.host.log.error(`Session ${id}: snapshot restore failed: ${(e as Error).message}`);
      this.engine = this.createEngine(got.cols, got.rows);
    }
    // Raw recent output (no exact state): written straight into the engine,
    // because the sidecar already counts it as delivered.
    if (!got.exact && got.data.length) this.engine.term.write(got.data);
    for (const d of early.output) this.engine.push(d);
    this.cols = got.cols;
    this.rows = got.rows;
    this.engine.setMetrics(this.metrics);
    this.shellPid = got.pid ?? undefined;
    this.cwd = got.meta?.cwd ?? this.cwd;
    this.renamed = this.renamed ?? got.meta?.name;
    this.sequenceTitle = this.engine.title.trim() || undefined;
    this.spawned = true;
    this.resolvePid();
    this.host.log.info(`Session ${id}: reattached (${got.exact ? 'exact snapshot' : 'recent output only'}${got.exited ? ', exited' : ''})`);
    this.announceProfile();
    this.updateTitle();
    if (hadSettings) this.pushConfig();
    if (this.webviewReady) this.attachWebview();
    this.persist();
    // Fit the session to this window.
    const want = this.pendingResize ?? { cols, rows };
    this.pendingResize = undefined;
    if (early.exit) this.onExit(early.exit);
    else if (want.cols !== this.cols || want.rows !== this.rows) await this.onResize(want.cols, want.rows);
  }

  // ---- checkpoints (daemon mode) -------------------------------------------------

  /** PTY bytes the engine has consumed since this window got the session. */
  private consumed = 0;
  private checkpointTimer: ReturnType<typeof setTimeout> | undefined;
  private lastCheckpoint = 0;
  /** Another window has this session now. */
  private movedAway = false;
  private claiming: { output: Uint8Array[]; exit?: ExitMsg } | undefined;

  /**
   * Sends the engine's state to the sidecar after output settles (and at
   * least every 30 s while it does not), so the session can be restored
   * exactly if this window goes away.
   */
  private scheduleCheckpoint(): void {
    if (!this.sidecarClient?.persistent || this.exited) return;
    clearTimeout(this.checkpointTimer);
    const due = Math.max(0, Math.min(1000, this.lastCheckpoint + 30000 - Date.now()));
    this.checkpointTimer = setTimeout(() => this.checkpointNow(), due);
  }

  /** The sidecar session id (stable across reloads in daemon mode). */
  get id(): number {
    return this.sessionId;
  }

  /** Saves the state for the next window (called when this one shuts down). */
  checkpointNow(): void {
    const e = this.engine;
    if (!e || !this.spawned || this.exited || !this.sidecarClient) return;
    if (!e.settled) {
      this.scheduleCheckpoint();
      return;
    }
    try {
      const meta = {
        title: this.title,
        cwd: this.cwd,
        name: this.renamed,
        scrollback: this.config().scrollback,
        workspace: this.platform.workspaceName,
        overrides: Object.keys(this.overrides).length ? this.overrides : undefined,
        remoteHost: this.remoteHost,
        userVars: this.userVars.size ? Object.fromEntries(this.userVars) : undefined,
        profile: this.profile,
        startProfile: this.startProfile,
        ctlToken: this.ctlToken,
      };
      this.sidecarClient.checkpoint(this.sessionId, this.consumed, meta, e.snapshot());
      this.lastCheckpoint = Date.now();
    } catch (err) {
      this.host.log.warn(`Session ${this.sessionId}: checkpoint failed: ${(err as Error).message}`);
    }
  }

  /** Another window claimed this session (daemon mode). */
  onDetached(): void {
    if (this.exited) return;
    this.exited = true;
    this.movedAway = true;
    clearTimeout(this.checkpointTimer);
    this.endProgress();
    const message = 'This terminal was opened in another window. Press any key to close the tab.';
    this.engine?.inject(`\r\n\x1b[2m${message}\x1b[0m\r\n`);
    this.post({ type: 'exit', message });
  }

  private xtversion(): string {
    return `code-gty ${this.host.extensionVersion} (libghostty-vt ${this.vt?.version ?? '?'})`;
  }

  private clipboardPolicy(): EngineOptions['clipboard'] {
    const v = this.setting<string>('osc52', 'write');
    return v === 'off' || v === 'readWrite' ? v : 'write';
  }

  private createEngine(cols: number, rows: number, restore?: Uint8Array): HostEngine {
    const cfg = this.config();
    this.vt = loadVtSync(this.host.vtModule(), { log: (l) => this.host.log.info(`[vt ${this.number}] ${l}`) });
    const opts: EngineOptions = {
      cols,
      rows,
      scrollbackLines: cfg.scrollback,
      colors: this.theme ?? {},
      cursorStyle: cfg.cursorStyle,
      cursorBlink: cfg.cursorBlink,
      xtversion: this.xtversion(),
      answerback: this.setting<string>('answerback', ''),
      clipboard: this.clipboardPolicy(),
      images: cfg.images,
      restore,
    };
    this.annotations?.dispose();
    this.annotations = trackedRefsSupported(this.vt) ? new AnnotationSet() : undefined;
    const engine = new HostEngine(this.vt, opts, {
      writePty: (d) => {
        if (this.spawned && !this.exited) this.sidecarClient?.input(this.sessionId, d);
      },
      forward: (d, fromPty) => this.forward(d, fromPty),
      // Sixel and iTerm2 images: decoded in the sidecar, drawn as Kitty graphics.
      decodeImage: (req) => (this.sidecarClient && !this.exited ? this.sidecarClient.decode(this.sessionId, req) : Promise.resolve(undefined)),
      dropped: (n) => {
        if (this.spawned && n) this.sidecarClient?.ack(this.sessionId, n);
        this.consumed += n;
        this.scheduleCheckpoint();
      },
      title: (t) => {
        this.sequenceTitle = sanitize(t).trim() || undefined;
        this.updateTitle();
      },
      pwd: (p) => {
        const cwd = parseFileUri(p) ?? (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) ? p : undefined);
        if (cwd) {
          this.cwd = cwd;
          this.persist();
        }
      },
      clipboardWrite: (text) => void this.platform.clipboard.writeText(text),
      clipboardRead: async () => this.platform.clipboard.readText(),
      notification: (title, body) => this.notify(title, body),
      tabTitle: (t) => {
        this.tabTitle = t === undefined ? undefined : sanitize(t).trim() || undefined;
        this.updateTitle();
      },
      messageBox: (text) => this.messageBox(text),
      showNotification: (n) => this.showKittyNotification(n),
      focusTerminal: () => this.view.reveal(),
      progress: (state, pct) => this.onProgress(state, pct),
      programStatus: (r) => this.onProgramStatus(r),
      semanticPrompt: (ev) => {
        if (!this.muteSemantic) this.onSemanticPrompt(ev);
      },
      log: (m) => this.host.log.warn(`Session ${this.number}: ${m}`),
      reset: () => {
        this.sequenceTitle = undefined;
        this.tabTitle = undefined;
        this.status.clear();
        this.host.onStatusChanged(this);
        this.updateTitle();
        this.resetSettings();
        // RIS also empties every tracked reference (the page's too, at the same
        // point of the stream): the annotations are pruned when next looked at,
        // not here, which is inside the engine's own write.
      },
      unknownSequence: (seq) => this.host.onSequence(this, seq),
      control: (cmd) => this.control(cmd),
      downloads: () => consentMode(this.setting<unknown>('downloads', 'ask')) !== 'off' && !!this.platform.saveFile,
      download: (file) => this.offerDownload(file.name, file.data),
      variable: (name) => this.variable(name),
      features: () => {
        const f = featureFlags((k, d) => this.setting(k, d));
        return { notifications: f.notifications, progress: f.progress };
      },
      font: () => {
        const c = this.config();
        return { family: c.fontFamily, size: c.fontSize };
      },
      colorScheme: () => this.platform.colorScheme(),
      error: (e) => this.host.log.error(`[engine ${this.number}] ${(e as Error).stack ?? e}`),
    });
    this.host.log.info(`Session ${this.number}: libghostty-vt ${this.vt.version}, features ${JSON.stringify(this.vt.features)}`);
    return engine;
  }

  private async spawn(cols: number, rows: number): Promise<void> {
    let client: SidecarClient;
    let plan: LaunchPlan;
    try {
      client = await this.host.sidecar();
      this.ctlToken = this.makeToken();
      plan = this.host.planLaunch(this.cwd, this.options, { token: this.ctlToken });
      await this.startSettingsProfile();
      this.engine = this.createEngine(cols, rows);
    } catch (e) {
      this.failed(`Could not start the terminal: ${(e as Error).message}`);
      return;
    }
    this.cols = cols;
    this.rows = rows;
    this.engine.setMetrics(this.metrics);
    this.engine.resize(cols, rows, this.metrics);
    if (this.profile) {
      this.pushConfig();
      this.announceProfile();
    }
    this.sidecarClient = client;
    this.sessionId = client.allocateId();
    this.cwd = plan.cwd;
    this.host.log.info(`Session ${this.sessionId}: ${plan.shell.command} ${JSON.stringify(plan.shell.args)} in ${plan.cwd} (shell integration ${plan.shellIntegration ? 'on' : 'off'})`);
    if (this.webviewReady) this.attachWebview();
    if (this.restored) this.notice('Session restarted after reload');
    client.spawnSession(
      this.sessionId,
      {
        command: plan.shell.command,
        args: plan.shell.args,
        env: plan.env,
        cwd: plan.cwd,
        cols,
        rows,
        ...this.pixels(cols, rows),
        window: this.setting<number>('flowControlWindow', 262144),
        replayLimit: this.setting<number>('replayBufferSize', 2 * 1024 * 1024),
      },
      this,
    );
    this.spawned = true;
    this.persist();
    if (this.pendingResize) {
      const r = this.pendingResize;
      this.pendingResize = undefined;
      await this.onResize(r.cols, r.rows);
    }
  }

  /** A new session's token; none (so no token-signed saves) if there is no secure randomness. */
  private makeToken(): string | undefined {
    try {
      return newToken();
    } catch (e) {
      this.host.log.warn(`Session ${this.number}: no GTY_CTL_TOKEN: ${(e as Error).message}`);
      return undefined;
    }
  }

  private failed(message: string): void {
    this.exited = true;
    this.host.log.error(message);
    this.post({ type: 'exit', message });
    this.resolvePid();
  }

  /** A dim line written into the stream of both engines. */
  private notice(text: string): void {
    this.engine?.inject(`\x1b[2m──── ${text} ────\x1b[0m\r\n`);
  }

  // ---- sidecar -> host ---------------------------------------------------

  onSpawned(pid: number | null): void {
    this.shellPid = pid ?? undefined;
    this.resolvePid();
  }

  onOutput(data: Uint8Array): void {
    if (this.claiming) this.claiming.output.push(data);
    else if (this.engine) this.engine.push(data);
    else this.sidecarClient?.ack(this.sessionId, data.length);
  }

  onReplay(data: Uint8Array): void {
    // The host engine keeps the state now; the sidecar's raw replay is only a
    // fallback if the engine is lost, which this version never asks for.
    void data;
  }

  private forward(data: Uint8Array, fromPty: boolean): void {
    if (fromPty) {
      this.consumed += data.length;
      this.scheduleCheckpoint();
    }
    const canDraw = this.webviewReady && this.attached && (this.view.visible || this.setting<boolean>('retainContextWhenHidden', true));
    if (!canDraw) {
      // Nobody can draw it now: acknowledge it ourselves so the program runs
      // on. The next webview starts from a snapshot that includes it.
      if (fromPty && this.spawned) this.sidecarClient?.ack(this.sessionId, data.length);
      if (this.attached && !this.view.visible) this.detachWebview();
      return;
    }
    if (fromPty) this.inflight += data.length;
    this.view.post({ type: 'output', data, ack: fromPty });
  }

  onExit(exit: ExitMsg): void {
    if (this.claiming) {
      this.claiming.exit = exit;
      return;
    }
    if (this.exited) return;
    this.exited = true;
    this.resolvePid();
    this.endProgress();
    if (exit.code === 0 && !this.killedByUser) {
      this.view.dispose();
      return;
    }
    const why = exit.signal ? `was terminated by signal ${exit.signal}` : exit.code === null ? 'stopped' : `exited with code ${exit.code}`;
    const message = `The terminal process ${why}. Press any key to close the tab.`;
    if (this.engine) this.engine.inject(`\r\n\x1b[2m${message}\x1b[0m\r\n`);
    this.post({ type: 'exit', message });
  }

  onError(message: string): void {
    this.host.log.error(`Session ${this.sessionId}: ${message}`);
    if (!this.spawned || /stopped/.test(message)) this.notice(message);
  }

  onProcessInfo(info: ProcessInfoMsg): void {
    this.processName = info.name ?? undefined;
    if (info.busy !== null) this.busy = info.busy;
    this.updateTitle();
    for (const w of this.processWaiters.splice(0)) w();
  }

  // ---- effects -----------------------------------------------------------

  private onSemanticPrompt(ev: SemanticPromptEvent): void {
    if (ev.kind === 'outputStart' && this.platform.os === 'windows') this.busy = true;
    if (ev.kind === 'commandEnd') {
      this.lastExitCode = ev.exitCode;
      if (this.platform.os === 'windows') this.busy = false;
    }
    if (ev.kind === 'promptStart') {
      this.sawPrompt = true;
      if (this.platform.os === 'windows') this.busy = false;
      // A new prompt ends whatever a program said it was doing (OSC 7501 rules).
      let changed = false;
      for (const [id, r] of this.status) {
        if (r.state === 'working' || r.state === 'blocked' || r.state === 'idle') {
          this.status.delete(id);
          changed = true;
        }
      }
      if (changed) this.host.onStatusChanged(this);
    }
  }

  private wantsNotification(): boolean {
    const mode = this.setting<string>('notifications', 'unfocused');
    if (mode === 'off') return false;
    if (mode === 'always') return true;
    return !(this.view.active && this.platform.windowFocused());
  }

  private notify(title: string, body: string): void {
    if (!this.wantsNotification()) return;
    const text = [sanitize(title), sanitize(body, 500)].filter(Boolean).join(': ');
    if (!text) return;
    void this.platform.showMessage('info', `${this.title}: ${text}`, {}, { title: 'Show Terminal' }).then((c) => {
      if (c) this.view.reveal();
    });
  }

  /**
   * ConEmu's message box, as a VS Code message. Shown even when the tab has
   * focus (the program asked for it explicitly), but not when notifications
   * are off.
   */
  private messageBox(text: string): void {
    if (this.setting<string>('notifications', 'unfocused') === 'off') return;
    const body = sanitize(text, 500);
    if (!body) return;
    void this.platform.showMessage('info', `${this.title}: ${body}`, {}, { title: 'Show Terminal' }).then((c) => {
      if (c) this.view.reveal();
    });
  }

  /**
   * Kitty OSC 99. Shown when both the program's occasion and
   * `codeGty.notifications` allow it. VS Code has no click on the message
   * itself, so Show Terminal stands for activating it.
   */
  private showKittyNotification(n: KittyNotification): Promise<KittyOutcome> | undefined {
    if (!this.wantsNotification()) return undefined;
    const focused = this.view.active && this.platform.windowFocused();
    if (n.occasion === 'unfocused' && focused) return undefined;
    if (n.occasion === 'invisible' && this.view.visible && this.platform.windowFocused()) return undefined;
    const text = [sanitize(n.title), sanitize(n.body, 500)].filter(Boolean).join(': ');
    if (!text) return undefined;
    type Item = MessageItem & { index: number };
    // Program button numbers are 1-based; 0 is Show Terminal.
    const items: Item[] = n.buttons.map((b, i) => ({ title: sanitize(b, 40), index: i + 1 })).filter((b) => b.title);
    items.push({ title: 'Show Terminal', index: 0 });
    const message = `${this.title}: ${text}`;
    return this.platform.showMessage(n.urgency === 'critical' ? 'warning' : 'info', message, {}, ...items).then((choice): KittyOutcome => {
      if (!choice) return { kind: 'closed' };
      return choice.index === 0 ? { kind: 'activated' } : { kind: 'button', index: choice.index };
    });
  }

  private onProgress(state: ProgressState, percent: number): void {
    if (!this.setting<boolean>('progress', true)) return;
    if (state === 'remove') {
      this.endProgress();
      return;
    }
    const message = state === 'error' ? 'failed' : state === 'pause' ? 'paused' : percent >= 0 ? `${percent}%` : '';
    if (!this.progress) {
      const p = this.platform.progress(this.title);
      this.progress = { state, percent, done: () => p.done(), report: (m) => p.report(m) };
    }
    this.progress.state = state;
    this.progress.percent = percent;
    this.progress.report(message);
    this.updateTitle();
  }

  private endProgress(): void {
    if (!this.progress) return;
    this.progress.done();
    this.progress = undefined;
    this.updateTitle();
  }

  private onProgramStatus(r: ProgramStatusReport): void {
    if (r.state === 'clear') {
      for (const id of [...this.status.keys()]) if (!r.id || id === r.id || id.startsWith(`${r.id}/`)) this.status.delete(id);
    } else {
      this.status.set(r.id, { ...r, app: sanitize(r.app, 64), title: sanitize(r.title), message: sanitize(r.message, 300), updated: Date.now() });
      // Keep at most 256 records: drop the stalest.
      if (this.status.size > 256) {
        const oldest = [...this.status.entries()].sort((a, b) => a[1].updated - b[1].updated)[0];
        this.status.delete(oldest[0]);
      }
      if ((r.state === 'blocked' || r.state === 'done' || r.state === 'error') && this.wantsNotification()) {
        const what = r.state === 'blocked' ? 'needs you' : r.state === 'done' ? 'finished' : 'failed';
        this.notify(`${r.app || 'A program'} ${what}`, r.message);
      }
    }
    this.host.onStatusChanged(this);
  }

  /** `done` and `error` records are kept until the user has seen the terminal. */
  private clearSeenStatus(): void {
    let changed = false;
    for (const [id, r] of this.status) {
      if (r.state === 'done' || r.state === 'error') {
        this.status.delete(id);
        changed = true;
      }
    }
    if (changed) this.host.onStatusChanged(this);
  }

  /** Called when VS Code's colour theme changes: programs that asked (mode 2031) get a report. */
  colorSchemeChanged(dark: boolean): void {
    const e = this.engine;
    if (!e || !this.spawned || this.exited) return;
    if (e.term.getMode(Modes.REPORT_COLOR_SCHEME)) this.sidecarClient?.input(this.sessionId, `\x1b[?997;${dark ? 1 : 2}n`);
  }

  // ---- OSC 1337 / OSC 50 (PLAN-osc1337-osc50-control §5) -----------------

  /**
   * OSC 1337 ReportVariable (§5.1), for a name without `session.`; the
   * engine answers `columns` and `rows` itself. Names that are not known
   * (yet) get an empty value. Never the environment or files (§9).
   */
  private variable(name: string): string | undefined {
    switch (name) {
      case 'name':
        return this.baseTitle;
      case 'path':
        return this.cwd;
      case 'profileName':
        return this.profile?.spec;
      case 'termid':
        return this.sessionId ? String(this.sessionId) : undefined;
      case 'hostname':
        return this.remoteHost?.host;
      case 'username':
        return this.remoteHost?.user;
      default:
        return name.startsWith('user.') ? this.userVars.get(name.slice('user.'.length)) : undefined;
    }
  }

  /**
   * The commands the engine hands over (§5.2–§5.7). Step 3 acts on the ones
   * that change how the tab looks; the rest are consumed with no effect until
   * their step.
   */
  private control(cmd: ControlCommand): void | Promise<void> {
    if (cmd.kind === 'osc50') {
      if (this.mayChangeTab('OSC 50')) this.osc50(cmd.command);
      return;
    }
    switch (cmd.key) {
      case 'CursorShape':
        if (this.mayChangeTab(cmd.key)) this.cursorShape(parseCursorShape(cmd.value));
        break;
      case 'SetColors':
        if (this.mayChangeTab(cmd.key)) this.setColors(cmd.value);
        break;
      case 'HighlightCursorLine': {
        if (!this.mayChangeTab(cmd.key)) break;
        const on = /^(yes|true|1)$/i.test(cmd.value ?? '') ? true : /^(no|false|0)$/i.test(cmd.value ?? '') ? false : undefined;
        if (on !== undefined) this.applyOverrides([['highlightCursorLine', on]]);
        break;
      }
      case 'ClearScrollback':
        if (this.mayChangeTab(cmd.key)) this.engine?.injectNow(CLEAR_SCROLLBACK);
        break;
      case 'SetProfile':
        // No value (`SetProfile` alone) is nothing; an empty one means none.
        if (cmd.value !== undefined && this.mayChangeTab(cmd.key)) void this.setProfileFromSequence(cmd.value);
        break;
      case 'Gty.Ctl':
        return this.ctl(cmd.value, cmd.terminator);
      case 'RemoteHost':
        this.setRemoteHost(cmd.value);
        break;
      case 'SetUserVar':
        this.setUserVar(cmd.value);
        break;
      case 'SetMark':
        this.setMark();
        break;
      case 'Notification': {
        const n = parseNotification(cmd.value);
        if (n) this.notify([n.title, n.subtitle].filter(Boolean).join(' - '), n.message);
        break;
      }
      case 'RequestAttention': {
        const a = parseAttention(cmd.value);
        if (a) this.requestAttention(a);
        break;
      }
      case 'OpenURL':
        this.offerOpenUrl(cmd.value);
        break;
      case 'AddAnnotation':
      case 'AddHiddenAnnotation':
        this.addAnnotation(cmd.value, cmd.key === 'AddHiddenAnnotation');
        break;
      default:
        break;
    }
  }

  // ---- downloads and OpenURL (§5.5) ----------------------------------------
  // They have their own settings, `codeGty.downloads` and `codeGty.openUrl`
  // (`ask` or `off`), and are not governed by `codeGty.programSettings`: that
  // one is about a program changing the terminal's settings, and these never
  // change one; they only ask the user, who decides.

  /** A prompt is open: more are dropped until it is answered, so output cannot pile up messages or files in memory. */
  private consentPending = false;

  private offerDownload(name: string | undefined, data: Uint8Array): void {
    if (consentMode(this.setting<unknown>('downloads', 'ask')) === 'off' || !this.platform.saveFile) return;
    if (this.consentPending) {
      this.host.log.info(`Session ${this.number}: file offer ignored: another request is waiting for an answer`);
      return;
    }
    const fileName = downloadFileName(name);
    this.consentPending = true;
    void this.platform
      .showMessage('info', `${this.title}: a program offers the file "${fileName}" (${formatSize(data.length)}).`, {}, { title: 'Save\u2026' })
      .then(async (choice) => {
        if (!choice) return;
        try {
          const where = await this.platform.saveFile!(fileName, data);
          if (where) void this.platform.showMessage('info', `Saved "${fileName}" to ${where}.`, {});
        } catch (e) {
          void this.platform.showMessage('warning', `Could not save "${fileName}": ${(e as Error).message}`, {});
        }
      })
      .finally(() => {
        this.consentPending = false;
      });
  }

  private offerOpenUrl(value: string | undefined): void {
    if (consentMode(this.setting<unknown>('openUrl', 'ask')) === 'off') return;
    const url = parseOpenUrl(value);
    if (!url) {
      this.host.log.info(`Session ${this.number}: OpenURL ignored: not an http(s) URL`);
      return;
    }
    if (this.consentPending) {
      this.host.log.info(`Session ${this.number}: OpenURL ignored: another request is waiting for an answer`);
      return;
    }
    this.consentPending = true;
    void this.platform
      .showMessage('info', `${this.title}: a program asks to open ${url}`, {}, { title: 'Open' })
      .then((choice) => (choice ? this.platform.openLink('url', url, this.cwd) : undefined))
      .catch((e) => this.host.log.warn(`Session ${this.number}: could not open ${url}: ${(e as Error).message}`))
      .finally(() => {
        this.consentPending = false;
      });
  }

  // ---- codeGty.programSettings (§9) --------------------------------------

  /** `codeGty.programSettings`: `save` and `tab` let programs change the tab (saving is step 7); `off` refuses it. */
  private programSettings(): ProgramSettings {
    const v = this.setting<unknown>('programSettings', 'save');
    return v === 'tab' || v === 'off' ? v : 'save';
  }

  private refused = new Set<string>();

  /**
   * Whether a sequence may change how this tab looks (§5.2, OSC 50, SetProfile).
   * With `codeGty.programSettings` off it may not; that is logged once per
   * kind of sequence, so output full of them cannot fill the log.
   */
  private mayChangeTab(what: string): boolean {
    if (this.programSettings() !== 'off') return true;
    if (!this.refused.has(what)) {
      this.refused.add(what);
      this.host.log.info(`Session ${this.number}: ${what} ignored: codeGty.programSettings is "off"`);
    }
    return false;
  }

  // ---- the control channel (§7) ------------------------------------------

  /**
   * `OSC 1337 ; Gty.Ctl=<base64 JSON>`: every request with a readable id gets
   * a reply, written with the request's terminator. A request with no
   * readable id gets none (D-6a-1). Resolves when the reply is written (a
   * `profile` request may read a file); the engine holds the stream until
   * then, so the reply still comes before a DA1 that follows.
   */
  private ctl(value: string | undefined, terminator: Terminator): void | Promise<void> {
    const reply = (r: Parameters<typeof encodeCtlReply>[0]) => this.engine?.replyOsc(`1337;Gty.Ctl=${encodeCtlReply(r)}`, terminator);
    const d = decodeCtlRequest(value);
    if (!d.ok) {
      this.host.log.info(`Session ${this.number}: Gty.Ctl ${d.id === undefined ? 'ignored' : 'refused'}: ${d.message}`);
      if (d.id !== undefined) reply(errorReply(d.id, 'badValue', d.message));
      return;
    }
    const failed = (e: unknown) => {
      this.host.log.error(`Session ${this.number}: Gty.Ctl ${sanitize(d.request.op, 40)}: ${(e as Error).message}`);
      reply(errorReply(d.request.id, 'badValue', 'the request failed inside the terminal'));
    };
    try {
      const r = handleCtl(d.request, this.ctlContext());
      if (r instanceof Promise) return r.then(reply, failed);
      reply(r);
    } catch (e) {
      failed(e);
    }
  }

  private ctlContext(): CtlContext {
    return {
      info: { version: this.host.extensionVersion, ui: this.platform.ui ?? 'vscode', os: this.platform.os },
      programSettings: () => this.programSettings(),
      config: () => this.config(),
      layers: () => ({ overrides: this.settingsOverrides, profile: this.profile?.values }),
      inspect: (key) => (this.platform.inspectSetting ? this.platform.inspectSetting(key) : 'user'),
      readSetting: (name, fallback) => this.setting<unknown>(name, fallback),
      changeOverrides: (sets, unsets) => this.changeOverrides(sets, unsets),
      clearOverrides: () => this.clearOverrides(),
      switchProfile: (spec) => this.switchProfile(spec),
      activeProfile: () => this.profile?.spec,
      profileNames: () => {
        const all = this.setting<unknown>('settingsProfiles', {});
        return isPlainObject(all) ? Object.keys(all).filter((n) => n && isPlainObject(all[n])).slice(0, 500) : [];
      },
      checkOverrides: (sets, unsets) => {
        const r = this.overridesWith(sets, unsets);
        return r.ok ? { ok: true } : r;
      },
      issueChallenge: () => this.challenges.issue(),
      takeChallenge: (c) => this.challenges.take(c),
      verifyMac: (kind, message, mac) => this.verifyMac(kind, message, mac),
      saveSettings: (changes, scope) => this.saveSettings(changes, scope),
      followSavedProfile: () => {
        this.startProfile = this.profile;
        this.scheduleCheckpoint();
      },
    };
  }

  // ---- signed saves (§9.1) ------------------------------------------------

  /** A MAC from the CLI: token ones are checked here, local ones on the host's machine, which holds the secret. */
  private async verifyMac(kind: ProofKind, message: string, mac: string): Promise<MacCheck> {
    if (kind === 'local') {
      const v = this.platform.verifyLocalMac ? await this.platform.verifyLocalMac(message, mac) : undefined;
      return v === undefined ? 'noLocalSecret' : v ? 'ok' : 'wrongMac';
    }
    if (!this.ctlToken) return 'noToken';
    if (!this.loggedHmac) {
      this.loggedHmac = true;
      this.host.log.info(`Session ${this.number}: token MACs are checked with ${hmacImplementation() === 'webcrypto' ? 'Web Crypto' : "the terminal's own HMAC-SHA256 (no Web Crypto here)"}`);
    }
    return (await macMatches(new TextEncoder().encode(this.ctlToken), message, mac)) ? 'ok' : 'wrongMac';
  }

  /** Saves settings through the host (VS Code's settings, or settings.json), one key at a time. */
  private async saveSettings(changes: SettingChange[], scope: PersistScope): Promise<SaveResult> {
    const update = this.platform.updateSetting;
    if (!update) return { ok: false, error: 'noPersist', message: 'this terminal cannot save settings' };
    let last: SaveResult = { ok: false, error: 'noPersist', message: 'nothing to save' };
    for (const c of changes) {
      try {
        last = await update.call(this.platform, c.key, c.change, scope);
      } catch (e) {
        last = { ok: false, error: 'badSettingsFile', message: sanitize((e as Error).message) };
      }
      if (!last.ok) return last;
    }
    if (last.ok) this.host.log.info(`Session ${this.number}: saved ${changes.map((c) => c.key).join(', ')} to the ${last.scope === 'file' ? 'settings file' : `${last.scope} settings`}`);
    return last;
  }

  // ---- session information (§5.3) -----------------------------------------

  private setRemoteHost(value: string | undefined): void {
    const r = parseRemoteHost(value);
    if (r === undefined) return;
    this.remoteHost = r === 'clear' ? undefined : r;
    this.scheduleCheckpoint();
  }

  private setUserVar(value: string | undefined): void {
    const v = parseUserVar(value);
    if (v.kind === 'invalid') return;
    if (v.kind === 'tooLarge') {
      this.host.log.warn(`Session ${this.number}: SetUserVar ${JSON.stringify(v.name)} refused: ${v.bytes} bytes is over ${MAX_USER_VAR_BYTES}`);
      return;
    }
    if (!this.userVars.has(v.name) && this.userVars.size >= MAX_USER_VARS) {
      this.host.log.warn(`Session ${this.number}: SetUserVar ${JSON.stringify(v.name)} refused: ${MAX_USER_VARS} variables already`);
      return;
    }
    const changed = this.userVars.get(v.name) !== v.value;
    this.userVars.set(v.name, v.value);
    if (!changed) return;
    this.scheduleCheckpoint();
    try {
      this.host.onUserVar?.(this, v.name, v.value);
    } catch (e) {
      this.host.log.error(`Session ${this.number}: onUserVar: ${(e as Error).message}`);
    }
  }

  /** This tab's user variables (a copy). */
  get userVariables(): Record<string, string> {
    return Object.fromEntries(this.userVars);
  }

  /** Where the shell says it runs (RemoteHost), if it said. */
  get remote(): RemoteHost | undefined {
    return this.remoteHost && { ...this.remoteHost };
  }

  /** Takes RemoteHost and the user variables back from a checkpoint (checked again). */
  private restoreSession1337(meta: SessionInfo['meta']): void {
    this.remoteHost = undefined;
    this.userVars = new Map();
    const rh = meta?.remoteHost as Partial<RemoteHost> | undefined;
    if (rh && typeof rh.host === 'string') {
      const r = parseRemoteHost(`${typeof rh.user === 'string' && rh.user ? `${rh.user}@` : ''}${rh.host}`);
      if (r && r !== 'clear') this.remoteHost = r;
    }
    const uv = meta?.userVars;
    if (uv && typeof uv === 'object' && !Array.isArray(uv)) {
      for (const [k, v] of Object.entries(uv as Record<string, unknown>)) {
        if (this.userVars.size >= MAX_USER_VARS) break;
        if (typeof v !== 'string' || k.length > 128 || /[\u0000-\u001f\u007f]/.test(k) || new TextEncoder().encode(v).length > MAX_USER_VAR_BYTES) continue;
        this.userVars.set(k, v);
      }
    }
  }

  /**
   * SetMark: the cursor's line joins Scroll to Previous/Next Command, as a
   * prompt-style mark (OSC 133;A). Command navigation reads only OSC 133 row
   * flags, so this is the §14.6 fallback; libghostty-vt's tracked references
   * are not used. The bytes reach both engines at this point of the stream;
   * the semantic-prompt event they cause is not the program's. Only A is
   * written: a following C (command output) would clear the row's mark.
   * In the middle of a line the cursor goes to column 0 for the mark and
   * back (A would otherwise start a new line).
   * What follows counts as prompt text until the program's next 133;C or
   * 133;A. Not on the alternate screen (it has no scrollback to navigate).
   */
  private setMark(): void {
    const e = this.engine;
    if (!e || e.term.altScreen) return;
    const x = e.term.cursorX;
    // 133;A at a column other than 0 first moves to a new line. Go to column 0
    // and back instead, so the program's text stays on the marked line. (At
    // the last column a wrap may be pending, which the way back would lose:
    // there the new line is taken.)
    const inLine = x > 0 && x < e.term.cols - 1;
    this.muteSemantic = true;
    try {
      e.injectNow(inLine ? `\r\x1b]133;A\x1b\\\x1b[${x + 1}G` : '\x1b]133;A\x1b\\');
    } finally {
      this.muteSemantic = false;
    }
  }

  // ---- annotations (§5.6) ----------------------------------------------------
  // What happens to one, decided here (PLAN §14.7, step 9):
  //  - scrolling into history, a resize (reflow) and scrollback it is in being
  //    cut: it follows its text, and is dropped when its row is trimmed or
  //    erased (RIS, `CSI 3 J` for a row in history). Erasing the cells with
  //    `CSI 2 J` or `CSI K` leaves it: it marks whatever is printed there next.
  //  - RIS: all are dropped (libghostty-vt empties every tracked reference).
  //  - the alternate screen: none is made there, and the page draws none while
  //    it shows (tracked references mean nothing there).
  //  - a window reload or a claim: lost. Tracked references are in neither the
  //    snapshot nor the checkpoint. A webview made for a running session (a
  //    hidden tab without retainContextWhenHidden) gets them again.

  /**
   * AddAnnotation and AddHiddenAnnotation: marks the run of cells and keeps the
   * note for the page to show when the pointer is over it. AddAnnotation also
   * shows the message once. Nothing is made for a note with no text, a place
   * outside the screen, or on the alternate screen.
   */
  private addAnnotation(value: string | undefined, hidden: boolean): void {
    const e = this.engine;
    const set = this.annotations;
    if (!e || !set || e.term.altScreen) return;
    const req = parseAnnotation(value);
    if (!req) return;
    const term = e.term;
    const cols = term.cols;
    const rows = term.rows;
    let col: number;
    let row: number;
    if (req.x !== undefined && req.y !== undefined) {
      col = req.x - 1;
      row = req.y - 1;
      if (col >= cols || row >= rows) return;
    } else {
      col = Math.min(term.cursorX, cols - 1);
      row = Math.min(term.cursorY, rows - 1);
    }
    // No length: to the end of the line, so text printed after the sequence is marked.
    const length = Math.min(MAX_ANNOTATION_CELLS, req.length ?? cols - col);
    const ref = TrackedRef.track(term, 'active', { x: col, y: row });
    if (!ref) return;
    const id = ++this.nextAnnotationId;
    const remove = [...set.prune(), ...set.add(ref, { id, col, length, text: req.text, hidden })];
    this.postAnnotations({ type: 'annotations', add: [{ id, fromBottom: rows - 1 - row, col, length, text: req.text, hidden }], ...(remove.length ? { remove } : {}) });
    if (!hidden) this.showAnnotationMessage(req.text);
  }

  /** To the page's mirror, if it has one: ordered with the output, so it means the same row there. */
  private postAnnotations(msg: Extract<HostToWebview, { type: 'annotations' }>): void {
    if (this.webviewReady && this.attached) this.view.post(msg);
  }

  /** A new mirror starts without annotations: tells it where the ones the host engine has are now. */
  private resendAnnotations(): void {
    const e = this.engine;
    const set = this.annotations;
    if (!e || !set || e.term.altScreen) return;
    set.prune();
    const total = e.term.scrollbar.total;
    const add: AnnotationItem[] = set.placed().map((a) => ({ id: a.id, fromBottom: total - 1 - a.y, col: a.col, length: a.length, text: a.text, hidden: a.hidden }));
    if (add.length) this.post({ type: 'annotations', add });
  }

  /**
   * The message of AddAnnotation, as the tab's notices are shown, unless
   * notifications are off. At most one a second, so a program cannot fill the
   * window with them.
   */
  private showAnnotationMessage(text: string): void {
    if (this.setting<string>('notifications', 'unfocused') === 'off') return;
    const now = Date.now();
    if (now - this.lastAnnotationMessage < ANNOTATION_MESSAGE_INTERVAL_MS) return;
    this.lastAnnotationMessage = now;
    void this.platform.showMessage('info', `${this.title}: ${text}`, {});
  }

  // ---- attention (§5.4) --------------------------------------------------

  /**
   * RequestAttention. `yes` and `once` mark the tab until it is focused (or
   * `no`), and ask the window for attention: critical for `yes`,
   * informational for `once` and `fireworks`. Nothing happens when the tab
   * is already in front with the window focused. VS Code has no API to flash
   * the window, so there a message is shown as `codeGty.notifications` allows.
   */
  private requestAttention(a: AttentionRequest): void {
    if (a === 'no') {
      this.clearAttention(true);
      return;
    }
    if (this.view.active && this.platform.windowFocused()) return;
    if (!this.attention) {
      this.attention = true;
      this.updateTitle();
      if (this.wantsNotification()) {
        void this.platform.showMessage('info', `${this.title}: needs your attention`, {}, { title: 'Show Terminal' }).then((c) => {
          if (c) this.view.reveal();
        });
      }
    }
    this.platform.requestAttention?.(a === 'yes' ? 'critical' : 'informational');
  }

  /** The tab was focused, or RequestAttention=no. */
  private clearAttention(explicit = false): void {
    if (!this.attention) {
      if (explicit) this.platform.requestAttention?.('none');
      return;
    }
    this.attention = false;
    this.updateTitle();
    this.platform.requestAttention?.('none');
  }

  // ---- how the tab looks (§5.2, §5.7) ------------------------------------

  /** The cursor as the engine has it now: the shape (hollow counts as a block) and whether it blinks. */
  private currentCursor(): { shape: CursorShape; blinking: boolean } {
    const e = this.engine;
    if (!e) return { shape: 'block', blinking: false };
    const rs = new RenderState(e.vt);
    try {
      rs.update(e.term);
      const c = rs.cursor();
      return { shape: c.style === 'hollow' ? 'block' : c.style, blinking: c.blinking };
    } finally {
      rs.dispose();
    }
  }

  /** `CursorShape`: DECSCUSR, blinking when `cursorBlinking` is on. */
  private cursorShape(shape: CursorShape | undefined): void {
    if (shape) this.engine?.injectNow(decscusr(shape, this.config().cursorBlink));
  }

  private currentPalette(): number[] {
    return this.engine?.term.palette() ?? [];
  }

  /** Sets overrides together: all are checked first, and nothing changes if one is refused. */
  changeOverrides(pairs: [string, unknown][], unset: string[] = []): Result<object> {
    const r = this.overridesWith(pairs, unset);
    if (!r.ok) return r;
    this.overrides = r.overrides;
    this.settingsChanged();
    return { ok: true };
  }

  /** The overrides after these changes (a new object), or why not; nothing changes. */
  private overridesWith(pairs: [string, unknown][], unset: string[] = []): Result<{ overrides: Settings }> {
    let next = this.overrides;
    for (const [name, value] of pairs) {
      const r = setOverride(next, name, value);
      if (!r.ok) return r;
      next = r.overrides;
    }
    for (const name of unset) {
      const r = unsetOverride(next, name);
      if (!r.ok) return r;
      next = r.overrides;
    }
    return { ok: true, overrides: next };
  }

  /** The same for sequences: a refusal is only logged. */
  private applyOverrides(pairs: [string, unknown][], unset: string[] = []): boolean {
    const r = this.changeOverrides(pairs, unset);
    if (!r.ok) this.host.log.warn(`Session ${this.number}: ${r.message}`);
    return r.ok;
  }

  /** `SetColors=<key>=<value>`. */
  private setColors(value: string | undefined): void {
    const sc = parseSetColors(value);
    const e = this.engine;
    if (!sc || !e) return;
    const rgb = (c: ColorValue) => resolveColor(c, this.currentPalette());
    switch (sc.kind) {
      case 'dynamic': {
        const c = rgb(sc.color);
        if (c !== undefined) e.injectNow(dynamicColor(sc.code, c));
        break;
      }
      case 'palette': {
        const c = rgb(sc.color);
        if (c !== undefined) e.injectNow(paletteColor(sc.index, c));
        break;
      }
      case 'override': {
        const c = rgb(sc.color);
        if (c !== undefined) this.applyOverrides([[`colors.${sc.name}`, hexColor(c)]]);
        break;
      }
      case 'preset':
        this.applyPreset(sc.name);
        break;
      case 'tab': {
        const c = sc.color ? rgb(sc.color) : undefined;
        if (!sc.color || c !== undefined) this.setTabColor(c === undefined ? undefined : hexColor(c));
        break;
      }
      case 'ignored':
        break;
    }
  }

  /**
   * `SetColors=preset=<name>`: the colours of `codeGty.settingsProfiles[<name>]`,
   * as this tab's overrides, colour by colour. Only a name in the setting is
   * looked up (never a file); an unknown name does nothing.
   */
  private applyPreset(name: string): void {
    const profiles = this.setting<unknown>('settingsProfiles', {});
    if (typeof profiles !== 'object' || profiles === null || !Object.prototype.hasOwnProperty.call(profiles, name)) return;
    const colors = presetValues((profiles as Record<string, unknown>)[name]).values['codeGty.colors'];
    if (typeof colors !== 'object' || colors === null) return;
    this.applyOverrides(Object.entries(colors).map(([k, v]) => [`colors.${k}`, v]));
  }

  private tabColor: string | undefined;

  /** The tab's colour dot (VS Code); not kept in the checkpoint. */
  private setTabColor(color: string | undefined): void {
    this.tabColor = color;
    this.platform.setTabColor(this.view, color);
  }

  /** OSC 50: the font (xterm) and the cursor (Konsole). The query is answered by the engine. */
  private osc50(cmd: Exclude<Osc50Command, { kind: 'query' }>): void {
    switch (cmd.kind) {
      case 'font':
        this.applyOverrides([...(cmd.family ? [['font', cmd.family] as [string, unknown]] : []), ...(cmd.size !== undefined ? [['size', cmd.size] as [string, unknown]] : [])]);
        break;
      case 'step': {
        const size = Math.min(LIMITS.fontSize[1], Math.max(LIMITS.fontSize[0], this.config().fontSize + cmd.delta));
        this.applyOverrides([['size', size]]);
        break;
      }
      case 'default':
        this.applyOverrides([], ['font', 'size']);
        break;
      case 'entry': {
        const family = BUNDLED_FAMILIES[cmd.index - 1];
        if (family) this.applyOverrides([['font', `'${family}', monospace`]]);
        break;
      }
      case 'konsole':
        for (const { key, value } of cmd.settings) this.konsole(key, value);
        break;
      case 'invalid':
        break;
    }
  }

  private konsoleCursorColor: number | undefined;

  private konsole(key: string, value: string): void {
    const e = this.engine;
    if (!e) return;
    switch (key) {
      case 'CursorShape':
        this.cursorShape(parseCursorShape(value));
        break;
      case 'BlinkingCursorEnabled':
        if (value === '0' || value === '1') e.injectNow(decscusr(this.currentCursor().shape, value === '1'));
        break;
      case 'CustomCursorColor': {
        const c = parseColorValue(value);
        if (!c || !('rgb' in c)) return;
        this.konsoleCursorColor = c.rgb;
        e.injectNow(dynamicColor(12, c.rgb));
        break;
      }
      case 'UseCustomCursorColor':
        if (value === '0') e.injectNow(RESET_CURSOR_COLOR);
        else if (value === '1' && this.konsoleCursorColor !== undefined) e.injectNow(dynamicColor(12, this.konsoleCursorColor));
        break;
      default:
        break; // AnimatingCursorEnabled
    }
  }

  // ---- settings layers (PLAN-osc1337-osc50-control §4.1) -----------------

  /** The tab's settings profile spec; undefined when it has none. */
  get settingsProfile(): string | undefined {
    return this.profile?.spec;
  }

  /** The tab's overrides, by full key (a copy). */
  get settingsOverrides(): Settings {
    return { ...this.overrides };
  }

  /** Changes one setting for this tab only: a §4.2 key, short or full, or `colors.<name>`. */
  setOverride(name: string, value: unknown): Result<object> {
    const r = setOverride(this.overrides, name, value);
    if (!r.ok) return r;
    this.overrides = r.overrides;
    this.settingsChanged();
    return { ok: true };
  }

  /** Removes one of this tab's overrides (or one colour of `colors`). */
  unsetOverride(name: string): Result<object> {
    const r = unsetOverride(this.overrides, name);
    if (!r.ok) return r;
    this.overrides = r.overrides;
    this.settingsChanged();
    return { ok: true };
  }

  /** Removes all of this tab's overrides. */
  clearOverrides(): void {
    this.overrides = {};
    this.settingsChanged();
  }

  /**
   * Switches this tab's settings profile (`''`: back to settings). The
   * overrides for keys the new profile sets go; the others stay. An
   * unknown or unreadable profile changes nothing.
   */
  switchProfile(spec: string): Promise<ProfileResult> {
    const epoch = this.profileEpoch;
    const run = this.profileQueue.then(async (): Promise<ProfileResult> => {
      const r = await this.resolveProfile(spec);
      // A reset while the file was being read wins.
      if (r.ok && epoch === this.profileEpoch) {
        this.overrides = overridesAfterProfileSwitch(this.overrides, r.values);
        this.profile = spec ? { spec, values: r.values } : undefined;
        this.profileVersion++;
        this.settingsChanged();
      }
      return r;
    });
    this.profileQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * OSC 1337 SetProfile (§6.3). Any output can send it, so a failure is only
   * logged: never a reply, and never the file's contents (§9).
   */
  private async setProfileFromSequence(spec: string): Promise<void> {
    try {
      const r = await this.switchProfile(spec);
      if (!r.ok) this.host.log.info(`Session ${this.number}: SetProfile ${JSON.stringify(sanitize(spec, 80))} ignored: ${r.error}: ${sanitize(r.message, 200)}`);
    } catch (e) {
      this.host.log.error(`Session ${this.number}: SetProfile: ${(e as Error).message}`);
    }
  }

  private resolveProfile(spec: string): Promise<ProfileResult> {
    return resolveProfileSpec(spec, { profiles: this.setting<unknown>('settingsProfiles', {}), readText: this.platform.readText && ((path) => this.platform.readText!(path)) });
  }

  /** The Switch Settings Profile quick pick: the defined names, None and From File…. */
  profileChoices(): ProfilePick[] {
    return profilePicks(this.setting<unknown>('settingsProfiles', {}), this.profile?.spec);
  }

  /**
   * The settings changed (VS Code's event, §4.1): a profile from
   * `codeGty.settingsProfiles` or `SETTINGS_PATH:` is resolved again, but not
   * a `SETTINGS_INLINE:` snapshot. A tab that has switched keeps its own
   * profile; one that has not (its profile is the one it started with)
   * follows `codeGty.settingsProfile`. A profile that cannot be resolved any
   * more keeps what it had. Resolves when the tab is up to date.
   */
  async settingsReloaded(): Promise<void> {
    this.pushConfig();
    const version = this.profileVersion;
    const following = sameProfile(this.profile, this.startProfile);
    const wanted = this.setting<unknown>('settingsProfile', '');
    // What the tab started with, and what it shows now.
    let start = this.startProfile;
    if (following && typeof wanted === 'string') {
      if (!wanted) start = undefined;
      else if (wanted !== start?.spec || !isInlineSpec(wanted)) start = (await this.fresh(wanted, 'codeGty.settingsProfile')) ?? start;
    } else if (start && !isInlineSpec(start.spec)) {
      start = (await this.fresh(start.spec)) ?? start;
    }
    let profile = following ? start : this.profile;
    if (!following && profile && !isInlineSpec(profile.spec)) profile = (await this.fresh(profile.spec)) ?? profile;
    if (version !== this.profileVersion) return;
    if (sameProfile(profile, this.profile) && sameProfile(start, this.startProfile)) return;
    // A different spec is a switch, which removes the overrides it sets; edited contents are not.
    if (profile && profile.spec !== this.profile?.spec) this.overrides = overridesAfterProfileSwitch(this.overrides, profile.values);
    this.profile = profile;
    this.startProfile = start;
    this.settingsChanged();
  }

  /** A spec resolved again; undefined (with a warning) when it cannot be. */
  private async fresh(spec: string, what = 'settings profile'): Promise<ActiveProfile | undefined> {
    const r = await this.resolveProfile(spec);
    if (r.ok) return { spec, values: r.values };
    this.host.log.warn(`Session ${this.number}: ${what} ${JSON.stringify(sanitize(spec, 80))}: ${r.error}: ${sanitize(r.message, 200)}`);
    return undefined;
  }

  /** A new session starts with `codeGty.settingsProfile`, and RIS comes back to it. */
  private async startSettingsProfile(): Promise<void> {
    const spec = this.setting<unknown>('settingsProfile', '');
    if (typeof spec !== 'string' || !spec) return;
    const r = await this.resolveProfile(spec);
    if (!r.ok) {
      this.host.log.warn(`codeGty.settingsProfile ${JSON.stringify(spec)}: ${r.message}`);
      return;
    }
    this.startProfile = { spec, values: r.values };
    this.profile = this.startProfile;
  }

  /** Back to the start profile with no overrides. True if that changed anything. */
  private restoreStartSettings(): boolean {
    this.profileEpoch++;
    this.profileVersion++;
    if (!Object.keys(this.overrides).length && sameProfile(this.profile, this.startProfile)) return false;
    this.overrides = {};
    this.profile = this.startProfile;
    return true;
  }

  /**
   * RIS: no overrides, and the profile the tab started with. Called from the
   * engine's `reset` effect, which RIS fires and DECSTR does not.
   */
  private resetSettings(): void {
    // This runs inside the engine's write: apply the config once it returns.
    if (this.restoreStartSettings()) queueMicrotask(() => this.settingsChanged());
  }

  /**
   * **Reset Terminal Settings**: the same as RIS for the tab's settings, with
   * no reset of the screen (D-5-1).
   */
  resetTerminalSettings(): void {
    if (this.restoreStartSettings()) this.settingsChanged();
  }

  /** Takes the settings layers back from a checkpoint. True if there were any. */
  private restoreSettings(meta: SessionInfo['meta']): boolean {
    this.overrides = profileValues(meta?.overrides).values;
    this.profile = restoreProfile(meta?.profile);
    this.startProfile = restoreProfile(meta?.startProfile);
    return !!this.profile || Object.keys(this.overrides).length > 0;
  }

  private settingsChanged(): void {
    this.pushConfig();
    this.scheduleCheckpoint();
    this.announceProfile();
  }

  /** Tells the title and the host when the tab's profile spec is not the one they last saw. */
  private announceProfile(): void {
    const spec = this.profile?.spec;
    if (spec === this.announcedProfile) return;
    this.announcedProfile = spec;
    this.updateTitle();
    try {
      this.host.onProfileChanged?.(this, spec);
    } catch (e) {
      this.host.log.error(`Session ${this.number}: onProfileChanged: ${(e as Error).message}`);
    }
  }

  // ---- actions -----------------------------------------------------------

  /** Pastes through the host engine, which applies bracketed paste and Kitty paste events. */
  async paste(text: string): Promise<void> {
    const e = this.engine;
    if (!text || !e || !this.spawned || this.exited) return;
    const warn = this.platform.terminalSetting<string | boolean>('enableMultiLinePasteWarning', 'auto');
    const confirm = async () => {
      const lines = text.split(/\r?\n/).length;
      const choice = await this.platform.showMessage(
        'warning',
        lines > 1 ? `Paste ${lines} lines into the terminal?` : 'The text could run commands in the terminal. Paste it?',
        { modal: true },
        { title: 'Paste' },
      );
      return choice?.title === 'Paste';
    };
    if (warn === 'never' || warn === false) {
      e.paste(text, true);
    } else if ((warn === 'always' || warn === true) && isMultiline(text)) {
      if (await confirm()) e.paste(text, true);
    } else if (e.paste(text, false) === 'rejected') {
      // 'auto': the engine refuses text that could inject commands given the
      // program's paste mode, e.g. a newline without bracketed paste.
      if (await confirm()) e.paste(text, true);
    }
    this.post({ type: 'focus' });
  }

  sendText(text: string, addNewLine = true): void {
    if (!this.spawned || this.exited) return;
    this.sidecarClient?.input(this.sessionId, encoder.encode(addNewLine ? `${text}\r` : text));
  }

  clear(): void {
    this.engine?.clear();
  }

  /** Recent output as plain text, from the host engine. */
  recentOutput(lines = 500): Promise<string> {
    return Promise.resolve(this.engine?.text(lines) ?? '');
  }

  screenText(): string {
    return this.engine?.screenText() ?? '';
  }

  lastCommandOutput(): string | undefined {
    return this.engine?.lastCommandOutput();
  }

  rename(name: string | undefined): void {
    this.renamed = name || undefined;
    this.updateTitle();
    this.persist();
  }

  /** Asks the sidecar for the current foreground process (fresh, not polled). */
  refreshProcess(): Promise<void> {
    if (!this.spawned || this.exited || this.platform.os === 'windows') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 500);
      this.processWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.sidecarClient?.queryProcess(this.sessionId);
    });
  }

  kill(): void {
    this.challenges.dispose();
    this.killedByUser = true;
    if (this.spawned && !this.exited) this.sidecarClient?.kill(this.sessionId);
    this.exited = true;
    this.endProgress();
    this.resolvePid();
  }

  /** The title the view shows: the tab's title, and its settings profile while one is active (§6.3). */
  private get viewTitle(): string {
    const label = this.profile ? profileLabel(this.profile.spec) : '';
    return label ? `${this.title} \u2014 ${label}` : this.title;
  }

  private updateTitle(): void {
    this.view.title = this.viewTitle;
  }

  private persist(): void {
    const state: PersistedState = {
      cwd: this.cwd,
      title: this.title,
      renamed: this.renamed,
      // Lets the restored tab reclaim its session after a reload.
      sessionId: this.spawned && this.sidecarClient?.persistent && !this.exited ? this.sessionId : undefined,
    };
    this.post({ type: 'persist', state });
    if (state.sessionId !== undefined) this.host.onSessionKept?.(this);
  }

  private resolvePid(): void {
    for (const w of this.pidWaiters.splice(0)) w(this.shellPid);
  }

  private disposeEngine(): void {
    this.annotations?.dispose();
    this.annotations = undefined;
    this.engine?.dispose();
    this.engine = undefined;
  }

  private async onPanelDisposed(): Promise<void> {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.webviewReady = false;
    this.detachWebview();
    clearTimeout(this.checkpointTimer);
    if (this.sidecarClient?.persistent && !this.exited && this.spawned) {
      // A window that is closing or reloading disposes its panels too; its
      // sessions must live on. If this extension host is shutting down, it
      // is gone before the timer fires.
      await new Promise((r) => setTimeout(r, 250));
      if (this.host.shuttingDown) {
        this.checkpointNow();
        this.sidecarClient.forget(this.sessionId);
        this.disposeEngine();
        this.host.onSessionClosed(this);
        return;
      }
    }
    if (!this.exited && this.spawned) {
      // A webview tab cannot veto its own closing, so confirm afterwards and
      // offer to bring the tab back with its session intact.
      await this.refreshProcess();
      const confirm = this.platform.terminalSetting<string>('confirmOnKill', 'editor');
      const ask = confirm === 'always' || confirm === 'editor';
      // When the sidecar cannot tell, shell integration can: the engine knows
      // whether the cursor sits at a prompt.
      const running = this.busy === true || (this.busy === undefined && this.sawPrompt && !(this.engine?.cursorAtPrompt ?? true));
      if (ask && running) {
        const what = this.processName ? `"${this.processName}"` : 'A process';
        const choice = await this.platform.showMessage('warning', `${what} is still running in ${this.title}. Terminate it?`, { modal: true }, { title: 'Terminate' }, { title: 'Keep Running' });
        if (choice?.title !== 'Terminate') {
          this.host.reopen(this);
          return;
        }
      }
      this.kill();
    } else if (this.exited && this.spawned && !this.movedAway && this.sidecarClient?.persistent) {
      // The daemon keeps an exited session's status for the next window;
      // this tab has shown it, so let the daemon drop it.
      this.sidecarClient.kill(this.sessionId);
    }
    this.disposeEngine();
    this.challenges.dispose();
    this.status.clear();
    // Close first: the status bar update looks at the remaining panels.
    this.host.onSessionClosed(this);
    this.host.onStatusChanged(this);
  }
}
