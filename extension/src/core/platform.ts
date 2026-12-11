// What a terminal session needs from the program hosting it. The VS Code
// extension (src/session.ts) and the native app (native/) each implement
// these, so both run the same session code (core/session.ts) and behave the
// same. No `vscode` or Node imports.

import type { HostToWebview, WebviewConfig } from '../shared/messages';
import type { Platform as KeyPlatform } from '../shared/keys';
import type { CtlUi, PersistScope, SaveResult } from './ctl';
import type { SettingsLayers } from './control';

export interface Disposable {
  dispose(): void;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** A button in a message. */
export interface MessageItem {
  title: string;
}

/** The terminal page (a VS Code webview panel, or a tab in the native window). */
export interface TerminalView {
  readonly active: boolean;
  readonly visible: boolean;
  /** The tab title. */
  title: string;
  post(msg: HostToWebview): void;
  /** Shows the tab and gives it focus. */
  reveal(): void;
  /** Closes the tab. */
  dispose(): void;
  onMessage(fn: (raw: unknown) => void): Disposable;
  /** Called when the view becomes active or inactive, visible or hidden. */
  onViewState(fn: (state: { active: boolean; visible: boolean }) => void): Disposable;
  onDispose(fn: () => void): Disposable;
}

/** The shell to start, its environment and directory. */
export interface LaunchPlan {
  shell: { command: string; args: string[] };
  env: Record<string, string>;
  cwd: string;
  shellIntegration: boolean;
}

export interface Platform {
  /** The OS the shells run on. */
  readonly os: KeyPlatform;
  /** A `codeGty.*` setting. */
  setting<T>(key: string, fallback: T): T;
  /** A `terminal.integrated.*` setting (the native app has its own equivalents). */
  terminalSetting<T>(key: string, fallback: T): T;
  /**
   * Everything the terminal page needs to draw and handle keys. With
   * `layers`, a tab's settings profile and overrides come before the settings.
   */
  webviewConfig(layers?: SettingsLayers): WebviewConfig;
  readonly workspaceName: string | undefined;
  readonly log: Logger;
  readonly clipboard: { readText(): Promise<string>; writeText(text: string): Promise<void> };
  /** Whether the window has OS focus. */
  windowFocused(): boolean;
  colorScheme(): 'light' | 'dark';
  /** Shows a message; resolves with the button chosen, undefined when dismissed. */
  showMessage<T extends MessageItem>(level: 'info' | 'warning', text: string, options: { modal?: boolean }, ...items: T[]): Promise<T | undefined>;
  /** Shows that something is in progress (the status bar in VS Code) until `done`. */
  progress(title: string): { report(message: string): void; done(): void };
  openLink(kind: 'url' | 'file', text: string, cwd: string | undefined): Promise<void>;
  /**
   * OSC 1337 `SetColors=tab=`: shows a coloured dot as the tab's icon (`#rrggbb`),
   * or the usual icon again (undefined). Hosts with no tabs do nothing.
   */
  setTabColor(view: TerminalView, color: string | undefined): void;
  /**
   * The text of a settings profile file on the machine the shell runs on
   * (§6.2): an absolute path, a regular file of up to 1 MiB; throws why not.
   * Absent: file specs fail.
   */
  readText?(path: string): Promise<string>;
  /**
   * Saves a file a program offered (OSC 1337 `File=…;inline=0`, §5.5), after
   * the user chose Save…. VS Code opens its save dialog (on the machine the
   * extension host runs on); the native app saves to the Downloads folder
   * under a name not yet there; browser mode downloads it in the browser.
   * Resolves with where it went, or undefined if the user cancelled; throws
   * why it failed. Absent: downloads are off.
   */
  saveFile?(name: string, bytes: Uint8Array): Promise<string | undefined>;
  /**
   * The machine's hostname, for telling whether OSC 1337 `RemoteHost` is this
   * machine. Absent: nothing counts as this machine.
   */
  hostname?(): string | undefined;
  /**
   * OSC 1337 `RequestAttention`: asks the window to attract the user's
   * attention (critical until focused, informational once), or withdraws it
   * (`none`). Absent where the host has no such thing (VS Code).
   */
  requestAttention?(kind: 'critical' | 'informational' | 'none'): void;
  /** Which UI this is, for `Gty.Ctl` `hello` (§7). Absent: reported as `vscode`. */
  readonly ui?: CtlUi;
  /**
   * Where the user's settings set a full key (`codeGty.fontSize`): the VS Code
   * scope, or the settings file; undefined when it is not set, so the default
   * applies. For `Gty.Ctl` `get`'s layer. Absent: every value counts as set.
   */
  inspectSetting?(fullKey: string): 'user' | 'workspace' | 'file' | undefined;
  /**
   * Saves one setting (§4.3, `gty … --persist`): `change` gets the value
   * saved now in the scope written to and gives the new one (undefined
   * removes the key). `auto`: VS Code's scope the value comes from now
   * (workspace if set there, else user), or the native app's settings file.
   * Resolves once the new value is what `setting()` reads. Absent: nothing
   * can be saved (`noPersist`).
   */
  updateSetting?(fullKey: string, change: (current: unknown) => unknown, scope: PersistScope): Promise<SaveResult>;
  /**
   * Checks a MAC made with the local secret (`ctl-v1.key`, §9.1), on the
   * machine of the session's host, where the secret is: true or false, or
   * undefined when there is no secret to check with. Absent: local
   * signatures are never accepted.
   */
  verifyLocalMac?(message: string, mac: string): Promise<boolean | undefined>;
}
