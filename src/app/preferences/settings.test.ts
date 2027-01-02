import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

let storageValue: string | null = null;

beforeAll(() => {
  globalThis.localStorage = {
    getItem: (key) => (key === 'settings' ? storageValue : null),
    setItem: (key, value) => {
      if (key === 'settings') storageValue = value;
    },
    removeItem: () => undefined,
    clear: () => undefined,
    length: 0,
    key: () => null,
  };
});

afterEach(() => {
  storageValue = null;
});

describe('settings ownership', () => {
  it('does not own MindRoom pagination policy in generic settings state', () => {
    const source = readFileSync(new URL('./settings.ts', import.meta.url), 'utf8');

    expect(source).not.toContain('DEFAULT_PAGINATION_LIMIT');
    expect(source).not.toContain('sanitizePaginationLimit');
    expect(source).not.toContain('paginationLimit:');
    expect(source).not.toContain('../event-store/cache/preloadSettings');
    expect(source).not.toContain('../event-store/engine/prefetchSettings');
  });
});

describe('getSettings', () => {
  it('falls back to defaults when stored settings JSON is malformed', async () => {
    const { getSettings } = await import('./settings');
    storageValue = '{not json}';

    expect(() => getSettings()).not.toThrow();
    expect(getSettings().useSystemTheme).toBe(true);

    storageValue = null;
  });

  it.each([
    [{ useSystemTheme: true, pageZoom: 90 }, undefined],
    [{ useSystemTheme: false }, true],
    [{ themeId: 'green-theme' }, true],
    [{ lightThemeId: 'silver-theme', darkThemeId: 'green-theme' }, true],
    [{ themeId: 'green-theme', applyThemeToConversations: false }, false],
    [{ themeId: 'green-theme', applyThemeToConversations: null }, undefined],
    [{ themeId: 'green-theme', applyThemeToConversations: 'false' }, undefined],
  ] as const)('migrates stored %j to apply theme to conversations = %s', async (raw, expected) => {
    const { getSettings } = await import('./settings');
    storageValue = JSON.stringify(raw);
    expect(getSettings().applyThemeToConversations).toBe(expected);
    expect(storageValue).toBe(JSON.stringify(raw));
  });

  it('keeps conversation defaults unset through unrelated writes and a new workspace pick', async () => {
    const { getSettings, setSettings } = await import('./settings');
    setSettings({ ...getSettings(), pageZoom: 90 });
    expect(JSON.parse(storageValue ?? '{}')).toHaveProperty('applyThemeToConversations', null);
    expect(JSON.parse(storageValue ?? '{}')).not.toHaveProperty('conversationAppearance');
    setSettings({ ...getSettings(), themeId: 'green-theme', useSystemTheme: false });
    expect(getSettings()).toMatchObject({
      themeId: 'green-theme',
      useSystemTheme: false,
      applyThemeToConversations: undefined,
      conversationAppearance: undefined,
    });
  });

  it('turns the voice key on until the person switches it off', async () => {
    const { getSettings } = await import('./settings');
    storageValue = null;

    expect(getSettings().voiceHoldShortcut).toBe(true);
  });

  it.each(['showToolCalls', 'showUsageDetails', 'autoZipLargeFiles'] as const)(
    'defaults %s to false',
    async (key) => {
      const { getSettings } = await import('./settings');
      storageValue = null;

      expect(getSettings()[key]).toBe(false);
    }
  );

  it('persists autoZipLargeFiles as a boolean', async () => {
    const { getSettings } = await import('./settings');
    for (const [raw, expected] of [
      [true, true],
      [false, false],
      [0, false],
    ] as const) {
      storageValue = JSON.stringify({ autoZipLargeFiles: raw });
      expect(getSettings().autoZipLargeFiles).toBe(expected);
    }
    storageValue = null;
  });

  it.each([false, true, undefined])('keeps a stored hideThreadFilterBar of %s', async (hidden) => {
    const { getSettings, setSettings } = await import('./settings');
    storageValue = JSON.stringify({ hideThreadFilterBar: hidden });

    const settings = getSettings();
    expect(settings.hideThreadFilterBar).toBe(hidden);
    expect(setSettings({ ...settings, pageZoom: 90 })).toBe(true);
    if (hidden === undefined) expect(storageValue).not.toContain('"hideThreadFilterBar"');
    else expect(JSON.parse(storageValue ?? '{}')).toHaveProperty('hideThreadFilterBar', hidden);
    expect(getSettings().hideThreadFilterBar).toBe(hidden);
  });

  it.each([false, true])('round-trips a new filter bar choice of %s', async (hidden) => {
    const { DEFAULT_SETTINGS, getSettings, setSettings } = await import('./settings');
    expect(setSettings({ ...DEFAULT_SETTINGS, hideThreadFilterBar: hidden })).toBe(true);
    expect(getSettings().hideThreadFilterBar).toBe(hidden);
  });

  it('defaults to Steer and treats the old device default of Auto as unset', async () => {
    const { getSettings } = await import('./settings');
    const stored = (midTurnSend: unknown) => {
      storageValue = JSON.stringify({ midTurnSend });
      return getSettings().midTurnSend;
    };

    storageValue = null;
    expect(getSettings().midTurnSend).toBe('steer');
    expect(stored('auto')).toBe('steer');
    expect(stored('queue')).toBe('queue');
    expect(stored('steer')).toBe('steer');
    expect(stored('Queue')).toBe('steer');
    expect(stored(1)).toBe('steer');

    storageValue = null;
  });

  it('defaults mediaCompression to balanced and preserves only known presets', async () => {
    const { getSettings } = await import('./settings');
    const stored = (mediaCompression: unknown) => {
      storageValue = JSON.stringify({ mediaCompression });
      return getSettings().mediaCompression;
    };

    storageValue = null;
    expect(getSettings().mediaCompression).toBe('balanced');
    expect(stored('off')).toBe('off');
    expect(stored('balanced')).toBe('balanced');
    expect(stored('small')).toBe('small');
    expect(stored('Balanced')).toBe('balanced');
    expect(stored('high')).toBe('balanced');
    expect(stored('')).toBe('balanced');
    expect(stored(1)).toBe('balanced');
    expect(stored(null)).toBe('balanced');

    storageValue = null;
  });

  it('defaults voice input buttons to Both and falls back from an invalid stored value', async () => {
    const { getSettings } = await import('./settings');
    storageValue = null;
    expect(getSettings().voiceInputButtons).toBe('both');
    storageValue = JSON.stringify({ voiceInputButtons: 'dictation' });
    expect(getSettings().voiceInputButtons).toBe('dictation');
    storageValue = JSON.stringify({ voiceInputButtons: 'unknown' });
    expect(getSettings().voiceInputButtons).toBe('both');
    storageValue = null;
  });

  it.each([
    [undefined, 'system'],
    ['system', 'system'],
    ['builtIn', 'builtIn'],
    ['BuiltIn', 'system'],
    [null, 'system'],
  ])('reads a stored iOS microphone priority of %s as %s', async (stored, expected) => {
    const { getSettings } = await import('./settings');
    storageValue = JSON.stringify({ iosMicrophonePriority: stored });
    const settings = getSettings();
    storageValue = null;

    expect(settings.iosMicrophonePriority).toBe(expected);
  });

  it('sanitizes persisted page zoom values', async () => {
    const { getSettings, PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MAX, PAGE_ZOOM_MIN } =
      await import('./settings');

    storageValue = JSON.stringify({ pageZoom: 0 });
    expect(getSettings().pageZoom).toBe(PAGE_ZOOM_MIN);

    storageValue = JSON.stringify({ pageZoom: 200 });
    expect(getSettings().pageZoom).toBe(PAGE_ZOOM_MAX);

    storageValue = JSON.stringify({ pageZoom: Number.NaN });
    expect(getSettings().pageZoom).toBe(PAGE_ZOOM_DEFAULT);

    storageValue = JSON.stringify({ pageZoom: 89.6 });
    expect(getSettings().pageZoom).toBe(90);

    storageValue = null;
  });

  it.each([
    [undefined, 100],
    [0, 0],
    [75, 75],
    [126.6, 127],
    [-25, 0],
    [210, 200],
    ['150', 100],
    [null, 100],
  ])('sanitizes and round-trips stored glass blur %s as %s', async (raw, expected) => {
    const { getSettings, setSettings } = await import('./settings');
    storageValue = JSON.stringify({ glassBlur: raw });
    const settings = getSettings();
    expect(settings.glassBlur).toBe(expected);
    expect(setSettings(settings)).toBe(true);
    expect(JSON.parse(storageValue ?? '{}')).toHaveProperty('glassBlur', expected);
  });

  it('rejects non-finite glass blur values', async () => {
    const { sanitizeGlassBlur } = await import('./settings');
    for (const value of [NaN, Infinity, -Infinity]) expect(sanitizeGlassBlur(value)).toBe(100);
  });

  it('hydrates only fields owned by the generic settings model', async () => {
    const { getSettings } = await import('./settings');
    storageValue = JSON.stringify({
      pageZoom: 90,
      forkExtension: 'not-owned-here',
    });

    const settings = getSettings() as Record<string, unknown>;
    expect(settings.pageZoom).toBe(90);
    expect(settings.forkExtension).toBeUndefined();

    storageValue = null;
  });

  it('falls back to defaults when localStorage lacks getItem', async () => {
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        setItem: () => undefined,
      },
    });

    try {
      const { getSettings, PAGE_ZOOM_DEFAULT } = await import('./settings');
      expect(getSettings().pageZoom).toBe(PAGE_ZOOM_DEFAULT);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });
});

describe('stepPageZoom', () => {
  it('steps through the Settings values, from between two steps to the next one, and stops at the ends', async () => {
    const { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN, stepPageZoom } = await import('./settings');
    expect(stepPageZoom(100, 1)).toBe(110);
    expect(stepPageZoom(100, -1)).toBe(90);
    // A pinch stored 117 %.
    expect(stepPageZoom(117, 1)).toBe(125);
    expect(stepPageZoom(117, -1)).toBe(110);
    expect(stepPageZoom(PAGE_ZOOM_MAX, 1)).toBe(PAGE_ZOOM_MAX);
    expect(stepPageZoom(PAGE_ZOOM_MIN, -1)).toBe(PAGE_ZOOM_MIN);
  });
});
