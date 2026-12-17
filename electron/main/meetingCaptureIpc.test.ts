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
    isDestroyed: vi.fn(() => false),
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
      'discardAndEnd',
      'devices',
      'set-input-device',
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
  const devices = handlers.get('desktop:meeting:devices');
  const setDevice = handlers.get('desktop:meeting:set-input-device');
  const context = { sender: owner, senderFrame: frame };
  const deviceId = '10000000-0000-4000-8000-000000000002';
  await expect(devices?.(context, 'id')).resolves.toEqual({ ok: true, value: null });
  await expect(setDevice?.(context, 'id', 1, deviceId)).resolves.toEqual({
    ok: true,
    value: false,
  });
  for (const args of [
    [],
    ['id', 1],
    ['id', 0, deviceId],
    ['id', 1, 'not-opaque'],
    ['id', 1, deviceId, null],
  ])
    await expect(setDevice?.(context, ...args)).resolves.toEqual({
      ok: false,
      code: 'BAD_ARGUMENTS',
    });
  await expect(devices?.(context, 'id', undefined)).resolves.toEqual({
    ok: false,
    code: 'BAD_ARGUMENTS',
  });
  await expect(devices?.({ ...context, senderFrame: { ...frame } }, 'id')).resolves.toEqual({
    ok: false,
    code: 'FORBIDDEN',
  });
  const discard = handlers.get('desktop:meeting:discardAndEnd');
  const control = vi.spyOn(capture, 'control');
  await expect(discard?.(context, 'id', 'extra')).resolves.toMatchObject({ code: 'BAD_ARGUMENTS' });
  await expect(discard?.({ ...context, senderFrame: { ...frame } }, 'id')).resolves.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect(control).not.toHaveBeenCalled();
  await expect(discard?.(context, 'id')).resolves.toMatchObject({ ok: true });
  expect(control).toHaveBeenCalledExactlyOnceWith('discardAndEnd', 'id');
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

  const event: MeetingCaptureEvent = {
    type: 'session-holding',
    sessionId: 'id',
    remainingMs: 9000,
  };
  sendMeetingCaptureEvent(owner, event);
  frame.url = `${APP_ORIGIN}/shell-approval`;
  sendMeetingCaptureEvent(owner, event);
  expect(frame.send).toHaveBeenCalledExactlyOnceWith('desktop:shell-event', {
    type: 'meeting-capture',
    event,
  });
});

it('pushes only to the current unblocked app main frame and drops navigation races', () => {
  const first = ownerFixture(),
    second = ownerFixture();
  const blocked = new WeakSet<Electron.WebContents>();
  let current = first.owner;
  const capture = new MeetingCaptureManager(undefined, {
    spawn: vi.fn(),
    emit: vi.fn(),
    openSettings: vi.fn(),
    focus: vi.fn(),
  });
  const install = vi.spyOn(capture, 'setLiveSink');
  registerMeetingCaptureHandlers(() => [current], capture, vi.fn(), vi.fn(), blocked);
  const sink = install.mock.calls[0]?.[0];
  const devices = {
    sessionId: 'id',
    revision: 1,
    running: false,
    selectedId: null,
    defaultId: null,
    suggestedId: null,
    devices: [],
  };
  const telemetry = {
    sessionId: 'id',
    revision: 1,
    micLevel: 0,
    remoteLevel: 0,
    micSilent: false,
    remoteSilent: false,
    checkSystemAudio: false,
  };
  expect(install).toHaveBeenCalledOnce();
  sink?.devices(devices);
  blocked.add(first.owner);
  sink?.telemetry(telemetry);
  current = second.owner;
  second.frame.origin = 'https://other.example';
  sink?.devices(devices);
  second.frame.origin = APP_ORIGIN;
  second.frame.url = `${APP_ORIGIN}/shell-approval`;
  sink?.devices(devices);
  second.frame.url = `${APP_ORIGIN}/home`;
  second.contents.isDestroyed.mockReturnValueOnce(true);
  sink?.devices(devices);
  second.frame.send.mockImplementationOnce(() => {
    throw new Error('Frame navigated');
  });
  expect(() => sink?.devices(devices)).not.toThrow();
  sink?.telemetry(telemetry);
  expect(first.frame.send.mock.calls).toEqual([['desktop:meeting:devices', devices]]);
  expect(second.frame.send.mock.calls).toEqual([
    ['desktop:meeting:devices', devices],
    ['desktop:meeting:telemetry', telemetry],
  ]);
});
