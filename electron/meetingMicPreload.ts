import { ipcRenderer } from 'electron';
import { acquireMeetingMic, calibrateMeetingMicClock, matchMeetingMic } from './meetingMicInput';
import { meetingMicChannels as ipc, type MeetingMicRequest } from './meetingMicWire';

// Chromium exposes the audio processor on Window, alongside the video API.
declare const MediaStreamTrackProcessor: new (options: {
  track: MediaStreamTrack;
  maxBufferSize: number;
}) => {
  readonly readable: ReadableStream<AudioData>;
};

const abort = new AbortController();
const send = (type: 'bound' | 'failed') => ipcRenderer.send(ipc.event, { type });
let track: MediaStreamTrack | undefined;
let acquisition: Promise<void> | undefined;
const stop = () => {
  if (abort.signal.aborted) return;
  abort.abort();
  track?.stop();
};
const fail = () => {
  if (abort.signal.aborted) return;
  stop();
  send('failed');
};
window.addEventListener('pagehide', stop, { once: true });

async function capture(request: MeetingMicRequest, exact: string) {
  if (abort.signal.aborted) return;
  if (typeof MediaStreamTrackProcessor !== 'function') throw new Error('No microphone processor');
  const clock = calibrateMeetingMicClock((): unknown => ipcRenderer.sendSync(ipc.clock));
  if (clock === undefined) throw new Error('No microphone clock');
  acquisition = acquireMeetingMic(navigator.mediaDevices, request, abort.signal, exact).then(
    (input) => {
      if (abort.signal.aborted) input.stop();
      else track = input;
    }
  );
  await acquisition;
  if (!track || abort.signal.aborted) return;
  track.addEventListener('ended', fail, { once: true });
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 8 }).readable.getReader();
  try {
    while (!abort.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      try {
        if (abort.signal.aborted) break;
        if (value.numberOfChannels !== 1 || value.numberOfFrames < 1 || value.numberOfFrames > 8192)
          throw new Error('Unexpected microphone PCM');
        const samples = new Float32Array(value.numberOfFrames);
        value.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        // Await each delivery so a stalled main process cannot accumulate unbounded PCM in IPC.
        await ipcRenderer.invoke(ipc.frame, {
          hostTime: clock + value.timestamp / 1_000_000,
          rate: value.sampleRate,
          samples,
        });
      } finally {
        value.close();
      }
    }
  } finally {
    await reader.cancel();
  }
  fail();
}

ipcRenderer.once(ipc.prepare, (_event, request: MeetingMicRequest) => {
  const release = async (generation: unknown) => {
    if (generation !== request.generation) return;
    stop();
    await acquisition?.catch(() => undefined);
    ipcRenderer.send(ipc.event, { type: 'closed', generation });
  };
  ipcRenderer.on(ipc.close, (_event, generation: unknown) => void release(generation));
  // No default/probe stream, even if Chromium withholds labels.
  const devices = navigator.mediaDevices;
  devices.addEventListener('devicechange', () => {
    // Revoke before acquisition if the browser's inventory changed. After open, tolerate
    // unrelated inventory changes only if the very same exact input is still provable.
    if (!track) fail();
    else
      void matchMeetingMic(devices, request).then((id) => {
        if (id !== track?.getSettings().deviceId) fail();
      }, fail);
  });
  void matchMeetingMic(devices, request).then((id) => {
    if (!id || abort.signal.aborted) {
      fail();
      return;
    }
    ipcRenderer.once(ipc.open, () => {
      void capture(request, id).catch(fail);
    });
    send('bound');
  }, fail);
});
