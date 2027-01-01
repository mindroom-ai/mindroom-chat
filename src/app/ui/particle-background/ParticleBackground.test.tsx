import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MindRoomParticleBackground, resolveMindRoomParticleCount } from './ParticleBackground';
import { PARTICLE_THEMES } from './particleBackgroundTheme';

vi.mock('@basnijholt/particular-drift/react', () => ({
  ParticularDriftCanvas: ({
    className,
    options,
    style,
  }: {
    className?: string;
    options?: unknown;
    style?: React.CSSProperties;
  }) => React.createElement('canvas', { className, 'data-options': options, style }),
}));

vi.mock('./ParticleBackground.css', () => ({
  ParticleBackground: 'particle-background',
  ParticleBackgroundFixed: 'particle-background-fixed',
  ParticleCanvas: 'particle-canvas',
}));

// `getContext` stands in for the browser's WebGL2: null when the browser reports a major
// performance caveat, as Chromium does for its software fallback.
const stubWebGL2 = (
  getContext: (type: string, attributes?: object) => unknown,
  themeClasses: ReadonlySet<string> = new Set()
) =>
  vi.stubGlobal('document', {
    createElement: () => ({ getContext }),
    documentElement: {
      classList: { contains: (name: string) => themeClasses.has(name) },
      style: { getPropertyValue: () => '' },
    },
  });

