// Terminal control (PLAN-osc1337-osc50-control §4, §6.2): the keys a tab may
// change, the settings layers, profile specs, JSON Pointer and JSONC.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWebviewConfig, SettingsReader } from '../../src/core/config';
import {
  checkValue,
  CONTROL_KEYS,
  isAbsolutePath,
  layerOf,
  lookupKey,
  overridesAfterProfileSwitch,
  parseJsonc,
  parsePointer,
  parseProfileSpec,
  profileValues,
  resolvePointer,
  resolveProfileSpec,
  restoreProfile,
  setOverride,
  Settings,
  unsetOverride,
} from '../../src/core/control';

const b64 = (s: string) => Buffer.from(s).toString('base64');

function reader(settings: Settings): SettingsReader {
  return (section, key) => settings[`${section}.${key}`];
}

const SETTINGS: Settings = {
  'codeGty.fontSize': 14,
  'terminal.integrated.lineHeight': 1.1,
  'terminal.integrated.cursorStyle': 'line',
  'codeGty.colors': { background: '#000000', foreground: '#ffffff', red: '#ff0000' },
  'codeGty.osc52': 'write',
};

test('the key list has the §4.2 keys and short names', () => {
  assert.deepEqual(
    CONTROL_KEYS.map((k) => `${k.short}=${k.key}`),
    [
      'font=codeGty.fontFamily',
      'size=codeGty.fontSize',
      'lineHeight=terminal.integrated.lineHeight',
      'letterSpacing=terminal.integrated.letterSpacing',
      'fontWeight=terminal.integrated.fontWeight',
      'fontWeightBold=terminal.integrated.fontWeightBold',
      'cursorStyle=terminal.integrated.cursorStyle',
      'cursorBlinking=terminal.integrated.cursorBlinking',
      'cursorWidth=terminal.integrated.cursorWidth',
      'drawBoldTextInBrightColors=terminal.integrated.drawBoldTextInBrightColors',
      'minimumContrastRatio=terminal.integrated.minimumContrastRatio',
      'customGlyphs=terminal.integrated.customGlyphs',
      'scrollback=terminal.integrated.scrollback',
      'colors=codeGty.colors',
      'highlightCursorLine=codeGty.highlightCursorLine',
      'bell=terminal.integrated.enableBell',
    ],
  );
});

test('keys resolve by short name, full key or colour; everything else is refused', () => {
  const k = (name: string) => {
    const r = lookupKey(name);
    return r.ok ? `${r.key.key}${r.color ? `#${r.color}` : ''}` : r.error;
  };
  assert.equal(k('size'), 'codeGty.fontSize');
  assert.equal(k('codeGty.fontSize'), 'codeGty.fontSize');
  assert.equal(k('bell'), 'terminal.integrated.enableBell');
  assert.equal(k('terminal.integrated.enableBell'), 'terminal.integrated.enableBell');
  assert.equal(k('colors'), 'codeGty.colors');
  assert.equal(k('colors.background'), 'codeGty.colors#background');
  assert.equal(k('codeGty.colors.brightWhite'), 'codeGty.colors#brightWhite');
  assert.equal(k('colors.nope'), 'unknownKey');
  for (const refused of ['codeGty.osc52', 'codeGty.notifications', 'codeGty.env', 'codeGty.term', 'codeGty.sidecarPath', 'codeGty.passThroughKeys', 'gty.viewer', 'gty.browser', 'terminal.integrated.shell.linux', 'terminal.integrated.profiles.linux', 'codeGty.settingsProfile', 'codeGty.settingsProfiles', 'terminal.integrated.fontSize', 'editor.fontSize']) {
    assert.equal(k(refused), 'notAllowed', refused);
  }
  assert.equal(k('whatever'), 'unknownKey');
  assert.equal(k('env'), 'unknownKey');
});

