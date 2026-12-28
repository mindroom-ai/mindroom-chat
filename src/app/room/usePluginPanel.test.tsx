// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RoomSidePanel } from '../plugins/sidePanels';
import { conversationKey } from '../navigation/conversationPanels';
import { usePluginPanel } from './usePluginPanel';

const makePanel = (id: string): RoomSidePanel => ({
  id,
  tag: `${id}@1.0.0`,
  label: id,
  Component: () => null,
});

describe('usePluginPanel', () => {
  it('hides a disabled panel and restores it if it is enabled again', () => {
    const panel = makePanel('example/panel');
    const key = conversationKey('!room:example.org');
    const open = { kind: 'plugin', id: panel.id, request: { item: 1 } } as const;
    const { result, rerender } = renderHook(
      ({ panels }: { panels: readonly RoomSidePanel[] }) =>
        usePluginPanel('@alice:example.org', key, key, open, panels),
      { initialProps: { panels: [panel] } }
    );
    expect(result.current).toEqual({
      kind: 'plugin',
      id: 'example/panel',
      request: { item: 1 },
    });

    // Disabling the plugin removes its panel from `panels`.
    rerender({ panels: [] });
    expect(result.current).toBeUndefined();

    // The conversation still owns the panel while the plugin is disabled.
    rerender({ panels: [panel] });
    expect(result.current).toMatchObject({ id: panel.id, request: { item: 1 } });
  });
});
