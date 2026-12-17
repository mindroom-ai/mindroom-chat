// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TranscriptCall } from './api';
import { LiveTranscriptBody } from './LiveTranscriptBody';

// The live transcript's scroll box: the room's side panel, which names itself, takes it as it is;
// the floating window names it, which makes it the stop for Tab and the keys that scroll it.

vi.mock('../CallTile', () => ({ CallMemberAvatar: () => null }));

const room = {
  roomId: '!room:example.org',
  getMember: () => null,
  membersLoaded: () => false,
} as unknown as Room;
const body = (label?: string) =>
  render(
    <LiveTranscriptBody room={room} view={{ state: 'loading' }} className="box" label={label} />
  ).container.querySelector<HTMLElement>('.box');

it('keeps live remote speech apart from the recorder and does not list native participants', () => {
  const userId = '@sam:example.org';
  const call: TranscriptCall = {
    id: 'call-1',
    roomId: room.roomId,
    rowEventId: '$row',
    startedAt: '2026-12-14T12:00:00Z',
    endedAt: null,
    members: [userId],
    pausedBy: null,
    source: 'external',
    appName: 'Example Talk',
  };
  const speech = {
    callId: call.id,
    userId,
    saidAt: call.startedAt,
    seconds: 2,
    kind: 'speech',
  } as const;
  render(
    <LiveTranscriptBody
      room={room}
      className="box"
      view={{
        state: 'live',
        live: {
          roomId: room.roomId,
          call,
          names: {},
          lines: [
            { ...speech, id: '1', text: 'Are we ready?' },
            { ...speech, id: '2', text: 'Almost', speaker: 'others' },
            { ...speech, id: '3', text: '!', speaker: 'others' },
            { ...speech, id: '4', text: 'Thanks.' },
          ],
        },
      }}
    />
  );
  expect(screen.getByText('Call in Example Talk')).toBeTruthy();
  expect(screen.queryByRole('list', { name: 'In the call' })).toBeNull();
  const log = screen.getByRole('log');
  expect(
    [...log.querySelectorAll('[data-live-transcript-name]')].map((element) => element.textContent)
  ).toEqual([userId, 'Others', userId]);
  expect(
    [...log.querySelectorAll('[data-live-transcript-text]')].map((element) => element.textContent)
  ).toEqual(['Are we ready?', 'Almost!', 'Thanks.']);
});

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}

      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("leaves the side panel's box as it was: unnamed, with no tab index of its own", () => {
  const box = body();
  expect(box?.getAttribute('role')).toBeNull();
  expect(box?.getAttribute('aria-label')).toBeNull();
  expect(box?.hasAttribute('tabindex')).toBe(false);
});

it('names the box the window shows and makes it a stop for Tab', () => {
  const box = body('Live transcript');
  expect(screen.getByRole('group', { name: 'Live transcript' })).toBe(box);
  expect(box?.tabIndex).toBe(0);
});