test('values are checked against the same limits buildWebviewConfig clamps to', () => {
  const ok = (name: string, v: unknown) => {
    const ref = lookupKey(name);
    assert.ok(ref.ok);
    return checkValue(ref, v).ok;
  };
  assert.ok(ok('lineHeight', 1) && ok('lineHeight', 3) && !ok('lineHeight', 3.01) && !ok('lineHeight', 0.9) && !ok('lineHeight', '1.2'));
  assert.ok(ok('letterSpacing', -5) && ok('letterSpacing', 20) && !ok('letterSpacing', 21));
  assert.ok(ok('cursorWidth', 10) && !ok('cursorWidth', 11) && !ok('cursorWidth', 1.5));
  assert.ok(ok('scrollback', 0) && ok('scrollback', 1_000_000) && !ok('scrollback', 1_000_001) && !ok('scrollback', 10.5));
  assert.ok(ok('minimumContrastRatio', 1) && ok('minimumContrastRatio', 21) && !ok('minimumContrastRatio', 22));
  assert.ok(ok('size', 6) && ok('size', 72) && ok('size', 13.5) && ok('size', null) && !ok('size', 5) && !ok('size', 73) && !ok('size', NaN) && !ok('size', '14'));
  assert.ok(ok('font', "'JetBrainsMono Nerd Font Mono', monospace") && ok('font', '') && ok('font', null) && !ok('font', 'a\nb') && !ok('font', 3) && !ok('font', 'x'.repeat(1025)));
  assert.ok(ok('fontWeight', 'normal') && ok('fontWeight', 'bold') && ok('fontWeight', '700') && ok('fontWeight', 350) && !ok('fontWeight', 'heavy') && !ok('fontWeight', 1001));
  assert.ok(ok('cursorStyle', 'block') && ok('cursorStyle', 'line') && ok('cursorStyle', 'underline') && !ok('cursorStyle', 'bar'));
  for (const b of ['cursorBlinking', 'drawBoldTextInBrightColors', 'customGlyphs', 'highlightCursorLine', 'bell']) assert.ok(ok(b, true) && ok(b, false) && !ok(b, 'true') && !ok(b, 1), b);
  assert.ok(ok('colors', { background: '#123', red: 'rgb(1, 2, 3)', selectionBackground: '#11223380' }));
  assert.ok(!ok('colors', { background: 'blue' }) && !ok('colors', { nope: '#000' }) && !ok('colors', '#000') && !ok('colors', ['#000']));
  assert.ok(ok('colors.background', '#abcdef') && !ok('colors.background', 'red') && !ok('colors.background', 1));
  const r = checkValue({ key: CONTROL_KEYS.find((k) => k.short === 'lineHeight')! }, 9);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.error === 'badValue' && /from 1 to 3/.test(r.message));
});

test('overrides: set and unset, whole keys and single colours', () => {
  let o: Settings = {};
  const set = (name: string, v: unknown) => {
    const r = setOverride(o, name, v);
    assert.ok(r.ok, JSON.stringify(r));
    o = r.overrides;
  };
  set('size', 20);
  set('codeGty.fontFamily', 'Menlo');
  set('colors.background', '#111111');
  set('colors.foreground', '#eeeeee');
  assert.deepEqual(o, { 'codeGty.fontSize': 20, 'codeGty.fontFamily': 'Menlo', 'codeGty.colors': { background: '#111111', foreground: '#eeeeee' } });
  const bad = setOverride(o, 'osc52', 'readWrite');
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok && bad.error === 'unknownKey');
  const refused = setOverride(o, 'codeGty.osc52', 'readWrite');
  assert.ok(!refused.ok && refused.error === 'notAllowed');
  const badValue = setOverride(o, 'size', 1000);
  assert.ok(!badValue.ok && badValue.error === 'badValue');
  let r = unsetOverride(o, 'colors.background');
  assert.ok(r.ok);
  assert.deepEqual(r.overrides['codeGty.colors'], { foreground: '#eeeeee' });
  r = unsetOverride(r.overrides, 'colors.foreground');
  assert.ok(r.ok);
  assert.equal('codeGty.colors' in r.overrides, false);
  r = unsetOverride(r.overrides, 'font');
  assert.ok(r.ok);
  assert.deepEqual(r.overrides, { 'codeGty.fontSize': 20 });
  // Setting the whole colours object replaces the tab's colour overrides.
  set('colors', { red: '#ff1111' });
  assert.deepEqual(o['codeGty.colors'], { red: '#ff1111' });
});

