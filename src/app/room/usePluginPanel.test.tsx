// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it } from 'vitest';
import type { RoomSidePanel } from '../plugins/sidePanels';
import {
  conversationKey,
  conversationPanelsAtom,
  useConversationPanel,
} from '../navigation/conversationPanels';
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
    const store = createStore();
    const { result, rerender } = renderHook(
      ({ panels }: { panels: readonly RoomSidePanel[] }) => {
        const [open] = useConversationPanel('@alice:example.org', key);
        return usePluginPanel('@alice:example.org', key, key, open, panels);
      },
      {
        initialProps: { panels: [panel] as readonly RoomSidePanel[] },
        wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
      }
    );

    act(() => {
      store.set(conversationPanelsAtom, {
        [key]: { kind: 'plugin', id: panel.id, request: { item: 1 } },
      });
    });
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
