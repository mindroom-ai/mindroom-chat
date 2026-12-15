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
  let allowed = true;
  registerMeetingCaptureHandlers(
    () => (allowed ? [owner] : []),
    capture,
    () => {
      allowed = false;
      capture.release();
    }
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
  frame.url = `${APP_ORIGIN}/shell-approval`;
  await expect(status?.({ sender: owner, senderFrame: frame })).resolves.toEqual({
    ok: false,
    code: 'FORBIDDEN',
  });
  frame.url = `${APP_ORIGIN}/home`;
  await handlers.get('desktop:meeting:release')?.({ sender: owner, senderFrame: frame });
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
  expect(release).toHaveBeenCalledExactlyOnceWith(owner);
  contents.emit('did-navigate');
  expect(ready).toHaveBeenCalledExactlyOnceWith(owner);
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
