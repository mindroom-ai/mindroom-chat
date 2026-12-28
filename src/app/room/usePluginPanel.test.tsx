// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import type { RoomSidePanel } from '../plugins/sidePanels';
import { conversationKey, useConversationPanel } from '../navigation/conversationPanels';
import { usePluginPanel } from './usePluginPanel';

vi.mock('../plugins/pluginStorage', () => ({
  usePluginStorage: () => ({
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }),
}));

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
    const store = createStore();
    const { result, rerender } = renderHook(
      ({ panels }: { panels: readonly RoomSidePanel[] }) => {
        const [open, update] = useConversationPanel(key);
        return usePluginPanel(key, open, update, panels, () => true, true);
      },
      {
        initialProps: { panels: [panel] as readonly RoomSidePanel[] },
        wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
      }
    );

    act(() => {
      result.current.show(panel, { item: 1 });
    });
    expect(result.current.here).toEqual({
      kind: 'plugin',
      id: 'example/panel',
      request: { item: 1 },
    });

    // Disabling the plugin removes its panel from `panels`.
    rerender({ panels: [] });
    expect(result.current.here).toBeUndefined();

    // The conversation still owns the panel while the plugin is disabled.
    rerender({ panels: [panel] });
    expect(result.current.here).toMatchObject({ id: panel.id, request: { item: 1 } });
  });
});
