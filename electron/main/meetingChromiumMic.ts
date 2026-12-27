import path from 'node:path';
import { BrowserWindow, session, systemPreferences } from 'electron';
import { isRecord } from '../../src/app/lib/isRecord';
import {
  meetingMicChannels as ipc,
  type MeetingMicEvent,
  type MeetingMicRequest,
} from '../meetingMicWire';
import { MEETING_MIC_ORIGIN, MEETING_MIC_URL, serveMeetingMicDocument } from './bundleProtocol';
import { guardMeetingMicSession, guardWebContents } from './security';

export type MeetingMicDocument = { open(): void; close(): void };
export type PrepareMeetingMic = (
  request: MeetingMicRequest,
  receive: (event: MeetingMicEvent) => void
) => MeetingMicDocument;

// One memory-only partition and one document per live producer.
export function createMeetingChromiumMic(): PrepareMeetingMic {
  let partition: Electron.Session | undefined;
  let current: Electron.WebContents | undefined;
  let access: 'binding' | 'open' | 'closed' | 'failed' = 'binding';
  const micAuthorized = () => systemPreferences.getMediaAccessStatus('microphone') === 'granted';
  return (request, receive) => {
    if (current || !micAuthorized()) throw new Error('Meeting microphone not authorized');
    if (!partition) {
      partition = session.fromPartition('meeting-microphone');
      serveMeetingMicDocument(partition.protocol);
      guardMeetingMicSession(
        partition,
        () => (access === 'binding' || access === 'open' ? current : undefined),
        () => access === 'open' && micAuthorized()
      );
    }
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        session: partition,
        preload: path.join(__dirname, 'meetingMicPreload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        backgroundThrottling: false,
      },
    });
    const contents = win.webContents;
    current = contents;
    access = 'binding';
    let frame: Electron.WebFrameMain | undefined;
    let bound = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const authorized = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
      current === contents &&
      event.sender === contents &&
      frame !== undefined &&
      event.senderFrame === frame &&
      frame === contents.mainFrame &&
      frame.origin === MEETING_MIC_ORIGIN &&
      frame.url === MEETING_MIC_URL;
    const destroy = () => {
      if (!win.isDestroyed()) win.destroy();
    };
    const finish = (type: 'closed' | 'failed') => {
      if (current !== contents) return;
      current = undefined;
      clearTimeout(timeout);
      destroy();
      receive({ type });
    };
    const close = (reason: 'closed' | 'failed') => {
      if (current !== contents) return;
      if (access !== 'failed') access = reason;
      if (timeout) return;
      if (!frame) return finish(reason); // The preload never received an acquisition request.
      // A window destroy request is not proof of release. Terminate the private renderer
      // on timeout, then destroy the window on confirmed renderer exit.
      timeout = setTimeout(() => {
        if (!contents.isDestroyed()) contents.forcefullyCrashRenderer();
      }, 500).unref();
      try {
        frame.send(ipc.close, request.generation);
      } catch {
        // The pinned frame may already be detaching.
      }
    };
    const fail = () => close('failed');
    guardWebContents(contents, () => false);
    contents.on('will-frame-navigate', (event) => event.preventDefault());
    contents.on('did-start-navigation', () => {
      if (frame) fail();
    });
    contents.once('render-process-gone', () => finish('failed'));
    contents.ipc.on(ipc.clock, (event) => {
      event.returnValue =
        authorized(event) && access === 'open' ? Number(process.hrtime.bigint()) / 1e9 : null;
    });
    contents.ipc.on(ipc.event, (event, message: unknown) => {
      if (!authorized(event) || !isRecord(message)) return;
      if (message.type === 'failed') {
        fail();
        return;
      }
      if (message.type === 'closed' && timeout && message.generation === request.generation) {
        finish(access === 'failed' ? 'failed' : 'closed');
      } else if (message.type === 'bound' && access === 'binding' && !bound) {
        bound = true;
        receive({ type: 'bound' });
      }
    });
    contents.ipc.handle(ipc.frame, (event, message: unknown) => {
      if (authorized(event) && access === 'open' && isRecord(message)) {
        const { hostTime, rate, samples } = message;
        if (
          typeof hostTime !== 'number' ||
          !Number.isFinite(hostTime) ||
          typeof rate !== 'number' ||
          !Number.isInteger(rate) ||
          rate < 8000 ||
          rate > 192000 ||
          !(samples instanceof Float32Array) ||
          samples.length < 1 ||
          samples.length > 8192
        ) {
          fail();
          return;
        }
        receive({ type: 'frame', frame: { hostTime, rate, samples } });
      }
    });
    void win
      .loadURL(MEETING_MIC_URL)
      .then(() => {
        if (current !== contents) return;
        frame = contents.mainFrame;
        frame.send(ipc.prepare, request);
      })
      .catch(fail);
    return {
      open() {
        if (current !== contents || !frame || !bound || access !== 'binding') return;
        if (!micAuthorized()) {
          fail();
          return;
        }
        access = 'open';
        try {
          frame.send(ipc.open);
        } catch {
          fail();
        }
      },
      close: () => close('closed'),
    };
  };
}