test('layers: overrides, then profile, then settings', () => {
  const read = reader(SETTINGS);
  const profile: Settings = { 'codeGty.fontSize': 22, 'terminal.integrated.lineHeight': 1.2 };
  const overrides: Settings = { 'codeGty.fontSize': 30 };
  const base = buildWebviewConfig(read, 'linux');
  assert.equal(base.fontSize, 14);
  assert.equal(base.lineHeight, 1.1);
  // No layers, or empty ones: exactly the settings.
  assert.deepEqual(buildWebviewConfig(read, 'linux', {}), base);
  assert.deepEqual(buildWebviewConfig(read, 'linux', { overrides: {}, profile: {} }), base);
  const withProfile = buildWebviewConfig(read, 'linux', { profile });
  assert.equal(withProfile.fontSize, 22);
  assert.equal(withProfile.lineHeight, 1.2);
  const both = buildWebviewConfig(read, 'linux', { profile, overrides });
  assert.equal(both.fontSize, 30);
  assert.equal(both.lineHeight, 1.2);
  assert.equal(both.cursorStyle, 'bar');
  assert.equal(layerOf({ profile, overrides }, 'codeGty.fontSize'), 'override');
  assert.equal(layerOf({ profile, overrides }, 'terminal.integrated.lineHeight'), 'profile');
  assert.equal(layerOf({ profile, overrides }, 'terminal.integrated.cursorStyle'), 'settings');
  // The page's clamps still apply to every layer.
  assert.equal(buildWebviewConfig(read, 'linux', { overrides: { 'terminal.integrated.scrollback': 5_000_000 } }).scrollback, 1_000_000);
  // A null font in a layer means what a null codeGty.fontFamily in settings means.
  const vsFont = reader({ ...SETTINGS, 'terminal.integrated.fontFamily': 'Menlo' });
  const nullInSettings = buildWebviewConfig(reader({ ...SETTINGS, 'terminal.integrated.fontFamily': 'Menlo', 'codeGty.fontFamily': null }), 'linux');
  assert.equal(buildWebviewConfig(vsFont, 'linux', { overrides: { 'codeGty.fontFamily': null } }).fontFamily, nullInSettings.fontFamily);
  assert.equal(buildWebviewConfig(vsFont, 'linux', { overrides: { 'codeGty.fontFamily': 'Fira Code' } }).fontFamily, 'Fira Code');
  // Other settings are untouched by the layers.
  assert.equal(both.wordSeparators, base.wordSeparators);
});

test('codeGty.colors merges per colour across the layers', () => {
  const read = reader(SETTINGS);
  const cfg = buildWebviewConfig(read, 'linux', {
    profile: { 'codeGty.colors': { background: '#fdfdfd', foreground: '#222222' } },
    overrides: { 'codeGty.colors': { foreground: '#333333', selectionBackground: '#444444' } },
  });
  assert.deepEqual(cfg.colors, { background: '#fdfdfd', foreground: '#333333', red: '#ff0000', selectionBackground: '#444444' });
  // Only an override: settings colours stay.
  assert.deepEqual(buildWebviewConfig(read, 'linux', { overrides: { 'codeGty.colors': { red: '#aa0000' } } }).colors, { background: '#000000', foreground: '#ffffff', red: '#aa0000' });
  // No colour layers: the settings object itself.
  assert.deepEqual(buildWebviewConfig(read, 'linux', { overrides: { 'codeGty.fontSize': 20 } }).colors, SETTINGS['codeGty.colors']);
  // No colours in settings at all.
  assert.deepEqual(buildWebviewConfig(reader({}), 'linux', { profile: { 'codeGty.colors': { cursor: '#00ff00' } } }).colors, { cursor: '#00ff00' });
});

