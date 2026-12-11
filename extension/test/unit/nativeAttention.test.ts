// OSC 1337 RequestAttention in the native page (PLAN-osc1337-osc50-control
// §5.4): the app asks Rust (ipc `attention`); browser mode blinks the page's
// title until the window is focused. Run with fake `document` and `window`.

import assert from 'node:assert/strict';
import { test } from 'node:test';

type Listener = () => void;
const g = globalThis as unknown as Record<string, unknown>;
const listeners = new Map<string, Set<Listener>>();
const doc = { title: 'my tab', hasFocus: () => false };
g.document = doc;
g.window = {
  addEventListener: (t: string, l: Listener) => void (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(l),
  removeEventListener: (t: string, l: Listener) => void listeners.get(t)?.delete(l),
};
g.matchMedia = () => ({ matches: false });

const boot = { os: 'linux', settings: {}, hostname: 'box.example' } as never;

test('browser mode: the title blinks until the window gets focus, keeping title changes', async () => {
  const { nativePlatform } = await import('../../native/platform');
  const p = nativePlatform(boot);
  try {
    await body(p);
  } finally {
    p.requestAttention?.('none');
  }
});

async function body(p: ReturnType<typeof import('../../native/platform').nativePlatform>): Promise<void> {
  assert.equal(p.hostname?.(), 'box.example');
  p.requestAttention?.('critical');
  p.requestAttention?.('critical');
  assert.equal(listeners.get('focus')?.size, 1);
  const seen = new Set<string>();
  for (let i = 0; i < 8 && seen.size < 2; i++) {
    seen.add(doc.title);
    await new Promise((r) => setTimeout(r, 450));
  }
  assert.deepEqual([...seen].sort(), ['my tab', '● my tab']);
  // The page's title changes while it blinks: the new one is kept.
  doc.title = 'renamed';
  for (const l of [...(listeners.get('focus') ?? [])]) l();
  assert.equal(doc.title, 'renamed');
  assert.equal(listeners.get('focus')?.size, 0);
  // 'none' stops it too.
  p.requestAttention?.('informational');
  assert.equal(listeners.get('focus')?.size, 1);
  p.requestAttention?.('none');
  assert.equal(listeners.get('focus')?.size, 0);
  assert.ok(!doc.title.startsWith('● '));
}
