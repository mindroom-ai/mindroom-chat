// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BAR_REST_SCALE, SPECTRUM_BAR_COUNT } from './audioSpectrum';
import { VoiceWaveformBars } from './VoiceWaveformBars';

const makeTrack = (id: string) =>
  Object.assign(new EventTarget(), {
    id,
    kind: 'audio',
    readyState: 'live',
    stop: vi.fn(),
  }) as unknown as MediaStreamTrack & {
    readyState: MediaStreamTrackState;
    stop: ReturnType<typeof vi.fn>;
  };

const scaleOf = (el: Element | null | undefined) =>
  Number.parseFloat(
    /scaleY\(([^)]+)\)/.exec((el as HTMLElement | null | undefined)?.style.transform ?? '')?.[1] ??
      'NaN'
  );

describe('VoiceWaveformBars', () => {
  let contexts: FakeAudioContext[] = [];
  let sinks: FakeAudio[] = [];
  let rejectPlay = false;
  let bins = new Uint8Array(512);
  let startState: AudioContextState | 'interrupted' = 'running';
  let resumeSucceeds = true;
  let rafs = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  let reducedMotion = false;

  class FakeMediaStream {
    constructor(readonly tracks: MediaStreamTrack[]) {}
  }

  class FakeAudio {
    muted = false;
    stream: MediaStream | null = null;
    mutedAtAssignment = false;
    set srcObject(stream: MediaStream | null) {
      this.stream = stream;
      if (stream) this.mutedAtAssignment = this.muted;
    }
    play = vi.fn(async () => {
      if (rejectPlay) throw new DOMException('Autoplay blocked', 'NotAllowedError');
    });
    pause = vi.fn();
    constructor() {
      sinks.push(this);
    }
  }

  class FakeAudioContext {
    sampleRate = 48_000;
    state: AudioContextState | 'interrupted' = startState;
    onstatechange: (() => void) | null = null;
    sources: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> =
      [];
    analyser = {
      fftSize: 2048,
      minDecibels: -100,
      maxDecibels: -30,
      smoothingTimeConstant: 0.8,
      get frequencyBinCount() {
        return this.fftSize / 2;
      },
      connect: vi.fn(),
      getByteFrequencyData: vi.fn((out: Uint8Array) => out.set(bins.subarray(0, out.length))),
    };
    createAnalyser = vi.fn(() => this.analyser);
    createMediaStreamSource = vi.fn((_stream: MediaStream) => {
      const source = { connect: vi.fn(), disconnect: vi.fn() };
      this.sources.push(source);
      return source;
    });
    resume = vi.fn(async () => {
      if (resumeSucceeds) this.state = 'running';
    });
    close = vi.fn(async () => {
      this.state = 'closed';
      this.onstatechange?.();
    });
    constructor() {
      contexts.push(this);
    }
  }

  const flush = (now: number) => {
    const pending = [...rafs.values()];
    rafs.clear();
    pending.forEach((cb) => cb(now));
  };
  const setTone = (freqHz: number) => {
    bins.fill(0);
    bins[Math.round((freqHz * 1024) / 48_000)] = 240;
  };
  const setHidden = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    contexts = [];
    sinks = [];
    rejectPlay = false;
    vi.stubGlobal('Audio', FakeAudio);
    bins = new Uint8Array(512);
    startState = 'running';
    resumeSucceeds = true;
    rafs = new Map();
    nextRaf = 1;
    reducedMotion = false;
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRaf++;
      rafs.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => rafs.delete(id));
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)' && reducedMotion,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders 5 bars at rest with no AudioContext or rAF when track is absent', () => {
    const { container } = render(<VoiceWaveformBars source="none" speaking={false} />);
    const bars = container.querySelectorAll<HTMLElement>('[data-call-voice-bar]');
    expect(bars).toHaveLength(SPECTRUM_BAR_COUNT);
    expect(
      container.querySelector('[data-call-voice-bars]')?.getAttribute('data-audio-active')
    ).toBe('false');
    expect(contexts).toHaveLength(0);
    expect(sinks).toHaveLength(0);
    expect(rafs.size).toBe(0);
    bars.forEach((bar) => expect(bar.style.transform).toBe(''));
  });

  it('peaks leftmost bar on bass and rightmost on treble without connecting analyser to destination', () => {
    const { container } = render(
      <VoiceWaveformBars track={makeTrack('r1')} source="remote" speaking />
    );
    const root = container.querySelector<HTMLElement>('[data-call-voice-bars]');
    const bars = container.querySelectorAll('[data-call-voice-bar]');
    expect(contexts[0]?.analyser.connect).not.toHaveBeenCalled();

    setTone(120);
    flush(16);
    flush(48);
    expect(root?.dataset.audioActive).toBe('true');
    expect(scaleOf(bars[0])).toBeGreaterThan(0.6);
    expect(scaleOf(bars[4])).toBeCloseTo(BAR_REST_SCALE, 3);

    setTone(5000);
    for (let t = 80; t <= 480; t += 40) flush(t);
    expect(scaleOf(bars[4])).toBeGreaterThan(scaleOf(bars[0]));
    expect(scaleOf(bars[4])).toBeGreaterThan(0.6);
  });

  it('reuses one AudioContext across track switches, disconnects old source, and closes on unmount', () => {
    const trackA = makeTrack('a');
    const trackB = makeTrack('b');
    const { rerender, unmount } = render(
      <VoiceWaveformBars track={trackA} source="local" speaking={false} />
    );
    const ctx = contexts[0]!;
    rerender(<VoiceWaveformBars track={trackB} source="remote" speaking />);

    expect(contexts).toHaveLength(1);
    expect(ctx.sources[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(trackA.stop).not.toHaveBeenCalled();

    unmount();
    expect(ctx.sources[1]?.disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(trackB.stop).not.toHaveBeenCalled();
  });

  it('only plays a muted, detached sink for a live remote track and cleans it up independently', async () => {
    const trackA = makeTrack('a');
    const trackB = makeTrack('b');
    rejectPlay = true;
    const { rerender, unmount, container } = render(
      <VoiceWaveformBars track={trackA} source="local" speaking />
    );
    expect(sinks).toHaveLength(0);

    rerender(<VoiceWaveformBars track={trackA} source="remote" speaking />);
    const sinkA = sinks[0]!;
    expect(sinkA.mutedAtAssignment).toBe(true);
    expect(sinkA.muted).toBe(true);
    expect(sinkA.stream).toBe(contexts[0]?.createMediaStreamSource.mock.calls[1]?.[0]);
    expect(sinkA.play).toHaveBeenCalledTimes(1);
    expect(container.querySelector('audio')).toBeNull();
    await Promise.resolve();

    rerender(<VoiceWaveformBars track={trackB} source="remote" speaking />);
    expect(sinkA.pause).toHaveBeenCalledTimes(1);
    expect(sinkA.stream).toBeNull();
    const sinkB = sinks[1]!;
    expect(sinkB.mutedAtAssignment).toBe(true);
    trackB.readyState = 'ended';
    trackB.dispatchEvent(new Event('ended'));
    expect(sinkB.pause).toHaveBeenCalledTimes(1);
    expect(sinkB.stream).toBeNull();

    rerender(<VoiceWaveformBars track={trackA} source="remote" speaking />);
    expect(sinkB.pause).toHaveBeenCalledTimes(1);
    const sinkC = sinks[2]!;
    unmount();
    expect(sinkC.pause).toHaveBeenCalledTimes(1);
    expect(sinkC.stream).toBeNull();
    expect(trackA.stop).not.toHaveBeenCalled();
    expect(trackB.stop).not.toHaveBeenCalled();
  });

  it('resets bars and stops rAF on ended or cleared track, and pauses rAF while hidden', () => {
    const track = makeTrack('m1');
    const { container, rerender } = render(
      <VoiceWaveformBars track={track} source="local" speaking />
    );
    const root = container.querySelector<HTMLElement>('[data-call-voice-bars]');
    const bars = container.querySelectorAll('[data-call-voice-bar]');

    setTone(1000);
    flush(16);
    expect(root?.dataset.audioActive).toBe('true');

    setHidden(true);
    expect(rafs.size).toBe(0);
    setHidden(false);
    expect(rafs.size).toBe(1);

    track.readyState = 'ended';
    track.dispatchEvent(new Event('ended'));
    expect(rafs.size).toBe(0);
    expect(root?.dataset.audioActive).toBe('false');
    bars.forEach((bar) => expect((bar as HTMLElement).style.transform).toBe(''));

    rerender(<VoiceWaveformBars track={makeTrack('m2')} source="local" speaking />);
    expect(rafs.size).toBe(1);
    rerender(<VoiceWaveformBars track={undefined} source="none" speaking={false} />);
    expect(rafs.size).toBe(0);
    expect(root?.dataset.audioActive).toBe('false');
  });

  it('resumes suspended and iOS interrupted contexts via keepAudioContextRunning and cleans up on unmount', () => {
    startState = 'suspended';
    resumeSucceeds = false;
    const { unmount } = render(
      <VoiceWaveformBars track={makeTrack('s1')} source="remote" speaking />
    );
    const ctx = contexts[0]!;

    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.onstatechange).toEqual(expect.any(Function));
    window.dispatchEvent(new Event('pointerdown'));
    expect(ctx.resume).toHaveBeenCalledTimes(2);

    resumeSucceeds = true;
    window.dispatchEvent(new Event('click'));
    expect(ctx.resume).toHaveBeenCalledTimes(3);
    expect(ctx.state).toBe('running');

    // iOS Safari interruption transitions to 'interrupted'; onstatechange and gestures resume it.
    resumeSucceeds = false;
    ctx.state = 'interrupted';
    ctx.onstatechange?.();
    expect(ctx.resume).toHaveBeenCalledTimes(4);

    resumeSucceeds = true;
    window.dispatchEvent(new Event('touchend'));
    expect(ctx.resume).toHaveBeenCalledTimes(5);
    expect(ctx.state).toBe('running');

    // Unmount clears onstatechange and gesture listeners before closing the AudioContext.
    unmount();
    expect(ctx.onstatechange).toBeNull();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('click'));
    window.dispatchEvent(new Event('keydown'));
    expect(ctx.resume).toHaveBeenCalledTimes(5);
  });

  it('keeps bars still under prefers-reduced-motion while toggling data-audio-active at ~100ms', () => {
    reducedMotion = true;
    const { container } = render(
      <VoiceWaveformBars track={makeTrack('rm1')} source="remote" speaking />
    );
    const root = container.querySelector<HTMLElement>('[data-call-voice-bars]');
    const bars = container.querySelectorAll<HTMLElement>('[data-call-voice-bar]');
    const ctx = contexts[0]!;

    setTone(120);
    flush(0);
    expect(root?.dataset.audioActive).toBe('true');
    bars.forEach((bar) => expect(bar.style.transform).toBe(''));

    // Within 100ms window, analyser is not re-polled.
    bins.fill(0);
    flush(50);
    expect(ctx.analyser.getByteFrequencyData).toHaveBeenCalledTimes(1);
    expect(root?.dataset.audioActive).toBe('true');

    // Continued silence across 100ms polls flips data-audio-active back to false without moving bars.
    for (let t = 100; t <= 700; t += 100) flush(t);
    expect(root?.dataset.audioActive).toBe('false');
    bars.forEach((bar) => expect(bar.style.transform).toBe(''));
  });

  it('keeps direction ltr under dir=rtl and static reduced-motion bar height in CallStage.css', async () => {
    const { container } = render(
      <div dir="rtl">
        <VoiceWaveformBars source="none" speaking={false} />
      </div>
    );
    const root = container.querySelector<HTMLElement>('[data-call-voice-bars]');
    expect(
      Array.from(container.querySelectorAll('[data-call-voice-bar]'), (el) =>
        el.getAttribute('data-call-voice-bar')
      )
    ).toEqual(['0', '1', '2', '3', '4']);

    vi.resetModules();
    const adapter = await import('@vanilla-extract/css/adapter');
    const rules: Array<{ selector: string; rule?: Record<string, unknown> }> = [];
    adapter.setAdapter({
      appendCss: (css) =>
        rules.push(css as unknown as { selector: string; rule?: Record<string, unknown> }),
      registerClassName: () => undefined,
      registerComposition: () => undefined,
      markCompositionUsed: () => undefined,
      onEndFileScope: () => undefined,
      getIdentOption: () => 'debug',
    });
    try {
      const css = await import('./CallStage.css');
      const barsClasses = new Set(css.VoiceBars.split(' ').map((name) => `.${name}`));
      const barsRules = rules.filter(
        (entry) =>
          barsClasses.has(entry.selector) || css.VoiceBars.split(' ').includes(entry.selector)
      );
      expect(barsRules.some((entry) => entry.rule?.direction === 'ltr')).toBe(true);
      const barRule = rules.find(
        (entry) => entry.selector === css.VoiceBar || entry.selector === `.${css.VoiceBar}`
      )?.rule;
      expect(barRule?.['@media']).toEqual({
        '(prefers-reduced-motion: reduce)': { transform: 'scaleY(0.5)' },
      });
      expect(root?.className).toBeTruthy();
    } finally {
      adapter.removeAdapter();
    }
  });
});