test('a profile switch removes only the overrides for keys the profile sets', () => {
  const overrides: Settings = {
    'codeGty.fontSize': 30,
    'terminal.integrated.letterSpacing': 2,
    'codeGty.colors': { background: '#101010', selectionBackground: '#202020' },
  };
  const presenter: Settings = { 'codeGty.fontSize': 22, 'terminal.integrated.lineHeight': 1.2 };
  assert.deepEqual(overridesAfterProfileSwitch(overrides, presenter), {
    'terminal.integrated.letterSpacing': 2,
    'codeGty.colors': { background: '#101010', selectionBackground: '#202020' },
  });
  // Per colour: the profile's background removes that override, not selectionBackground.
  const light: Settings = { 'codeGty.colors': { background: '#fdfdfd', foreground: '#222222' } };
  assert.deepEqual(overridesAfterProfileSwitch(overrides, light), {
    'codeGty.fontSize': 30,
    'terminal.integrated.letterSpacing': 2,
    'codeGty.colors': { selectionBackground: '#202020' },
  });
  // All colour overrides covered: the key goes.
  assert.deepEqual(overridesAfterProfileSwitch({ 'codeGty.colors': { background: '#101010' } }, light), {});
  // `gty profile --clear` sets no keys, so removes no overrides.
  assert.deepEqual(overridesAfterProfileSwitch(overrides, {}), overrides);
  // The input is not changed.
  assert.equal(overrides['codeGty.fontSize'], 30);
});

test('profiles apply only §4.2 keys with valid values and name the rest', () => {
  const { values, ignored } = profileValues({
    'codeGty.fontSize': 22,
    'terminal.integrated.lineHeight': 9,
    'codeGty.colors': { background: '#fdfdfd', nope: '#000000', foreground: 'pink' },
    'codeGty.env': { X: '1' },
    'gty.browser': 'firefox',
    'terminal.integrated.shell.linux': '/bin/sh',
    size: 30,
  });
  assert.deepEqual(values, { 'codeGty.fontSize': 22, 'codeGty.colors': { background: '#fdfdfd' } });
  assert.deepEqual(ignored, ['terminal.integrated.lineHeight', 'codeGty.colors.nope', 'codeGty.colors.foreground', 'codeGty.env', 'gty.browser', 'terminal.integrated.shell.linux', 'size']);
  assert.deepEqual(profileValues('nope'), { values: {}, ignored: [] });
  assert.deepEqual(profileValues(['x']), { values: {}, ignored: [] });
  assert.deepEqual(restoreProfile({ spec: 'P', values: { 'codeGty.fontSize': 22, 'codeGty.env': {} } }), { spec: 'P', values: { 'codeGty.fontSize': 22 } });
  assert.equal(restoreProfile({ spec: '', values: {} }), undefined);
  assert.equal(restoreProfile(null), undefined);
});

