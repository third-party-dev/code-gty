// A real tab without a window: core/session.ts (the session code every UI
// runs) on a real gty-sidecar, with a page that only acknowledges output and
// reports fixed metrics. What the session writes to the PTY (replies) is
// recorded. Shared by the conformance tests; not a test file itself.

import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWebviewConfig } from '../../src/core/config';
import type { CreateOptions, SessionHost } from '../../src/core/session';
import { TerminalSession } from '../../src/core/session';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import type { HostToWebview } from '../../src/shared/messages';
import { readTextFile } from '../../src/readText';
import { SidecarClient } from '../../src/sidecar';

export const BIN =
  process.env.GTY_SIDECAR ??
  [join(__dirname, '../../../sidecar/target/debug/gty-sidecar'), join(__dirname, '../../../sidecar/target/release/gty-sidecar')].find(existsSync);
export const REPO_ROOT = join(__dirname, '..', '..', '..');
export const ENV = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: tmpdir(), TERM: 'xterm-256color', LANG: 'C.UTF-8' };

const vtModule = new WebAssembly.Module(readFileSync(process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm')));

/** The page: shows nothing, acknowledges every output message at once. */
class AckingView implements TerminalView {
  active = true;
  visible = true;
  title = '';
  closed = false;
  /** Everything the session posted to the page. */
  posts: HostToWebview[] = [];
  private onMsg: ((raw: unknown) => void) | undefined;
  post(msg: HostToWebview): void {
    this.posts.push(msg);
    if (msg.type === 'output' && msg.ack) queueMicrotask(() => this.send({ type: 'ack', bytes: msg.data.length }));
  }
  reveal(): void {}
  dispose(): void {
    this.closed = true;
  }
  onMessage(fn: (raw: unknown) => void): Disposable {
    this.onMsg = fn;
    return { dispose: () => undefined };
  }
  onViewState(): Disposable {
    return { dispose: () => undefined };
  }
  onDispose(): Disposable {
    return { dispose: () => undefined };
  }
  send(msg: unknown): void {
    this.onMsg?.(msg);
  }
}

export interface RealSessionOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Settings by full key, e.g. `codeGty.osc52`. */
  settings?: Record<string, unknown>;
  create?: CreateOptions;
  /** Whether the window has focus (default true) and what it calls this machine. */
  windowFocused?: boolean;
  hostname?: string;
  cols?: number;
  rows?: number;
  /** What the page reports in `resize`: cells in device pixels, and its pixel ratio. */
  metrics: { cellWidth: number; cellHeight: number; dpr: number };
  /**
   * Signed saves (PLAN-osc1337-osc50-control §9.1): `token` gives the shell
   * the session's GTY_CTL_TOKEN as env.ts does; the platform saves and checks
   * local MACs with these. None: as before, nothing can be saved.
   */
  /** Which button a shown message gets pressed (by title); none: dismissed. */
  press?: string;
  /** Files the platform was asked to save (PLAN §5.5); without this the platform has no saveFile. */
  saved?: { name: string; bytes: Uint8Array }[];
  sign?: { token?: boolean; updateSetting?: Platform['updateSetting']; verifyLocalMac?: Platform['verifyLocalMac'] };
}

export interface RealSession {
  session: TerminalSession;
  client: SidecarClient;
  /** Everything the session wrote to the PTY, one entry per write, as latin1 text. */
  inputs: string[];
  /** Everything the PTY gave the session (what the programs wrote), one entry per read, as latin1 text. */
  outputs: string[];
  /** The GTY_CTL_TOKEN the session made for its shell. */
  token(): string | undefined;
  errors: string[];
  /** What the session posted to the page (config, output, ...), in order. */
  posts: HostToWebview[];
  /** The colours it asked the platform to give the tab (undefined: the usual icon), in order. */
  tabColors: (string | undefined)[];
  /** The platform's side: clipboard writes, messages shown, window attention requests, links opened, user variable events, warnings logged. */
  clipboard: string[];
  messages: string[];
  attention: string[];
  links: { kind: string; text: string }[];
  userVars: { name: string; value: string }[];
  logs: string[];
  /** The tab: whether it is in front (the test may change it). */
  view: { active: boolean; title: string; send(msg: unknown): void };
  dispose(): void;
}

export async function startRealSession(o: RealSessionOptions): Promise<RealSession> {
  const settings = o.settings ?? {};
  const read = (section: string, key: string) => settings[`${section}.${key}`];
  const errors: string[] = [];
  const logs: string[] = [];
  const clipboard: string[] = [];
  const messages: string[] = [];
  const attention: string[] = [];
  const links: { kind: string; text: string }[] = [];
  const userVars: { name: string; value: string }[] = [];
  const log = { info: () => undefined, warn: (m: string) => void logs.push(m), error: (m: string) => void errors.push(m) };
  const client = new SidecarClient(BIN!);
  await client.start();
  const inputs: string[] = [];
  const tabColors: (string | undefined)[] = [];
  const input = client.input.bind(client);
  client.input = (id: number, d: Uint8Array | string) => {
    inputs.push(typeof d === 'string' ? d : Buffer.from(d).toString('latin1'));
    input(id, d);
  };
  const platform: Platform = {
    os: 'linux',
    setting: <T>(key: string, fallback: T) => (read('codeGty', key) ?? fallback) as T,
    terminalSetting: <T>(key: string, fallback: T) => (read('terminal.integrated', key) ?? fallback) as T,
    webviewConfig: (layers) => buildWebviewConfig(read, 'linux', layers),
    workspaceName: undefined,
    log,
    clipboard: { readText: async () => '', writeText: async (t) => void clipboard.push(t) },
    windowFocused: () => o.windowFocused ?? true,
    colorScheme: () => 'dark',
    showMessage: <T extends MessageItem>(_level: 'info' | 'warning', text: string, _options: { modal?: boolean }, ...items: T[]) => {
      messages.push(text);
      return Promise.resolve<T | undefined>(items.find((i) => i.title === o.press));
    },
    progress: () => ({ report: () => undefined, done: () => undefined }),
    openLink: async (kind, text) => void links.push({ kind, text }),
    hostname: () => o.hostname,
    // As VS Code reads settings profile files.
    readText: readTextFile,
    requestAttention: (kind) => void attention.push(kind),
    setTabColor: (_view, color) => void tabColors.push(color),
    ...(o.saved ? { saveFile: async (name: string, bytes: Uint8Array) => (o.saved!.push({ name, bytes }), `/downloads/${name}`) } : {}),
    updateSetting: o.sign?.updateSetting,
    verifyLocalMac: o.sign?.verifyLocalMac,
  };
  let token: string | undefined;
  const host: SessionHost = {
    platform,
    extensionVersion: 'conformance',
    log,
    sidecar: async () => client,
    vtModule: () => vtModule,
    planLaunch: (_cwd, _opts, ctl) => {
      token = ctl?.token;
      const env: Record<string, string> = { ...(o.env ?? ENV) };
      if (o.sign?.token && token) env.GTY_CTL_TOKEN = token;
      return { shell: { command: o.command, args: o.args }, env, cwd: o.cwd, shellIntegration: false };
    },
    onSessionFocused: () => undefined,
    onSessionClosed: () => undefined,
    onSequence: () => undefined,
    onStatusChanged: () => undefined,
    onUserVar: (_s, name, value) => void userVars.push({ name, value }),
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new AckingView();
  const session = new TerminalSession(host, view, 1, o.create ?? {}, false);
  const outputs: string[] = [];
  const onOutput = session.onOutput.bind(session);
  session.onOutput = (d: Uint8Array) => {
    outputs.push(Buffer.from(d).toString('latin1'));
    onOutput(d);
  };
  view.send({ type: 'ready' });
  view.send({ type: 'resize', cols: o.cols ?? 100, rows: o.rows ?? 40, ...o.metrics });
  return {
    session,
    client,
    inputs,
    outputs,
    token: () => token,
    errors,
    posts: view.posts,
    tabColors,
    clipboard,
    messages,
    attention,
    links,
    userVars,
    logs,
    view,
    dispose: () => {
      session.kill();
      client.dispose();
    },
  };
}

export async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
