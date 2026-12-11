// Saving in the native app (PLAN-osc1337-osc50-control §4.3, §4.4, §9.1): the
// page asks Rust to set one key of settings.json (ipc `settingsUpdate`) and
// to check a local MAC (ipc `verifyLocalMac`); Rust tells the page when the
// file changes (`settings`). Run with a fake window.ipc, as in the app.

import assert from 'node:assert/strict';
import { test } from 'node:test';

const g = globalThis as unknown as Record<string, unknown>;
const sent: Record<string, any>[] = [];
g.ipc = { postMessage: (text: string) => void sent.push(JSON.parse(text)) };
g.document = { title: '', hasFocus: () => true };
g.window = { addEventListener: () => undefined, removeEventListener: () => undefined };
g.matchMedia = () => ({ matches: false });
const event = (e: unknown) => (g.__gtyEvent as (e: unknown) => void)(e);
const tick = () => new Promise((r) => setImmediate(r));

/** Answers the last request with `value`. */
async function answer(value: unknown): Promise<Record<string, any>> {
  await tick();
  const m = sent.at(-1)!;
  event({ type: 'reply', id: m.id, value });
  return m;
}

test('updateSetting: one key of settings.json through the app; the reply holds the file as it is now', async () => {
  const boot = { os: 'linux', settings: { 'codeGty.colors': { red: '#a00000' } }, settingsFile: '/home/u/.config/code-gty/settings.json' } as never as { settings: Record<string, unknown> };
  const { nativePlatform } = await import('../../native/platform');
  const p = nativePlatform(boot as never);
  // Not VS Code: no user or workspace settings.
  for (const scope of ['user', 'workspace'] as const) {
    const r = await p.updateSetting!('codeGty.fontSize', () => 14, scope);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.error, 'noPersist');
    assert.match(!r.ok ? r.message : '', /saves to its settings file \(\/home\/u\/\.config\/code-gty\/settings\.json\), not to (user|workspace) settings/);
  }
  assert.equal(sent.length, 0);

  // The change sees the value in the file.
  const saving = p.updateSetting!('codeGty.colors', (cur) => ({ ...(cur as object), blue: '#0000a0' }), 'auto');
  const m = await answer({ ok: true, settings: { 'codeGty.colors': { red: '#a00000', blue: '#0000a0' }, other: 1 } });
  assert.deepEqual(m, { type: 'settingsUpdate', id: m.id, key: 'codeGty.colors', value: { red: '#a00000', blue: '#0000a0' } });
  assert.deepEqual(await saving, { ok: true, scope: 'file' });
  assert.deepEqual(boot.settings, { 'codeGty.colors': { red: '#a00000', blue: '#0000a0' }, other: 1 });

  // Removing a key: no value.
  const removing = p.updateSetting!('other', () => undefined, 'file');
  const m2 = await answer({ ok: true, settings: { 'codeGty.colors': {} } });
  assert.deepEqual(m2, { type: 'settingsUpdate', id: m2.id, key: 'other' });
  assert.deepEqual(await removing, { ok: true, scope: 'file' });

  // The file is not an object (or cannot be written): nothing changes here either.
  const refused = p.updateSetting!('codeGty.fontSize', () => 15, 'auto');
  await answer({ error: '/home/u/.config/code-gty/settings.json is not a JSON object, so it was not changed' });
  assert.deepEqual(await refused, { ok: false, error: 'badSettingsFile', message: '/home/u/.config/code-gty/settings.json is not a JSON object, so it was not changed' });
  assert.deepEqual(boot.settings, { 'codeGty.colors': {} });
});

test('verifyLocalMac: asked of the app, which holds the secret; no secret there is undefined', async () => {
  const { nativePlatform } = await import('../../native/platform');
  const p = nativePlatform({ os: 'linux', settings: {} } as never);
  for (const [value, want] of [[{ ok: true }, true], [{ ok: false }, false], [{ error: 'no local secret' }, undefined]] as const) {
    const v = p.verifyLocalMac!('gty-ctl-v1\nlocal\nc\n{}', 'mac');
    const m = await answer(value);
    assert.deepEqual(m, { type: 'verifyLocalMac', id: m.id, message: 'gty-ctl-v1\nlocal\nc\n{}', mac: 'mac' });
    assert.equal(await v, want);
  }
});

test('settings: the file changed, every handler hears it; anything but an object is ignored', async () => {
  const { onSettings } = await import('../../native/ipc');
  const heard: unknown[] = [];
  onSettings((s) => void heard.push(s));
  event({ type: 'settings', settings: { 'codeGty.fontSize': 20 } });
  for (const bad of [null, [], 3, 'x']) event({ type: 'settings', settings: bad });
  assert.deepEqual(heard, [{ 'codeGty.fontSize': 20 }]);
});