test('profile specs: every form of §6.2', () => {
  const p = parseProfileSpec;
  assert.deepEqual(p(''), { kind: 'none' });
  assert.deepEqual(p('Presenter'), { kind: 'name', name: 'Presenter' });
  assert.deepEqual(p('My profile: dark'), { kind: 'name', name: 'My profile: dark' });
  assert.deepEqual(p('lower:case'), { kind: 'name', name: 'lower:case' });
  assert.deepEqual(p('Mixed:x'), { kind: 'name', name: 'Mixed:x' });
  assert.deepEqual(p('NAME:SETTINGS_PATH:x'), { kind: 'name', name: 'SETTINGS_PATH:x' });
  assert.deepEqual(p('NAME:'), { kind: 'name', name: '' });
  assert.deepEqual(p('SETTINGS_PATH:/home/me/work.json'), { kind: 'path', path: '/home/me/work.json' });
  assert.deepEqual(p('SETTINGS_PATH:C:\\Users\\me\\work.json'), { kind: 'path', path: 'C:\\Users\\me\\work.json' });
  assert.deepEqual(p('SETTINGS_PATH:C:/Users/me/work.json'), { kind: 'path', path: 'C:/Users/me/work.json' });
  assert.deepEqual(p('SETTINGS_PATH:\\\\server\\share\\work.json'), { kind: 'path', path: '\\\\server\\share\\work.json' });
  for (const rel of ['SETTINGS_PATH:work.json', 'SETTINGS_PATH:./work.json', 'SETTINGS_PATH:~/work.json', 'SETTINGS_PATH:', 'SETTINGS_PATH:C:work.json']) {
    const r = p(rel);
    assert.ok('ok' in r && r.error === 'badValue', rel);
  }
  assert.deepEqual(p('SETTINGS_PTR:/home/me/team.json:/gty/presenter'), { kind: 'pointer', path: '/home/me/team.json', pointer: ['gty', 'presenter'] });
  // Split at the last ':', so Windows drive letters stay in the path.
  assert.deepEqual(p('SETTINGS_PTR:C:\\Users\\me\\team.json:/gty/presenter'), { kind: 'pointer', path: 'C:\\Users\\me\\team.json', pointer: ['gty', 'presenter'] });
  assert.deepEqual(p('SETTINGS_PTR:C:/team.json:/a'), { kind: 'pointer', path: 'C:/team.json', pointer: ['a'] });
  // A ':' in the pointer is written %3A (either case); RFC 6901 escapes still apply.
  assert.deepEqual(p('SETTINGS_PTR:/t.json:/profiles/work%3Adark'), { kind: 'pointer', path: '/t.json', pointer: ['profiles', 'work:dark'] });
  assert.deepEqual(p('SETTINGS_PTR:/t.json:/a%3ab/c~1d/e~0f'), { kind: 'pointer', path: '/t.json', pointer: ['a:b', 'c/d', 'e~f'] });
  // An empty pointer is the whole document.
  assert.deepEqual(p('SETTINGS_PTR:/t.json:'), { kind: 'pointer', path: '/t.json', pointer: [] });
  for (const bad of ['SETTINGS_PTR:/t.json', 'SETTINGS_PTR:/t.json:gty', 'SETTINGS_PTR:/t.json:/a~2', 'SETTINGS_PTR:t.json:/a', 'SETTINGS_PTR:C:\\t.json']) {
    const r = p(bad);
    assert.ok('ok' in r && r.error === 'badValue', bad);
  }
  // A ':' left unescaped in the pointer splits there: the path is then not what was meant.
  const unescaped = p('SETTINGS_PTR:/t.json:/a:b');
  assert.ok('ok' in unescaped && unescaped.error === 'badValue');
  assert.deepEqual(p(`SETTINGS_INLINE:${b64('{"codeGty.fontSize": 22}')}`), { kind: 'inline', text: '{"codeGty.fontSize": 22}' });
  const notUtf8 = p(`SETTINGS_INLINE:${Buffer.from([0xff, 0xfe, 0x7b]).toString('base64')}`);
  assert.ok('ok' in notUtf8 && notUtf8.error === 'badValue');
  const big = p(`SETTINGS_INLINE:${b64(' '.repeat(1024 * 1024 + 1))}`);
  assert.ok('ok' in big && big.error === 'badValue');
  for (const other of ['SETTINGS_JQ:.gty', 'FILE:/x', 'A1_B:x', 'X:']) {
    const r = p(other);
    const prefix = other.slice(0, other.indexOf(':'));
    assert.ok('ok' in r && r.error === 'unsupportedSpec' && r.message.includes(`${prefix}:`), other);
  }
});

