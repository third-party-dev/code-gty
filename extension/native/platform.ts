// The native app as the session's platform: settings from the settings file
// (VS Code's keys), the clipboard and links through Rust, messages in the
// window.

import { buildWebviewConfig, SettingsSection } from '../src/core/config';
import type { MessageItem, Platform } from '../src/core/platform';
import type { Boot } from './boot';
import { request, send } from './ipc';
import { inBrowser } from './boot';
import { showMessage } from './ui';
import { encodeBase64 } from '../src/shared/base64';

/** Browser mode: the page's title blinks until the window is focused (there is no window to flag). */
let blink: { timer: ReturnType<typeof setInterval>; stop: () => void } | undefined;
const MARK = '\u25cf ';

function blinkTitle(on: boolean): void {
  if (!on) {
    blink?.stop();
    return;
  }
  if (blink) return;
  const strip = () => {
    if (document.title.startsWith(MARK)) document.title = document.title.slice(MARK.length);
  };
  // Toggles a marker in front of whatever the title is now, so a title that changes meanwhile is kept.
  const timer = setInterval(() => (document.title.startsWith(MARK) ? strip() : (document.title = MARK + document.title)), 800);
  const stop = () => {
    clearInterval(timer);
    window.removeEventListener('focus', stop);
    strip();
    blink = undefined;
  };
  window.addEventListener('focus', stop);
  blink = { timer, stop };
}

export function nativePlatform(boot: Boot): Platform {
  const read = (section: SettingsSection, key: string) => boot.settings[`${section}.${key}`];
  const log = (level: 'info' | 'warn' | 'error') => (message: string) => {
    console[level](message);
    send({ type: 'log', level, message });
  };
  return {
    os: boot.os,
    setting: <T>(key: string, fallback: T) => (read('codeGty', key) ?? fallback) as T,
    terminalSetting: <T>(key: string, fallback: T) => (read('terminal.integrated', key) ?? fallback) as T,
    webviewConfig: (layers) => buildWebviewConfig(read, boot.os, layers),
    workspaceName: undefined,
    log: { info: log('info'), warn: log('warn'), error: log('error') },
    clipboard: {
      readText: async () => (await request<string>({ type: 'clipboardRead' })) ?? '',
      writeText: async (text) => send({ type: 'clipboardWrite', text }),
    },
    windowFocused: () => document.hasFocus(),
    hostname: () => boot.hostname,
    readText: async (path) => {
      const r = await request<{ text?: unknown; error?: unknown } | null>({ type: 'readText', path }, 10000);
      if (typeof r?.text !== 'string') throw new Error(typeof r?.error === 'string' ? r.error : 'no answer');
      return r.text;
    },
    // Browser mode: the browser downloads it (the server may be on another machine). The app: Rust saves to Downloads.
    saveFile: async (name, bytes) => {
      if (inBrowser) {
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return "your browser's downloads";
      }
      const r = await request<{ path?: unknown; error?: unknown } | null>({ type: 'saveFile', name, data: encodeBase64(bytes) }, 60000);
      if (typeof r?.path !== 'string') throw new Error(typeof r?.error === 'string' ? r.error : 'no answer');
      return r.path;
    },
    requestAttention: (kind) => {
      if (inBrowser) blinkTitle(kind !== 'none');
      else send({ type: 'attention', kind });
    },
    colorScheme: () => (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
    showMessage: <T extends MessageItem>(level: 'info' | 'warning', text: string, options: { modal?: boolean }, ...items: T[]) => {
      // Not looking at the window: the desktop shows it too.
      if (!options.modal && !document.hasFocus()) send({ type: 'notify', title: 'Ghostty', body: text });
      return showMessage(level, text, !!options.modal, items);
    },
    // The tab title already shows progress; the window has no status bar.
    progress: () => ({ report: () => undefined, done: () => undefined }),
    ui: inBrowser ? 'browser' : 'app',
    inspectSetting: (key) => (Object.prototype.hasOwnProperty.call(boot.settings, key) ? 'file' : undefined),
    // gty --persist: Rust rewrites settings.json, and the page uses the file as it is now (§4.3).
    updateSetting: async (key, change, scope) => {
      if (scope === 'user' || scope === 'workspace') return { ok: false, error: 'noPersist', message: `this terminal saves to its settings file (${boot.settingsFile}), not to ${scope} settings` };
      const value = change(boot.settings[key]);
      const r = await request<{ ok?: unknown; settings?: unknown; error?: unknown } | null>({ type: 'settingsUpdate', key, ...(value === undefined ? {} : { value }) }, 10000);
      if (r?.ok !== true) return { ok: false, error: 'badSettingsFile', message: typeof r?.error === 'string' ? r.error : `no answer saving ${boot.settingsFile}` };
      if (typeof r.settings === 'object' && r.settings !== null && !Array.isArray(r.settings)) boot.settings = r.settings as Record<string, unknown>;
      return { ok: true, scope: 'file' };
    },
    verifyLocalMac: async (message, mac) => {
      const r = await request<{ ok?: unknown } | null>({ type: 'verifyLocalMac', message, mac });
      return typeof r?.ok === 'boolean' ? r.ok : undefined;
    },
    // No tabs in the native app: the colour has nowhere to go.
    setTabColor: () => undefined,
    openLink: async (kind, text) => {
      // Web links only for now: with no editor, a file link has nowhere to open.
      if (kind === 'url' && /^https?:\/\//i.test(text)) send({ type: 'open', url: text });
    },
  };
}
