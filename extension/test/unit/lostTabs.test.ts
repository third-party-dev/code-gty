import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lostSessions, TabRecord } from '../../src/lostTabs';

const s = (id: number, more: object = {}) => ({ id, exited: false, attached: false, created: id, ...more });
const ids = (record: TabRecord, list: ReturnType<typeof s>[], handled: number[], waiting: number) => lostSessions(record, list, new Set(handled), waiting).map((x) => x.id);

test('opened tabs that VS Code did not save are reopened, oldest first', () => {
  assert.deepEqual(ids({ 1: 'opened', 2: 'opened' }, [s(2), s(1)], [], 0), [1, 2]);
});

test('background tabs still waiting to be shown keep their sessions', () => {
  assert.deepEqual(ids({ 1: 'opened', 2: 'opened' }, [s(1), s(2)], [2], 1), []);
});

test('a restored tab that waits does not hide the opened ones that were lost', () => {
  assert.deepEqual(ids({ 1: 'restored', 2: 'opened' }, [s(1), s(2)], [], 1), [2]);
});

test('other sessions are left alone: unknown, exited, attached elsewhere, already here', () => {
  const record: TabRecord = { 2: 'opened', 3: 'opened', 4: 'opened' };
  assert.deepEqual(ids(record, [s(1), s(2, { exited: true }), s(3, { attached: true }), s(4)], [4], 0), []);
});