test('absolute paths', () => {
  for (const yes of ['/', '/a/b', 'C:\\', 'c:/x', '\\\\srv\\share\\x']) assert.ok(isAbsolutePath(yes), yes);
  for (const no of ['', 'a', './a', '../a', '~/a', '~', 'C:', 'C:x', '\\x', '\\\\srv']) assert.ok(!isAbsolutePath(no), no);
});

test('resolving specs: names, inline, files and pointers', async () => {
  const profiles = {
    Presenter: { 'codeGty.fontSize': 22 },
    'SETTINGS_PATH:odd': { 'codeGty.fontSize': 9 },
    Broken: 'not an object',
  };
  const files: Record<string, string> = {
    '/home/me/work.json': '// work\n{ "codeGty.fontSize": 18, "codeGty.env": {}, }',
    'C:\\team.json': '{ "gty": { "presenter": { "terminal.integrated.lineHeight": 1.5 }, "list": [1], "a:b": { "codeGty.fontSize": 7 } } /* end */ }',
    '/bad.json': '{ nope',
    '/array.json': '[1, 2]',
  };
  const sources = {
    profiles,
    readText: async (path: string) => {
      if (!(path in files)) throw new Error('ENOENT');
      return files[path];
    },
  };
  const r = (spec: string, s: Parameters<typeof resolveProfileSpec>[1] = sources) => resolveProfileSpec(spec, s);
  assert.deepEqual(await r(''), { ok: true, spec: '', values: {}, ignored: [] });
  assert.deepEqual(await r('Presenter'), { ok: true, spec: 'Presenter', values: { 'codeGty.fontSize': 22 }, ignored: [] });
  assert.deepEqual(await r('NAME:SETTINGS_PATH:odd'), { ok: true, spec: 'NAME:SETTINGS_PATH:odd', values: { 'codeGty.fontSize': 9 }, ignored: [] });
  for (const missing of ['Nope', 'Broken', 'toString', '__proto__', 'NAME:']) {
    const x = await r(missing);
    assert.ok(!x.ok && x.error === 'profileNotFound', missing);
  }
  const noProfiles = await r('Presenter', { profiles: undefined });
  assert.ok(!noProfiles.ok && noProfiles.error === 'profileNotFound');
  assert.deepEqual(await r(`SETTINGS_INLINE:${b64('{ "codeGty.fontSize": 20, /* c */ }')}`), { ok: true, spec: `SETTINGS_INLINE:${b64('{ "codeGty.fontSize": 20, /* c */ }')}`, values: { 'codeGty.fontSize': 20 }, ignored: [] });
  const inlineArray = await r(`SETTINGS_INLINE:${b64('[1]')}`);
  assert.ok(!inlineArray.ok && inlineArray.error === 'badValue');
  const inlineBad = await r(`SETTINGS_INLINE:${b64('{')}`);
  assert.ok(!inlineBad.ok && inlineBad.error === 'badValue');
  const work = await r('SETTINGS_PATH:/home/me/work.json');
  assert.deepEqual(work, { ok: true, spec: 'SETTINGS_PATH:/home/me/work.json', values: { 'codeGty.fontSize': 18 }, ignored: ['codeGty.env'] });
  assert.deepEqual((await r('SETTINGS_PTR:C:\\team.json:/gty/presenter')).ok && (await r('SETTINGS_PTR:C:\\team.json:/gty/presenter')), {
    ok: true,
    spec: 'SETTINGS_PTR:C:\\team.json:/gty/presenter',
    values: { 'terminal.integrated.lineHeight': 1.5 },
    ignored: [],
  });
  const colon = await r('SETTINGS_PTR:C:\\team.json:/gty/a%3Ab');
  assert.ok(colon.ok && colon.values['codeGty.fontSize'] === 7);
  for (const [spec, why] of [
    ['SETTINGS_PATH:/missing.json', 'cannot read'],
    ['SETTINGS_PATH:/bad.json', 'not JSON'],
    ['SETTINGS_PATH:/array.json', 'not a JSON object'],
    ['SETTINGS_PTR:C:\\team.json:/gty/nope', 'nothing at that pointer'],
    ['SETTINGS_PTR:C:\\team.json:/gty/list', 'not a JSON object at that pointer'],
  ]) {
    const x = await r(spec);
    assert.ok(!x.ok && x.error === 'badSettingsFile' && x.message.includes(why), `${spec}: ${JSON.stringify(x)}`);
  }
  const big = await r('SETTINGS_PATH:/big.json', { profiles, readText: async () => ' '.repeat(1024 * 1024 + 1) });
  assert.ok(!big.ok && big.error === 'badSettingsFile');
  // A host that cannot read files yet.
  const noFiles = await r('SETTINGS_PATH:/home/me/work.json', { profiles });
  assert.ok(!noFiles.ok && noFiles.error === 'badSettingsFile');
  const jq = await r('SETTINGS_JQ:.x');
  assert.ok(!jq.ok && jq.error === 'unsupportedSpec');
  const rel = await r('SETTINGS_PATH:work.json');
  assert.ok(!rel.ok && rel.error === 'badValue');
});