describe('MindRoomParticleBackground', () => {
  beforeEach(() => {
    stubWebGL2(() => ({ getExtension: () => ({ loseContext: () => undefined }) }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps pointer interaction enabled for direct touch gestures', async () => {
    let renderer: ReactTestRenderer;

    await act(async () => {
      renderer = create(<MindRoomParticleBackground />);
    });

    const canvas = renderer!.root.findByType('canvas');
    expect(canvas.props.className).toBe('particle-canvas');
    expect(canvas.props['data-options']).toMatchObject({
      interactive: true,
      cursorMode: 'repel',
      backgroundColor: PARTICLE_THEMES.light.backgroundColor,
      particleColor: PARTICLE_THEMES.light.particleColor,
      particleCount: 80000,
      maxDevicePixelRatio: 1.25,
    });
    expect(canvas.props['data-options']).not.toHaveProperty('maxFramesPerSecond');
  });

  it('can carry its layout styles across a document portal', async () => {
    let renderer: ReactTestRenderer;

    await act(async () => {
      renderer = create(<MindRoomParticleBackground selfContained />);
    });

    const background = renderer!.root.findByType('div');
    const canvas = renderer!.root.findByType('canvas');

    expect(background.props.style).toMatchObject({
      position: 'absolute',
      inset: 0,
      pointerEvents: 'none',
    });
    expect(canvas.props.style).toMatchObject({
      width: '100%',
      height: '100%',
      pointerEvents: 'auto',
      touchAction: 'none',
    });
  });

  it('skips the WebGL probe and canvas while reduced motion is active', async () => {
    const motion = Object.assign(new EventTarget(), { matches: true });
    const subscribe = vi.spyOn(motion, 'addEventListener');
    const unsubscribe = vi.spyOn(motion, 'removeEventListener');
    vi.stubGlobal('window', {
      matchMedia: (query: string) =>
        query === '(prefers-reduced-motion: reduce)' ? motion : { matches: false },
    });
    const getContext = vi.fn(() => null);
    stubWebGL2(getContext, new Set(['green-theme']));
    let renderer: ReactTestRenderer;
    await act(async () => {
      renderer = create(<MindRoomParticleBackground position="fixed" selfContained />);
    });

    expect(getContext).not.toHaveBeenCalled();
    expect(renderer!.root.findAllByType('canvas')).toHaveLength(0);
    const background = renderer!.root.findByType('div');
    expect(background.props.style).toMatchObject({
      position: 'fixed',
      inset: 0,
      pointerEvents: 'none',
      background: PARTICLE_THEMES.green.backgroundRadialGradient,
    });

    await act(async () => {
      motion.matches = false;
      motion.dispatchEvent(new Event('change'));
    });
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findByType('canvas').props['data-options']).toMatchObject({
      interactive: true,
    });

    act(() => {
      motion.matches = true;
      motion.dispatchEvent(new Event('change'));
    });
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findAllByType('canvas')).toHaveLength(0);
    expect(renderer!.root.findByType('div')).toBe(background);

    act(() => renderer!.unmount());
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe.mock.calls).toEqual(subscribe.mock.calls);
  });

  it('animates fewer particles when the browser reports a WebGL2 performance caveat', async () => {
    const getContext = vi.fn(() => null);
    stubWebGL2(getContext);
    let renderer: ReactTestRenderer;

    await act(async () => {
      renderer = create(<MindRoomParticleBackground />);
    });

    expect(getContext).toHaveBeenCalledWith('webgl2', { failIfMajorPerformanceCaveat: true });
    expect(renderer!.root.findByType('canvas').props['data-options']).toMatchObject({
      particleCount: 10000,
      particleSize: 1.125,
      particleOpacity: 0.7,
      maxDevicePixelRatio: 0.75,
      maxFramesPerSecond: 30,
    });
  });

  it('matches the active html theme class and updates live on class changes', async () => {
    const classes = new Set(['green-theme']);
    stubWebGL2(() => ({ getExtension: () => ({ loseContext: () => undefined }) }), classes);
    let notifyMutation: (() => void) | undefined;
    const onDisconnect = vi.fn();
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(callback: () => void) {
          notifyMutation = callback;
        }
        observe() {}
        disconnect = onDisconnect;
      }
    );

    let renderer: ReactTestRenderer;
    await act(async () => {
      renderer = create(<MindRoomParticleBackground selfContained />);
    });

    expect(renderer!.root.findByType('canvas').props['data-options']).toMatchObject({
      backgroundColor: PARTICLE_THEMES.green.backgroundColor,
      particleColor: PARTICLE_THEMES.green.particleColor,
    });
    expect(renderer!.root.findByType('div').props.style).toMatchObject({
      background: PARTICLE_THEMES.green.backgroundRadialGradient,
    });

    classes.clear();
    classes.add('sakura-theme');
    act(() => {
      notifyMutation?.();
    });

    expect(renderer!.root.findByType('canvas').props['data-options']).toMatchObject({
      backgroundColor: PARTICLE_THEMES.sakura.backgroundColor,
      particleColor: PARTICLE_THEMES.sakura.particleColor,
    });
    expect(renderer!.root.findByType('div').props.style).toMatchObject({
      background: PARTICLE_THEMES.sakura.backgroundRadialGradient,
    });

    act(() => {
      renderer!.unmount();
    });
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  describe('particle count where WebGL2 runs on the GPU', () => {
    const stubScreen = (screen: {
      coarse?: boolean;
      devicePixelRatio?: number;
      width?: number;
      height?: number;
    }) =>
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: screen.coarse ?? false }),
        devicePixelRatio: screen.devicePixelRatio ?? 1,
        innerWidth: screen.width ?? 1440,
        innerHeight: screen.height ?? 900,
        navigator: { hardwareConcurrency: 4 },
      });

    it('animates the most particles on a desktop screen', () => {
      stubScreen({});
      expect(resolveMindRoomParticleCount()).toBe(120000);
    });

    it('animates fewer on a dense or very large screen', () => {
      stubScreen({ devicePixelRatio: 2, width: 1280, height: 720 });
      expect(resolveMindRoomParticleCount()).toBe(80000);
      stubScreen({ width: 2560, height: 1600 });
      expect(resolveMindRoomParticleCount()).toBe(80000);
    });

    it('animates the fewest on a touch screen', () => {
      stubScreen({ coarse: true, devicePixelRatio: 3 });
      expect(resolveMindRoomParticleCount()).toBe(40000);
    });
  });
});
