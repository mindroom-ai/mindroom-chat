// @vitest-environment jsdom
import { createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { createSessionId } from '../matrix/session/sessions';
import { clearMeetingDetectionStore, getMeetingDetectionAtom } from './meetingDetection';

const alice = createSessionId('https://one.example', '@alice:example.org');
const bob = createSessionId('https://one.example', '@bob:example.org');
const otherServer = createSessionId('https://two.example', '@alice:example.org');
const key = `meetingDetection:${alice}`;
const off = { enabled: false, roomId: null };
const on = { enabled: true, roomId: '!room:example.org' };

afterEach(() => [alice, bob, otherServer].forEach(clearMeetingDetectionStore));

it('defaults off, reloads from local storage, and isolates accounts and homeservers', async () => {
  const store = createStore();
  const preference = getMeetingDetectionAtom(alice);
  expect(store.get(preference)).toEqual(off);
  store.set(preference, on);
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual(on);
  // Simulate a fresh module after relaunch, without reusing the registry's cached atom.
  vi.resetModules();
  const fresh = await import('./meetingDetection');
  expect(createStore().get(fresh.getMeetingDetectionAtom(alice))).toEqual(on);
  expect(store.get(getMeetingDetectionAtom(bob))).toEqual(off);
  expect(store.get(getMeetingDetectionAtom(otherServer))).toEqual(off);
  store.set(preference, off);
  expect(localStorage.getItem(key)).toBeNull();
  fresh.clearMeetingDetectionStore(alice);
});

it.each([
  ['not JSON', off],
  ['[]', off],
  ['{"enabled":"true","roomId":"!room:example.org"}', { ...on, enabled: false }],
  ['{"enabled":true,"roomId":"!room\u0020with\u0020spaces"}', { ...off, enabled: true }],
  ['{"enabled":true,"roomId":"!opaque"}', { enabled: true, roomId: '!opaque' }],
])('sanitizes stored preference %s', (raw, expected) => {
  localStorage.setItem(key, raw);
  expect(createStore().get(getMeetingDetectionAtom(alice))).toEqual(expected);
});
