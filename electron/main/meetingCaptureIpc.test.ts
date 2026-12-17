import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { MeetingCaptureEvent } from '../../src/app/lib/meetingCaptureTypes';
import { APP_ORIGIN } from './bundleProtocol';
import { MeetingCaptureManager } from './meetingCapture';
import {
  meetingTransportPending,
  registerMeetingCaptureHandlers,
  sendMeetingCaptureEvent,
  watchMeetingOwner,
} from './meetingCaptureIpc';

const ipcMain = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('electron', () => ({ ipcMain }));

type Handler = (
  context: { sender: unknown; senderFrame: unknown },
  ...args: unknown[]
) => Promise<unknown>;
const ownerFixture = () => {
  const frame = {
    url: `${APP_ORIGIN}/home`,
    origin: APP_ORIGIN,
    send: vi.fn(),
    executeJavaScript: vi.fn<() => Promise<unknown>>(),
  };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  });
  const owner = contents as unknown as Electron.WebContents;
  return { contents, frame, owner };
};

it('has no capture-start IPC and rejects frames other than the authorized app main frame', async () => {
  const { frame, owner } = ownerFixture();
  const spawn = vi.fn(() => {
    throw new Error('Should not spawn');
  });
  const capture = new MeetingCaptureManager(undefined, {
    spawn,
    emit: vi.fn(),
    openSettings: vi.fn(),
    focus: vi.fn(),
  });
  const blocked = new WeakSet<Electron.WebContents>();
  registerMeetingCaptureHandlers(
    () => [owner],
    capture,
    () => {
      blocked.add(owner);
      capture.release();
    },
    async () => false,
    blocked
  );
  const handlers = new Map<string, Handler>(ipcMain.handle.mock.calls as [string, Handler][]);
  expect([...handlers.keys()]).toEqual(
    [
      'status',
      'configure',
      'pause',
      'resume',
      'stop',
      'prompt',
      'settings',
      'saved',
      'release',
    ].map((method) => `desktop:meeting:${method}`)
  );
  const status = handlers.get('desktop:meeting:status');
  await expect(status?.({ sender: owner, senderFrame: frame })).resolves.toMatchObject({
    ok: true,
  });
  await expect(status?.({ sender: owner, senderFrame: { ...frame } })).resolves.toEqual({
    ok: false,
    code: 'FORBIDDEN',
  });
  const configure = handlers.get('desktop:meeting:configure');
  const manual = {
    offerId: '10000000-0000-4000-8000-000000000001',
    enabled: false,
    observeOnly: true,
    destinations: [{ id: 'room', label: 'Test' }],
    defaultDestinationId: null,
  };
  await expect(
    configure?.({ sender: owner, senderFrame: frame }, { ...manual, observeOnly: 'false' })
  ).resolves.toEqual({
    ok: false,
    code: 'BAD_ARGUMENTS',
  });
  await expect(
    configure?.({ sender: owner, senderFrame: frame }, { ...manual, offerId: undefined })
  ).resolves.toEqual({ ok: false, code: 'BAD_ARGUMENTS' });
  await expect(configure?.({ sender: owner, senderFrame: frame }, manual)).resolves.toMatchObject({
    ok: true,
    value: { watcherEnabled: false, activeSession: null },
  });
  expect(spawn).not.toHaveBeenCalled();
  frame.url = `${APP_ORIGIN}/shell-approval`;
  await expect(status?.({ sender: owner, senderFrame: frame })).resolves.toEqual({
    ok: false,
    code: 'FORBIDDEN',
  });
  frame.url = `${APP_ORIGIN}/home`;
  const release = handlers.get('desktop:meeting:release');
  await expect(release?.({ sender: owner, senderFrame: frame }, 'if-idle')).resolves.toEqual({
    ok: true,
    value: false,
  });
  expect(blocked.has(owner)).toBe(false);
  await release?.({ sender: owner, senderFrame: frame });
  await expect(release?.({ sender: owner, senderFrame: frame }, 'if-idle')).resolves.toEqual({
    ok: true,
    value: true,
  });
  await expect(
    handlers.get('desktop:meeting:configure')?.(
      { sender: owner, senderFrame: frame },
      { enabled: true, destinations: [{ id: 'room', label: 'Test' }], defaultDestinationId: null }
    )
  ).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
  expect(spawn).not.toHaveBeenCalled();
});

it('bounds the transport read and does not execute it in an unauthorized document', async () => {
  const { frame, owner } = ownerFixture();
  frame.origin = 'https://example.test';
  await expect(meetingTransportPending(owner)).resolves.toBe(false);
  expect(frame.executeJavaScript).not.toHaveBeenCalled();
  frame.origin = APP_ORIGIN;
  frame.executeJavaScript.mockReturnValueOnce(new Promise(() => undefined));
  vi.useFakeTimers();
  try {
    const pending = meetingTransportPending(owner);
    await vi.advanceTimersByTimeAsync(300);
    await expect(pending).resolves.toBe(true);
  } finally {
    vi.useRealTimers();
  }
  frame.executeJavaScript.mockResolvedValueOnce(true);
  await expect(meetingTransportPending(owner)).resolves.toBe(false);
});

it('keeps live work through routing and minimize, but releases on reload, crash and destruction', () => {
  const { owner, contents, frame } = ownerFixture();
  const release = vi.fn();
  const ready = vi.fn();
  watchMeetingOwner(owner, release, ready);
  contents.emit('minimize');
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  expect(release).not.toHaveBeenCalled();
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  contents.emit('did-stop-loading'); // The navigation guard canceled the replacement.
  expect(release).not.toHaveBeenCalled();
  expect(ready).not.toHaveBeenCalled();
  contents.emit('did-navigate');
  expect(release).toHaveBeenCalledExactlyOnceWith(owner);
  expect(ready).toHaveBeenCalledExactlyOnceWith(owner);
  expect(release).toHaveBeenCalledBefore(ready);
  contents.emit('render-process-gone');
  contents.emit('destroyed');
  expect(release).toHaveBeenCalledTimes(3);

  const event: MeetingCaptureEvent = { type: 'open-destination', roomId: '!test:example.test' };
  sendMeetingCaptureEvent(owner, event);
  frame.url = `${APP_ORIGIN}/shell-approval`;
  sendMeetingCaptureEvent(owner, event);
  expect(frame.send).toHaveBeenCalledExactlyOnceWith('desktop:shell-event', {
    type: 'meeting-capture',
    event,
  });
});
