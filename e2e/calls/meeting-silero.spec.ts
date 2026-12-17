import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const SPEECH = readFileSync(new URL('../fixtures/agent-call-question.wav', import.meta.url));
const RATE = 16_000;
const PCM_START = SPEECH.indexOf('data', 36) + 8; // The fixture has a LIST chunk.
const SAMPLES = (SPEECH.length - PCM_START) / 2;
const speech = (i: number) => SPEECH.readInt16LE(PCM_START + 2 * i);
const tone = (hz: number, i: number) => Math.sin((2 * Math.PI * hz * i) / RATE);
const hum = (i: number) => 620 * tone(60, i) + 270 * tone(120, i);
const hiss = () => {
  let seed = 23;
  let smooth = 0;
  return () => {
    seed = (Math.imul(1_664_525, seed) + 1_013_904_223) >>> 0;
    smooth += 0.25 * (seed / 2 ** 31 - 1 - smooth);
    return 3_500 * smooth;
  };
};
// Keyboard-like broadband clicks with a low thud and uneven spacing.
const keys = new Float32Array(SAMPLES);
let keySeed = 87;
const random = () => {
  keySeed = (Math.imul(1_664_525, keySeed) + 1_013_904_223) >>> 0;
  return keySeed / 2 ** 32;
};
for (let at = 2_000; at + 640 < keys.length; at += 1_900 + Math.floor(2_100 * random())) {
  for (let j = 0; j < 640; j++) {
    keys[at + j] =
      12_000 * (2 * random() - 1) * Math.exp(-j / 24) + 6_000 * tone(180, j) * Math.exp(-j / 90);
  }
}
const clicks = (i: number) => keys[i] ?? 0;

const candidate = (
  name: string,
  source: 'self' | 'remote',
  count: number,
  sample: (index: number) => number
) => {
  const wav = Buffer.alloc(44 + count * 2);
  SPEECH.copy(wav, 0, 0, 36);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < count; i++) wav.writeInt16LE(Math.round(sample(i)), 44 + i * 2);
  return {
    name,
    source,
    wav: wav.toString('base64'),
    durationMs: Math.floor((count * 1_000) / RATE),
  };
};

test('filters completed macOS meeting candidates with the bundled model before posting speech', async ({
  page,
}) => {
  const files = new Set<string>();
  page.context().on('request', (request) => {
    if (/\.onnx$|\/ort-.*\.wasm$/.test(request.url())) files.add(new URL(request.url()).pathname);
  });
  const noise = [
    candidate('hum 60/120 Hz', 'self', 25 * RATE, hum),
    candidate('HVAC hiss', 'remote', 4 * RATE, hiss()),
    candidate('clicks', 'self', 4 * RATE, clicks),
    candidate('digital silence', 'remote', RATE, () => 0),
  ];
  const voiced = [
    candidate('fixture at baseline gain', 'self', SAMPLES, speech),
    candidate(
      '400 ms quiet speech fragment',
      'self',
      RATE * 0.4,
      (i) => speech(i + RATE * 0.08) * 0.1
    ),
    candidate(
      'quiet fixture with a softer tail',
      'remote',
      SAMPLES,
      (i) => speech(i) * (i < 3.75 * RATE ? 0.1 : 0.025)
    ),
    candidate(
      'speech overlapping hum and clicks',
      'remote',
      SAMPLES,
      (i) => speech(i) * 0.3 + hum(i) + clicks(i)
    ),
  ];
  await page.route('**/meeting-silero-fixture', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Meeting VAD</title>' })
  );
  await page.goto('/meeting-silero-fixture');
  const runs = await page.evaluate(
    async ([noiseOnly, mixed]) => {
      const callPath = '/src/app/calls/transcription/externalCall.ts';
      const spoolPath = '/src/app/calls/transcription/meetingSpool.ts';
      const { startExternalCall } = (await import(
        callPath
      )) as typeof import('../../src/app/calls/transcription/externalCall');
      const { createMeetingSpool } = (await import(
        spoolPath
      )) as typeof import('../../src/app/calls/transcription/meetingSpool');
      const run = async (items: readonly (typeof noiseOnly)[number][]) => {
        const session = {
          offerId: 'fixture',
          sessionId: 'fixture',
          bundleId: 'test.calls',
          appName: 'Test',
          pid: 42,
          destinationId: '!test:example.org',
          startedAtMs: Date.now(),
          paused: false,
        };
        const posts: {
          name: string;
          source: string;
          type: string;
          bytes: number;
          exact: boolean;
        }[] = [];
        let gaps = 0;
        let leaves = 0;
        const onGap = () => {
          gaps += 1;
        };
        const spool = createMeetingSpool(session, onGap);
        const call = startExternalCall({
          session,
          authorize: () => true,
          personalOnly: true,
          spool,
          onGap,
          onFailure: () => {
            throw new Error('Unexpected external call failure');
          },
          http: {
            request: <T>(path: string) => {
              if (path.endsWith('/leave')) leaves += 1;
              return Promise.resolve({
                call: {
                  id: 'fixture',
                  source: 'external',
                  roomId: session.destinationId,
                  endedAt: null,
                },
              } as T);
            },
            send: async (path, init) => {
              if (!path.endsWith('/speech') || init?.method !== 'POST')
                throw new Error('Unexpected request');
              const form = init.body as FormData;
              const id = Date.parse(String(form.get('startedAt'))) - session.startedAtMs;
              const item = items[id];
              if (!item) throw new Error('Unexpected timestamp');
              const audio = form.get('audio') as File;
              const original = atob(item.wav);
              const bytes = new Uint8Array(await audio.arrayBuffer());
              posts.push({
                name: item.name,
                source: String(form.get('source')),
                type: audio.type,
                bytes: bytes.length,
                exact:
                  bytes.length === original.length &&
                  bytes.every((value, i) => value === original.charCodeAt(i)),
              });
              return Response.json({ line: { kind: 'speech' } });
            },
          },
        });
        const start = performance.now();
        try {
          items.forEach(({ source, wav, durationMs }, i) => {
            call.push({
              type: 'audio-stretch',
              sessionId: session.sessionId,
              source,
              startedAtMs: session.startedAtMs + i,
              durationMs,
              wav: Uint8Array.from(atob(wav), (value) => value.charCodeAt(0)),
            });
          });
          while (spool.hasPending()) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          }
          const livePosts = posts.length;
          const liveGaps = gaps;
          const receipt = await call.finish();
          if (posts.length !== livePosts || gaps !== liveGaps)
            throw new Error('Stop changed delivery after the live drain');
          return { posts, gaps, leaves, receipt, ms: Math.round(performance.now() - start) };
        } finally {
          call.dispose();
        }
      };
      return [await run(noiseOnly), await run(mixed)];
    },
    [noise, [noise[2]!, ...voiced]] as const
  );
  console.log('macOS meeting candidate results:', JSON.stringify(runs));
  expect(runs[0]).toMatchObject({ posts: [], gaps: 0, leaves: 1, receipt: 'empty' });
  expect(runs[1]).toMatchObject({ gaps: 0, leaves: 1, receipt: { callId: 'fixture' } });
  expect(runs[1]?.posts.sort((a, b) => a.name.localeCompare(b.name))).toEqual(
    voiced
      .map(({ name, source, wav }) => ({
        name,
        source,
        type: 'audio/wav',
        bytes: Buffer.from(wav, 'base64').length,
        exact: true,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  );
  expect([...files].map((path) => path.split('/').at(-1)).sort()).toEqual([
    'ort-wasm-simd-threaded.wasm',
    'silero_vad_legacy.onnx',
  ]);
});