test('JSON Pointer: RFC 6901 examples', () => {
  const doc = JSON.parse(`{
    "foo": ["bar", "baz"], "": 0, "a/b": 1, "c%d": 2, "e^f": 3, "g|h": 4, "i\\\\j": 5, "k\\"l": 6, " ": 7, "m~n": 8
  }`);
  const at = (p: string) => resolvePointer(doc, parsePointer(p)!);
  assert.deepEqual(at(''), doc);
  assert.deepEqual(at('/foo'), ['bar', 'baz']);
  assert.equal(at('/foo/0'), 'bar');
  assert.equal(at('/'), 0);
  assert.equal(at('/a~1b'), 1);
  assert.equal(at('/c%d'), 2);
  assert.equal(at('/e^f'), 3);
  assert.equal(at('/g|h'), 4);
  assert.equal(at('/i\\j'), 5);
  assert.equal(at('/k"l'), 6);
  assert.equal(at('/ '), 7);
  assert.equal(at('/m~0n'), 8);
  // ~01 is ~1 literally, not /.
  assert.deepEqual(parsePointer('/~01'), ['~1']);
  assert.equal(at('/foo/2'), undefined);
  assert.equal(at('/foo/01'), undefined);
  assert.equal(at('/foo/-'), undefined);
  assert.equal(at('/nope'), undefined);
  assert.equal(at('/foo/0/x'), undefined);
  assert.equal(resolvePointer({}, parsePointer('/constructor')!), undefined);
  assert.equal(parsePointer('foo'), undefined);
  assert.equal(parsePointer('/a~'), undefined);
  assert.equal(parsePointer('/a~2'), undefined);
});

test('JSONC: comments and trailing commas, as VS Code settings allow', () => {
  assert.deepEqual(
    parseJsonc(`\ufeff// settings
{
  "a": 1, // one
  /* block
     comment */ "b": [1, 2, /* x */ ],
  "c": "// not a comment /* nor this */",
  "d": "quote \\" // still a string",
  "e": { "f": true, },
}
`),
    { a: 1, b: [1, 2], c: '// not a comment /* nor this */', d: 'quote " // still a string', e: { f: true } },
  );
  assert.deepEqual(parseJsonc('[1,]'), [1]);
  assert.deepEqual(parseJsonc('{"a":"x,"}'), { a: 'x,' });
  assert.deepEqual(parseJsonc('{"a":1,//c\n}'), { a: 1 });
  assert.equal(parseJsonc('3 // n'), 3);
  for (const bad of ['{"a":1,,}', '[,]', '{', '/* open', '{"a": 1} x', '', '{a: 1}', "{'a': 1}"]) assert.throws(() => parseJsonc(bad), SyntaxError, bad);
});
