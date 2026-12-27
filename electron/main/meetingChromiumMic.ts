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

// One memory-only partition and one document per live producer. Destroying it revokes
// permission, pending getUserMedia, and late messages together.
export function createMeetingChromiumMic(): PrepareMeetingMic {
  let partition: Electron.Session | undefined;
  let current: Electron.WebContents | undefined;
  let mayOpen = false;
  const micAuthorized = () => systemPreferences.getMediaAccessStatus('microphone') === 'granted';
  return (request, receive) => {
    if (current || !micAuthorized()) throw new Error('Meeting microphone not authorized');
    if (!partition) {
      partition = session.fromPartition('meeting-microphone');
      serveMeetingMicDocument(partition.protocol);
      guardMeetingMicSession(
        partition,
        () => current,
        () => mayOpen && micAuthorized()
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
    let frame: Electron.WebFrameMain | undefined;
    let bound = false;
    const authorized = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
      current === contents &&
      event.sender === contents &&
      frame !== undefined &&
      event.senderFrame === frame &&
      frame === contents.mainFrame &&
      frame.origin === MEETING_MIC_ORIGIN &&
      frame.url === MEETING_MIC_URL;
    const close = () => {
      if (current === contents) {
        current = undefined;
        mayOpen = false;
      }
      if (!win.isDestroyed()) win.destroy();
    };
    const fail = () => {
      if (current !== contents) return;
      close();
      receive({ type: 'failed' });
    };
    guardWebContents(contents, () => false);
    contents.on('will-frame-navigate', (event) => event.preventDefault());
    contents.on('did-start-navigation', () => {
      if (frame) fail();
    });
    contents.once('render-process-gone', fail);
    contents.once('destroyed', fail);
    contents.ipc.on(ipc.clock, (event) => {
      event.returnValue =
        authorized(event) && mayOpen ? Number(process.hrtime.bigint()) / 1e9 : null;
    });
    contents.ipc.on(ipc.event, (event, message: unknown) => {
      if (!authorized(event) || !isRecord(message)) return;
      if (message.type === 'failed') {
        fail();
        return;
      }
      if (message.type === 'bound' && !bound) {
        bound = true;
        receive({ type: 'bound' });
      }
    });
    contents.ipc.handle(ipc.frame, (event, message: unknown) => {
      if (authorized(event) && mayOpen && isRecord(message)) {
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
        if (current !== contents || !frame || !bound || mayOpen) return;
        if (!micAuthorized()) {
          fail();
          return;
        }
        mayOpen = true;
        try {
          frame.send(ipc.open);
        } catch {
          fail();
        }
      },
      close,
    };
  };
}
