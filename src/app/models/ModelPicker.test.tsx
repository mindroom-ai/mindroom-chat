// @vitest-environment jsdom

import { RoutedDestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelCatalogEntry } from './modelProtocol';
import type { ModelPickerState } from './useModelPicker';
import { describeDefault, ModelPicker, ThreadModelPicker } from './ModelPicker';
import contractFixture from '../usage/__fixtures__/providerUsageContract.json';
import { PersonalCodexUsageAvailable } from '../usage/personalCodexUsageAvailable';
import {
  snapshotForRuntime,
  type ProviderUsageRuntime,
  type RuntimeIdentity,
} from '../usage/providerUsageController';
import type { ProviderUsageSnapshot } from '../usage/providerUsageProtocol';
import { TrappedModelPickerPanel } from './ModelPickerPanel';
import { ModelIcon } from './ModelIcon';
import { disposeModelController } from './modelController';
import { modelCatalogStorageKey } from '../preferences/accountStorageKeys';
import * as css from './ModelPicker.css';
import '../ui/__tests__/kitSetup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => {
  const usage: {
    available: boolean;
    runtimes: ProviderUsageRuntime[];
    snapshotsByRuntime: Record<string, ProviderUsageSnapshot>;
  } = {
    available: false,
    runtimes: [],
    snapshotsByRuntime: {},
  };
  const matrixClient: Pick<MatrixClient, 'getUserId'> = { getUserId: () => '@viewer:example.org' };
  return {
    useModelPicker: vi.fn(),
    matrixClient,
    ensureUsageLoaded: vi.fn(),
    usage,
    mxcUrlToHttp: vi.fn(() => 'https://matrix.example/media/icon'),
    touch: false,
    anchors: [] as unknown[],
  };
});

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return {
    useTranslation: () => ({
      i18n: { language: 'en' },
      t: translateFromEn,
    }),
  };
});

vi.mock('folds', async (importOriginal) => {
  const folds = await importOriginal<typeof import('folds')>();
  return {
    ...folds,
    PopOut: (props: React.ComponentProps<typeof folds.PopOut>) => {
      // Keep the outer picker inline for these tests, but use the real portal for Runtime.
      if (props.position !== 'Top') return <folds.PopOut {...props} />;
      mocks.anchors.push(props.anchor);
      return (
        <div>
          {props.children}
          {props.content}
        </div>
      );
    },
    Spinner: () => <span role="progressbar" aria-label="Loading" />,
  };
});

vi.mock('../ui/glass/GlassPrimitives', async () => ({
  MenuItem: (await import('folds')).MenuItem,
  Menu: ({ children, ref, ...props }: React.ComponentPropsWithRef<'div'>) => (
    <div ref={ref} data-glass-menu="" {...props}>
      {children}
    </div>
  ),
  IconButton: ({
    variant: _variant,
    radii: _radii,
    size: _size,
    ref,
    ...props
  }: React.ComponentPropsWithRef<'button'> & Record<'variant' | 'radii' | 'size', string>) => (
    <button ref={ref} {...props} />
  ),
}));

vi.mock('../ui/IconTooltip', () => ({
  IconTooltip: ({
    label,
    hint,
    children,
  }: {
    label: string;
    hint?: string;
    children: (ref: () => void) => React.ReactNode;
  }) => (
    <>
      {children(() => undefined)}
      <span data-tooltip-label={label} data-tooltip-hint={hint} />
    </>
  ),
}));

vi.mock('../lib/user-agent', () => ({ mobileOrTablet: () => mocks.touch }));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.matrixClient,
}));

vi.mock('../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => true,
}));

vi.mock('../matrix/matrix', () => ({
  mxcUrlToHttp: mocks.mxcUrlToHttp,
}));

vi.mock('../usage/useProviderUsage', () => ({
  useRuntimeProviderUsage: (roomId: string | undefined, target: RuntimeIdentity | undefined) => ({
    available: mocks.usage.available,
    snapshot: snapshotForRuntime(mocks.usage, target),
    ensureLoaded: () => mocks.ensureUsageLoaded(roomId),
  }),
}));

vi.mock('./useModelPicker', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useModelPicker: mocks.useModelPicker,
}));

const runtime = {
  id: 'runtime-one',
  userId: '@runtime:example.org',
  deviceId: 'DESKTOP',
  curveKey: 'private-transport-key',
};

const createState = (patch: Partial<ModelPickerState> = {}): ModelPickerState => ({
  eligible: true,
  runtimes: [runtime],
  runtime,
  models: [
    {
      key: 'fast',
      display_name: 'Quick helper',
      provider: 'OpenAI',
      id: 'fast-model',
      icon_url: 'mxc://example.org/fast',
    },
    {
      key: 'reset',
      display_name: 'Deep reasoning',
      provider: 'Anthropic',
      id: 'reasoning-model',
    },
    {
      key: 'default',
      display_name: 'Named default',
      provider: 'Local',
      id: 'default-model',
    },
  ],
  override: null,
  reasoning: null,
  inherited: [{ entity: 'assistant', model: 'fast', source: 'agent' }],
  loading: false,
  pending: false,
  canMutate: true,
  refresh: vi.fn(),
  chooseRuntime: vi.fn(),
  selectModel: vi.fn(),
  resetToRoomDefault: vi.fn(),
  ...patch,
});

/** A catalog long enough to get the filter field: the three models and six more. */
const longCatalog = (): ModelCatalogEntry[] => [
  ...createState().models,
  ...Array.from({ length: 6 }, (_, index) => ({
    key: `studio-${index + 1}`,
    display_name: `Studio model ${index + 1}`,
    provider: 'Studio',
    id: `studio-model-${index + 1}`,
  })),
];

const click = async (element: Element) => {
  await act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
};

const input = (element: HTMLInputElement, value: string) => {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const keyDown = async (element: Element, key: string) => {
  await act(() => element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
};

describe('composer model picker', () => {
  let container: HTMLDivElement;
  let root: Root;

  const trigger = () => container.querySelector('button[aria-label="Choose model"]')!;
  const list = () => container.querySelector('[role="grid"]');
  const search = () => container.querySelector('input[role="searchbox"]') as HTMLInputElement;
  const options = () => [
    ...container.querySelectorAll('div[role="row"][aria-selected] > div:first-child > button'),
  ];
  const rowOf = (option: Element) => option.closest('[role="row"]')!;
  const optionNamed = (title: string) =>
    options().find((row) => row.querySelector(`.${css.OptionTitle}`)?.textContent === title)!;
  const open = async (state: ModelPickerState) => {
    act(() => root.render(<ModelPicker state={state} />));
    await click(trigger());
  };

  beforeEach(() => {
    mocks.useModelPicker.mockReset();
    mocks.ensureUsageLoaded.mockReset();
    mocks.usage.available = false;
    mocks.usage.runtimes = [];
    mocks.usage.snapshotsByRuntime = {};
    mocks.mxcUrlToHttp.mockClear();
    mocks.touch = false;
    mocks.anchors = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
  });

  it('does not subscribe or render outside an existing thread', () => {
    act(() => root.render(<ThreadModelPicker room={{} as Room} />));

    expect(mocks.useModelPicker).not.toHaveBeenCalled();
    expect(container.querySelector('button[aria-label="Choose model"]')).toBeNull();
  });

  it.each(['regular room', 'router only', 'invited agent', 'left agent'])(
    'hides the selector for an ineligible %s snapshot',
    () => {
      mocks.useModelPicker.mockReturnValue(createState({ eligible: false }));

      act(() => root.render(<ThreadModelPicker room={{} as Room} threadId="$thread" />));

      expect(container.childNodes).toHaveLength(0);
    }
  );

  const renderNextThread = () => {
    const models = createState().models.map((model): ModelCatalogEntry =>
      model.key === 'reset'
        ? { ...model, reasoning_levels: ['low', 'high'], reasoning_default: 'high' }
        : model
    );
    const state = createState({ models });
    const room = { roomId: '!room:test' } as Room;
    mocks.useModelPicker.mockReturnValue(state);
    act(() => root.render(<ThreadModelPicker room={room} newThread />));
    return { state, room };
  };

  it('applies a plain model key to the next thread on dismissal', async () => {
    const { state } = renderNextThread();
    await click(screen.getByRole('button', { name: /^Choose model for the next thread/ }));
    await click(optionNamed('Deep reasoning'));
    expect(state.selectModel).not.toHaveBeenCalled();
    await keyDown(document.activeElement!, 'Escape');
    expect(state.selectModel).toHaveBeenCalledExactlyOnceWith('reset');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens row effort and closes immediately on a next-thread level pick', async () => {
    const { state, room } = renderNextThread();

    expect(mocks.useModelPicker).toHaveBeenCalledWith(room, undefined, false);
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose model for the next thread"]'
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger?.click();
    });
    expect(container.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
      'Choose model for the next thread'
    );
    expect(container.textContent).toContain('This pick applies to the next thread only.');
    await click(screen.getByRole('button', { name: 'Effort for Deep reasoning' }));
    expect(state.selectModel).not.toHaveBeenCalled();
    await click(screen.getByRole('radio', { name: 'Low' }));
    expect(state.selectModel).toHaveBeenCalledExactlyOnceWith('reset', 'low');
    // Local draft closes immediately without waiting for pending round-trip.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('sets the button off from the buttons after it in a thread', () => {
    mocks.useModelPicker.mockReturnValue(createState());

    act(() => root.render(<ThreadModelPicker room={{} as Room} threadId="$thread" />));

    expect(trigger()).not.toBeNull();
    expect(container.lastElementChild?.className).toBe(css.TriggerDivider);
    expect(container.lastElementChild?.getAttribute('aria-hidden')).toBe('true');
  });

  it('shows the logo of the model the thread uses', () => {
    act(() => root.render(<ModelPicker state={createState({ override: 'reset' })} />));

    const path = trigger().querySelector('svg path');
    expect(path?.getAttribute('d')).toMatch(/^M17\.3041/);
    expect(trigger().querySelector('img')).toBeNull();
  });

  it("shows the logo of the room default's model when every agent uses it", () => {
    act(() => root.render(<ModelPicker state={createState()} />));

    expect(trigger().querySelector('img')?.getAttribute('src')).toBe(
      'https://matrix.example/media/icon'
    );
  });

  it('shows a generic mark while the agents fall back to different models', () => {
    const state = createState({
      inherited: [
        { entity: 'assistant', model: 'fast' },
        { entity: 'reviewer', model: 'reset' },
      ],
    });
    act(() => root.render(<ModelPicker state={state} />));

    expect(trigger().querySelector('svg')?.getAttribute('class')).toContain('tabler-icon-sparkles');
  });

  it('names the trigger "Choose model" followed by the model label it shows', () => {
    act(() => root.render(<ModelPicker state={createState({ override: 'reset' })} />));

    const [self, label, ...rest] = (trigger().getAttribute('aria-labelledby') ?? '').split(' ');

    expect(self).toBe(trigger().id);
    expect(document.getElementById(label!)?.textContent).toBe('Deep reasoning');
    expect(rest).toEqual([]);
    expect(trigger().hasAttribute('aria-describedby')).toBe(false);
    const tooltip = container.querySelector('[data-tooltip-label]')!;
    expect(tooltip.getAttribute('data-tooltip-label')).toBe('Choose model');
    expect(tooltip.getAttribute('data-tooltip-hint')).toBe('Deep reasoning');
  });

  it('opens a glass menu named for the thread, with no filter field for a short catalog', async () => {
    await open(createState());

    const menu = container.querySelector('[role="dialog"]')!;
    expect(menu.getAttribute('aria-label')).toBe('Model for this thread');
    expect(menu.hasAttribute('data-glass-menu')).toBe(true);
    expect(search()).toBeNull();
    expect(list()).toBe(document.activeElement);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
  });

  it('lists each model by name over its model ID, under its provider, and checks the current one', async () => {
    await open(createState({ override: 'reset' }));

    const reasoning = optionNamed('Deep reasoning');
    expect(reasoning.querySelector(`.${css.OptionDetail}`)?.textContent).toBe(
      'Anthropic · reasoning-model'
    );
    expect(reasoning.querySelector(`.${css.VisuallyHidden}`)).toBeNull();
    expect(reasoning.getAttribute('aria-current')).toBe('true');
    expect(reasoning.textContent).toContain('Current');
    expect(screen.queryByRole('rowgroup', { name: 'Anthropic' })).toBeNull();

    const group = within(screen.getByRole('rowgroup', { name: 'OpenAI' }));
    expect(group.getByRole('gridcell', { name: 'OpenAI' })).toBeTruthy();
    const quick = group.getByRole('button', { name: /^Quick helper\s*OpenAI · fast-model$/ });
    expect(quick.querySelector(`.${css.OptionDetail} .${css.VisuallyHidden}`)?.textContent).toBe(
      'OpenAI ·'
    );
    expect(quick.querySelector('img')?.getAttribute('src')).toBe(
      'https://matrix.example/media/icon'
    );
  });

  it('names each agent by the room member of the account the runtime gives, else by its entity', async () => {
    // Two runtimes' helpers share the entity name; only the account tells them apart.
    const names: Record<string, string> = {
      '@mindroom_helper:example.org': 'Helper at home',
      '@mindroom_helper_work1:example.org': 'Helper at work',
    };
    const room = {
      getMember: (userId: string) => (names[userId] ? { name: names[userId] } : null),
    } as unknown as Room;
    const state = createState({
      override: 'reset',
      inherited: [
        {
          entity: 'helper',
          model: 'fast',
          source: 'agent',
          user_id: '@mindroom_helper_work1:example.org',
        },
        { entity: 'reviewer', model: 'legacy-key', source: 'agent' },
        { entity: 'scout', model: 'fast', source: 'agent', user_id: '@mindroom_scout:example.org' },
      ],
    });
    act(() => root.render(<ModelPicker state={state} room={room} />));
    await click(trigger());

    const details = optionNamed('Agent default').querySelectorAll(`.${css.OptionDetail}`);
    expect([...details].map((detail) => detail.textContent)).toEqual([
      'Helper at work: Quick helper · reviewer: legacy-key · scout: Quick helper',
      'Choosing a model here applies to this thread only.',
    ]);
  });

  it('names a room model set with !room_model, and explains the row before the router answers', async () => {
    await open(
      createState({ inherited: [{ entity: 'assistant', model: 'fast', source: 'room' }] })
    );
    expect(optionNamed('Room model').textContent).toBe(
      'Room modelassistant · Quick helperSet for this room with !room_model. Choosing a model here applies to this thread only.'
    );
    act(() => root.render(<ModelPicker state={createState({ inherited: [] })} />));
    expect(optionNamed('Default').querySelector(`.${css.OptionDetail}`)?.textContent).toBe(
      'Choosing a model here applies to this thread only.'
    );
  });

  it('opens on the current model, where Enter only closes the menu', async () => {
    const state = createState({ override: 'reset' });
    await open(state);
    expect(list()?.getAttribute('aria-activedescendant')).toBe(
      rowOf(optionNamed('Deep reasoning')).id
    );

    await keyDown(list()!, 'Enter');

    expect(state.selectModel).not.toHaveBeenCalled();
    expect(list()).toBeNull();
    await waitFor(() => expect(trigger()).toBe(document.activeElement));
  });

  it('moves the highlight to the current model once a late catalog lists it', async () => {
    const state = createState({ override: 'fast' });
    await open({ ...state, models: [] });

    act(() => root.render(<ModelPicker state={state} />));
    expect(list()?.getAttribute('aria-activedescendant')).toBe(
      rowOf(optionNamed('Quick helper')).id
    );
    await keyDown(list()!, 'Enter');

    expect(state.resetToRoomDefault).not.toHaveBeenCalled();
    expect(list()).toBeNull();
  });

  it('keeps a highlight the user moved when the selection changes', async () => {
    const state = createState();
    await open(state);
    await keyDown(list()!, 'ArrowUp');

    act(() => root.render(<ModelPicker state={{ ...state, override: 'reset' }} />));

    expect(list()?.getAttribute('aria-activedescendant')).toBe(
      rowOf(optionNamed('Quick helper')).id
    );
  });

  it('requires a fresh choice if discovery changes the runtime under a highlighted model', async () => {
    const offer = createState({ selectionUnknown: true });
    await open(offer);
    await keyDown(list()!, 'ArrowDown');
    expect(list()?.getAttribute('aria-activedescendant')).toBe(
      rowOf(optionNamed('Quick helper')).id
    );

    const second = { ...runtime, id: 'runtime-two', deviceId: 'SECOND' };
    const discovered = createState({ runtime: second, runtimes: [second] });
    act(() => root.render(<ModelPicker state={discovered} />));
    await keyDown(document.activeElement!, 'Enter');
    expect(discovered.selectModel).not.toHaveBeenCalled();
    expect(discovered.resetToRoomDefault).not.toHaveBeenCalled();
    expect(list()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));

    await click(trigger());
    await keyDown(list()!, 'ArrowUp');
    await keyDown(list()!, 'Enter');
    expect(discovered.selectModel).toHaveBeenCalledExactlyOnceWith('fast');
  });

  it('supports arrow selection, Enter, and Escape from the list', async () => {
    const state = createState();
    await open(state);

    await keyDown(list()!, 'ArrowUp');
    await keyDown(list()!, 'Enter');
    expect(state.selectModel).toHaveBeenCalledWith('fast');

    expect(list()).toBeNull();
    await waitFor(() => expect(trigger()).toBe(document.activeElement));
    await click(trigger());
    await keyDown(list()!, 'Escape');
    expect(list()).toBeNull();
  });

  it('keeps room reset distinct from selecting a model whose stable key is default', async () => {
    const state = createState();
    await open(state);

    await click(optionNamed('Named default'));
    expect(state.selectModel).toHaveBeenCalledWith('default');
    expect(state.resetToRoomDefault).not.toHaveBeenCalled();

    act(() => root.render(<ModelPicker state={{ ...state, override: 'default' }} />));
    await click(trigger());
    expect(rowOf(optionNamed('Agent default')).getAttribute('aria-selected')).toBe('false');
    expect(rowOf(optionNamed('Named default')).getAttribute('aria-selected')).toBe('true');
    await click(optionNamed('Agent default'));
    expect(state.resetToRoomDefault).toHaveBeenCalledOnce();
  });

  it('sets a configured model whose key matches the room-default DOM identity', async () => {
    const state = createState({
      models: [
        {
          key: 'room-default',
          display_name: 'Configured fallback',
          provider: 'Local',
          id: 'configured-fallback',
        },
      ],
    });
    await open(state);

    await click(optionNamed('Configured fallback'));

    expect(state.selectModel).toHaveBeenCalledWith('room-default');
    expect(state.resetToRoomDefault).not.toHaveBeenCalled();
  });

  it('moves through options in the same order as interleaved provider groups render', async () => {
    const state = createState({
      models: [
        { key: 'a', display_name: 'Alpha', provider: 'OpenAI', id: 'a-model' },
        { key: 'b', display_name: 'Beta', provider: 'Anthropic', id: 'b-model' },
        { key: 'c', display_name: 'Charlie', provider: 'OpenAI', id: 'c-model' },
      ],
    });
    await open(state);

    const rendered = options().map((option) => option.textContent);
    expect(rendered[1]).toContain('Alpha');
    expect(rendered[2]).toContain('Charlie');

    await keyDown(list()!, 'ArrowDown');
    await keyDown(list()!, 'ArrowDown');
    await keyDown(list()!, 'Enter');

    expect(state.selectModel).toHaveBeenCalledWith('c');
  });

  it('adds a filter field past eight models, matching name, key, provider and model ID', async () => {
    await open(createState({ models: longCatalog() }));

    expect(search()).toBe(document.activeElement);
    expect(search().getAttribute('placeholder')).toBe('Search models');

    input(search(), 'quick');
    expect(options().map((option) => option.textContent)).toEqual([
      expect.stringContaining('Quick helper'),
    ]);

    input(search(), 'reset');
    expect(options()[0]?.textContent).toContain('Deep reasoning');

    input(search(), 'studio-model-6');
    expect(options()).toHaveLength(1);
    expect(options()[0]?.textContent).toContain('Studio model 6');

    input(search(), 'local');
    const group = within(screen.getByRole('rowgroup', { name: 'Local' }));
    expect(group.getByRole('gridcell', { name: 'Local' })).toBeTruthy();
    expect(options()[0]?.textContent).toContain('Named default');

    input(search(), 'no such model');
    expect(screen.queryByRole('rowgroup', { name: 'Local' })).toBeNull();
    expect(container.textContent).toContain('No matching models');
  });

  it('picks the first match with Enter and moves with the arrows from the filter field', async () => {
    const state = createState({ models: longCatalog() });
    await open(state);

    input(search(), 'studio');
    expect(search().getAttribute('aria-activedescendant')).toBe(rowOf(options()[0]!).id);
    await keyDown(search(), 'ArrowDown');
    expect(search().getAttribute('aria-activedescendant')).toBe(rowOf(options()[1]!).id);
    await keyDown(search(), 'ArrowUp');
    await keyDown(search(), 'Enter');
    expect(state.selectModel).toHaveBeenCalledWith('studio-1');

    expect(search()).toBeNull();
    await waitFor(() => expect(trigger()).toBe(document.activeElement));
  });

  it('keeps the keys working when a refresh adds the filter field under the focused list', async () => {
    const state = createState({ models: longCatalog().slice(0, 8) });
    await open(state);
    expect(list()).toBe(document.activeElement);

    act(() => root.render(<ModelPicker state={{ ...state, models: longCatalog() }} />));
    expect(search()).not.toBeNull();
    expect(list()).toBe(document.activeElement);
    await keyDown(list()!, 'ArrowUp');
    await keyDown(list()!, 'Enter');

    expect(state.selectModel).toHaveBeenCalledWith('fast');
  });

  it('drops the filter and gives the list focus when the catalog shrinks under the field', async () => {
    const state = createState({ models: longCatalog() });
    await open(state);
    input(search(), 'studio');
    expect(search()).toBe(document.activeElement);

    act(() => root.render(<ModelPicker state={{ ...state, models: createState().models }} />));

    expect(search()).toBeNull();
    expect(
      options().map((option) => option.querySelector(`.${css.OptionTitle}`)?.textContent)
    ).toEqual(['Quick helper', 'Agent default', 'Deep reasoning', 'Named default']);
    expect(list()).toBe(document.activeElement);
  });

  it('shows no filter field for exactly eight models', async () => {
    await open(createState({ models: longCatalog().slice(0, 8) }));

    expect(search()).toBeNull();
    expect(list()).toBe(document.activeElement);
  });

  it('focuses the list, not the filter field, on a touch device, and the list takes the keys', async () => {
    mocks.touch = true;
    const state = createState({ models: longCatalog() });
    await open(state);

    expect(search()).not.toBeNull();
    expect(list()).toBe(document.activeElement);
    await keyDown(list()!, 'ArrowUp');
    await keyDown(list()!, 'Enter');
    expect(state.selectModel).toHaveBeenCalledWith('fast');
  });

  it('measures its button again once the page changes size while it is open', async () => {
    const observers = new Map<Element, { resize: () => void; disconnect: () => void }>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(readonly resize: () => void) {}

        observe(element: Element) {
          observers.set(element, this);
        }

        disconnect = vi.fn();
      }
    );
    try {
      await open(createState());
      const pageObserver = observers.get(document.body)!;
      expect(pageObserver).toBeDefined();
      const moved = { x: 16, y: 300, width: 32, height: 32, top: 300, left: 16, right: 48 };
      trigger().getBoundingClientRect = () => ({ ...moved, bottom: 332, toJSON: () => moved });

      act(() => pageObserver.resize());

      expect(mocks.anchors.at(-1)).toMatchObject({ y: 300 });
      await keyDown(list()!, 'Escape');
      expect(pageObserver.disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('dismisses the nested Runtime menu before the outer picker', async () => {
    const secondRuntime = {
      ...runtime,
      id: 'runtime-two',
      userId: '@second-runtime:example.org',
      deviceId: 'MOBILE',
    };
    const state = createState({
      runtimes: [runtime, secondRuntime],
      runtime: undefined,
      loading: true,
      canMutate: false,
      models: [],
      inherited: [],
    });
    vi.mocked(state.chooseRuntime).mockImplementation((id) => {
      const chosen = state.runtimes.find((option) => option.id === id);
      root.render(<ModelPicker state={{ ...state, runtime: chosen }} />);
    });
    await open(state);

    const chooser = screen.getByRole('button', { name: 'Runtime' });
    expect(chooser.textContent).toBe('Choose a runtime');
    const openRuntime = () => {
      fireEvent.click(chooser);
      return screen.getByRole('menu', { name: 'Runtime' });
    };
    const menu = openRuntime();
    expect(menu.closest('[data-layer-host]')?.parentElement?.contains(list())).toBe(true);
    expect(
      within(menu).getByRole('menuitemradio', { name: '@runtime:example.org on DESKTOP' })
    ).toBeTruthy();
    await keyDown(menu, 'Escape');
    expect(screen.queryByRole('menu', { name: 'Runtime' })).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(chooser));

    await click(
      within(openRuntime()).getByRole('menuitemradio', { name: '@runtime:example.org on DESKTOP' })
    );
    expect(trigger().getAttribute('aria-expanded')).toBe('true');

    const choice = within(openRuntime()).getByRole('menuitemradio', {
      name: '@second-runtime:example.org on MOBILE',
    });
    fireEvent.pointerDown(choice);
    fireEvent.mouseDown(choice);
    fireEvent.click(choice);
    expect(vi.mocked(state.chooseRuntime).mock.calls).toEqual([['runtime-one'], ['runtime-two']]);
    expect(screen.queryByRole('menu', { name: 'Runtime' })).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(chooser));

    const pressOutside = () => {
      fireEvent.pointerDown(document.body, { pointerType: 'mouse' });
      fireEvent.mouseDown(document.body);
      fireEvent.pointerUp(document.body, { pointerType: 'mouse' });
      fireEvent.mouseUp(document.body);
      fireEvent.click(document.body);
    };
    openRuntime();
    pressOutside();
    expect(screen.queryByRole('menu', { name: 'Runtime' })).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    pressOutside();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('shows quiet checking feedback when retrying over readable models', async () => {
    const state = createState({ loading: true });
    await open(state);
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(container.querySelector(`.${css.Controls}`)).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(optionNamed('Quick helper').getAttribute('aria-disabled')).toBe('false');

    const error = 'Model discovery unavailable.';
    act(() => root.render(<ModelPicker state={{ ...state, error, loading: false }} />));
    expect(screen.queryByRole('status')).toBeNull();
    await click(screen.getByRole('button', { name: 'Retry' }));
    expect(state.refresh).toHaveBeenCalledTimes(2);
    act(() => root.render(<ModelPicker state={{ ...state, error }} />));
    expect(screen.getByRole('status').textContent).toBe('Checking model availability…');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull();
  });

  it('offers an explicit keyboard reset without marking or naming a current model', async () => {
    const state = createState({ selectionUnknown: true, loading: true, models: longCatalog() });
    await open(state);
    expect(screen.getByRole('button', { name: 'Choose model' })).toBe(trigger());
    expect(screen.getByRole('status').textContent).toBe(
      'This thread’s current model is not known yet.'
    );
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('row', { selected: true })).toBeNull();
    const reset = screen.getByRole('button', { name: /^Use room model/ });
    expect(reset.getAttribute('aria-disabled')).toBe('false');
    expect(search()).toBe(document.activeElement);
    expect(search().getAttribute('aria-activedescendant')).toBe(rowOf(reset).id);
    await keyDown(search(), 'Enter');
    expect(state.resetToRoomDefault).toHaveBeenCalledOnce();
    expect(state.selectModel).not.toHaveBeenCalled();
  });

  it('shows only loading status while discovery has no models to list', async () => {
    await open(createState({ models: [], loading: true, error: 'Previous discovery failed.' }));

    expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading models');
    expect(container.textContent).not.toContain('No matching models');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(options()).toHaveLength(0);
    expect(list()).toBe(document.activeElement);
  });

  it('shows the trigger and read-only cached rows before the room roster loads', async () => {
    const viewer = '@viewer:example.org';
    const mx = createClient({ userId: viewer, baseUrl: 'https://example.org' });
    const room = new Room('!example:example.org', mx, viewer, { lazyLoadMembers: true });
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: room.roomId,
        type: 'm.room.member',
        state_key: viewer,
        sender: viewer,
        content: { membership: 'join' },
      }),
    ]);
    vi.spyOn(mx, 'members').mockReturnValue(new Promise(() => {}));
    mocks.matrixClient = mx;
    const { useModelPicker } =
      await vi.importActual<typeof import('./useModelPicker')>('./useModelPicker');
    mocks.useModelPicker.mockImplementation(useModelPicker);
    const storageKey = modelCatalogStorageKey(viewer);
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        rooms: {
          [room.roomId]: [
            {
              runtime: {
                deviceId: 'GROVE',
                curveKey: 'spruce-key',
                userId: '@mindroom_spruce:example.org',
              },
              models: [
                { key: 'spruce', display_name: 'Spruce', provider: 'Grove', id: 'spruce-model' },
              ],
              agentUserIds: ['@mindroom_willow:example.org'],
              inherited: [],
            },
          ],
        },
      })
    );
    try {
      act(() => root.render(<ThreadModelPicker room={room} threadId="$thread" />));
      expect(screen.getByRole('button', { name: 'Choose model' })).toBe(trigger());
      expect(room.membersLoaded()).toBe(false);
      await click(trigger());
      expect(list()).toBe(document.activeElement);
      expect(optionNamed('Spruce').getAttribute('aria-disabled')).toBe('true');
      expect(screen.getByRole('status').textContent).toBe('Checking model availability…');
      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.queryByRole('row', { selected: true })).toBeNull();
      await keyDown(list()!, 'Escape');
      await waitFor(() => expect(trigger()).toBe(document.activeElement));
    } finally {
      act(() => {
        root.render(null);
        disposeModelController(mx);
      });
      mocks.matrixClient = { getUserId: () => viewer };
      localStorage.removeItem(storageKey);
    }
  });

  it('renders distinct option IDs for cached keys with and without a lone surrogate', async () => {
    const models = ['\uD800', '\\ud800'].map((key) => ({
      key,
      display_name: 'Stored model',
      provider: 'local',
      id: 'model',
    }));
    await open(createState({ models, runtime: undefined, canMutate: false }));

    expect(new Set(options().map((option) => rowOf(option).id)).size).toBe(3);
  });

  it('keeps cached models searchable during discovery without enabling changes', async () => {
    await open(createState({ models: longCatalog(), loading: true, canMutate: false }));

    expect(screen.getByRole('status').textContent).toBe('Checking model availability…');
    input(search(), 'studio-model-6');
    expect(options()).toEqual([optionNamed('Studio model 6')]);
    expect(options()[0]?.getAttribute('aria-disabled')).toBe('true');
    input(search(), 'no such model');
    expect(container.textContent).toContain('No matching models');
  });

  it('refreshes on opening and keeps dismissal available while a command is pending', async () => {
    const state = createState({ pending: true, loading: true, canMutate: false });
    await open(state);

    expect(state.refresh).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Waiting for model change'
    );
    expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(options()[0]?.getAttribute('aria-disabled')).toBe('true');

    await keyDown(list()!, 'Escape');
    expect(list()).toBeNull();
  });

  it('uses controller availability for model and reset activation while recovery is blocked', async () => {
    const state = createState({
      canMutate: false,
      pending: false,
      loading: false,
      error: 'Recovery unavailable.',
    });
    await open(state);
    expect(options().every((option) => option.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    for (const option of options()) {
      await click(option);
    }
    await keyDown(list()!, 'Enter');
    await keyDown(list()!, 'ArrowDown');
    await keyDown(list()!, 'Enter');
    expect(state.selectModel).not.toHaveBeenCalled();
    expect(state.resetToRoomDefault).not.toHaveBeenCalled();
    await click(container.querySelector('button[aria-label="Retry"]')!);
    expect(state.refresh).toHaveBeenCalledTimes(2);
    await keyDown(list()!, 'Escape');
    expect(list()).toBeNull();
    await click(trigger());
    act(() =>
      root.render(<ModelPicker state={{ ...state, canMutate: true, override: 'reset' }} />)
    );
    expect(options().every((option) => option.getAttribute('aria-disabled') === 'false')).toBe(
      true
    );
    await keyDown(list()!, 'ArrowDown');
    await keyDown(list()!, 'Enter');
    expect(state.resetToRoomDefault).toHaveBeenCalledOnce();
    expect(list()).toBeNull();
  });

  it('gives the list focus when Retry goes while it has focus', async () => {
    const state = createState({ error: 'Model discovery unavailable.' });
    await open(state);
    const retry = container.querySelector<HTMLButtonElement>('button[aria-label="Retry"]')!;
    retry.focus();

    act(() => root.render(<ModelPicker state={{ ...state, error: undefined }} />));

    expect(container.querySelector('button[aria-label="Retry"]')).toBeNull();
    expect(list()).toBe(document.activeElement);
  });

  it('keeps an error open with retry and readable command fallback', async () => {
    const error = 'Model discovery unavailable. Retry or use !model.';
    const state = createState({ error });
    await open(state);

    expect(screen.getByRole('button', { name: /^Choose model/ }).textContent).not.toContain(error);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(error);
    expect(container.textContent).toContain(
      'You can still send /model (or !model) with a model key'
    );
    await click(container.querySelector('button[aria-label="Retry"]')!);
    expect(state.refresh).toHaveBeenCalledTimes(2);
  });

  it('closes an immediate pick and shows pending and command failure on the trigger', async () => {
    const state = createState();
    await open(state);
    await click(optionNamed('Quick helper'));
    expect(state.selectModel).toHaveBeenCalledExactlyOnceWith('fast');
    expect(list()).toBeNull();
    await waitFor(() => expect(trigger()).toBe(document.activeElement));

    act(() => root.render(<ModelPicker state={{ ...state, pending: true, canMutate: false }} />));
    expect(trigger().getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('button', { name: /Waiting for model change/ })).toBe(trigger());
    await click(trigger());
    expect(screen.getByRole('status').textContent).toContain('Waiting for model change');
    expect(options().every((option) => option.getAttribute('aria-disabled') === 'true')).toBe(true);
    await keyDown(list()!, 'Escape');

    const error = 'The runtime refused this model.';
    act(() => root.render(<ModelPicker state={{ ...state, error }} />));
    expect(trigger().getAttribute('aria-busy')).toBeNull();
    expect(screen.getByRole('button', { name: /The runtime refused this model/ })).toBe(trigger());
    vi.mocked(state.refresh).mockClear();
    await click(trigger());
    expect(screen.getByRole('alert').textContent).toContain(error);
    // A refresh would clear the reason; an unconfirmed switch needs one to unlock the models.
    expect(state.refresh).not.toHaveBeenCalled();
    await keyDown(list()!, 'Escape');
    act(() => root.render(<ModelPicker state={{ ...state, error, canMutate: false }} />));
    await click(trigger());
    expect(state.refresh).toHaveBeenCalledOnce();
  });

  it('leaves a rejection in view when the reopened picker focuses its search', async () => {
    const reveal = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      reveal(this.getAttribute('role'));
    };
    try {
      await open(createState({ models: longCatalog(), error: 'The runtime refused this model.' }));
      expect(document.activeElement).toBe(search());
      expect(reveal.mock.lastCall).toEqual(['alert']);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('closes an open room offer instead of targeting the newly answering runtime', async () => {
    await open(createState({ selectionUnknown: true }));
    expect(list()).not.toBeNull();

    const answering = { ...runtime, id: 'runtime-two', deviceId: 'SECOND' };
    const state = createState({ runtime: answering, runtimes: [answering] });
    act(() => root.render(<ModelPicker state={state} />));

    expect(list()).toBeNull();
    expect(state.selectModel).not.toHaveBeenCalled();
    expect(state.resetToRoomDefault).not.toHaveBeenCalled();
  });

  it('does not steal focus when a dismissed pending command later succeeds', async () => {
    const state = createState();
    const outside = document.createElement('input');
    document.body.append(outside);
    await open(state);
    await click(optionNamed('Quick helper'));

    act(() => root.render(<ModelPicker state={{ ...state, pending: true, canMutate: false }} />));
    await waitFor(() => expect(trigger()).toBe(document.activeElement));
    outside.focus();
    act(() => root.render(<ModelPicker state={{ ...state, pending: false }} />));

    expect(document.activeElement).toBe(outside);
  });

  it('does not let a dismissed command close a reopening when its acknowledgement arrives', async () => {
    const state = createState();
    await open(state);
    await click(optionNamed('Quick helper'));

    act(() => root.render(<ModelPicker state={{ ...state, pending: true, canMutate: false }} />));
    await click(trigger());
    expect(list()).not.toBeNull();

    act(() => root.render(<ModelPicker state={{ ...state, pending: false }} />));

    expect(list()).not.toBeNull();
  });

  it('closes as the conversation it is in hides', async () => {
    const state = createState();
    await open(state);
    expect(list()).not.toBeNull();

    act(() => root.render(<ModelPicker state={state} conversationHidden />));

    expect(list()).toBeNull();
  });

  it('loads custom icons through authenticated Matrix media and falls back on image error', async () => {
    act(() =>
      root.render(
        <ModelIcon provider="OpenAI" id="fast-model" iconUrl="mxc://example.org/fast" size={24} />
      )
    );

    const image = container.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('https://matrix.example/media/icon');
    expect(mocks.mxcUrlToHttp).toHaveBeenCalledWith(
      expect.anything(),
      'mxc://example.org/fast',
      true,
      48,
      48,
      'scale'
    );

    await act(() => image.dispatchEvent(new Event('error')));
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  describe('model-specific effort', () => {
    const deep: ModelCatalogEntry = {
      key: 'deep',
      display_name: 'Careful helper',
      provider: 'Studio',
      id: 'careful-v2',
      reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
      reasoning_default: 'high',
    };
    const other: ModelCatalogEntry = {
      key: 'draft',
      display_name: 'Draft helper',
      provider: 'Studio',
      id: 'draft-v1',
      reasoning_levels: ['off', 'low', 'medium'],
      reasoning_default: 'low',
    };
    const levelled = (patch: Partial<ModelPickerState> = {}) =>
      createState({ models: [...createState().models, deep, other], ...patch });
    const groupName = (model = deep) => `Effort for ${model.display_name}`;
    const action = (model = other) => screen.getByRole('button', { name: groupName(model) });
    const segments = () => screen.getByRole('group', { name: groupName() });
    const segment = (name: string) => within(segments()).getByRole('button', { name });
    const levels = (model = other) => screen.getByRole('radiogroup', { name: groupName(model) });

    it('shows the confirmed model once, with its supported effort and the actual level pressed', async () => {
      const state = levelled({
        override: deep.key,
        reasoning: 'xhigh',
        models: [...longCatalog(), deep, other],
      });
      await open(state);
      expect(screen.getAllByRole('button', { name: /^Careful helper/ })).toHaveLength(1);
      expect(
        within(segments())
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(['Low', 'Medium', 'High', 'Extra high']);
      expect(segment('Extra high').getAttribute('aria-pressed')).toBe('true');
      expect(segment('High, default').getAttribute('aria-pressed')).toBe('false');
      expect(segment('Low').querySelectorAll('[data-filled="true"]')).toHaveLength(1);
      expect(action().closest('[role="gridcell"]')).not.toBe(
        optionNamed(other.display_name).parentElement
      );
      expect(screen.queryByRole('button', { name: groupName() })).toBeNull();

      input(search(), 'draft');
      expect(screen.queryByRole('group', { name: groupName() })).toBeNull();
      expect(optionNamed(deep.display_name)).toBeUndefined();
      input(search(), 'careful-v2');
      expect(optionNamed(deep.display_name).getAttribute('aria-current')).toBe('true');
      expect(screen.queryByRole('group', { name: groupName() })).toBeNull();
      expect(action(deep)).not.toBeNull();
      input(search(), '');
      expect(segment('Extra high').getAttribute('aria-pressed')).toBe('true');
      expect(state.selectModel).not.toHaveBeenCalled();
    });

    it('describes efforts for identically named models by provider and model ID', async () => {
      const sameName = { ...other, display_name: deep.display_name, provider: 'Lab' };
      await open(levelled({ models: [deep, sameName], override: deep.key }));

      expect(
        screen.getByRole('group', { name: groupName(), description: 'Studio · careful-v2' })
      ).not.toBeNull();
      const opener = screen.getByRole('button', {
        name: groupName(),
        description: 'Lab · draft-v1',
      });
      expect(
        rowOf(optionNamed(deep.display_name)).firstElementChild?.getAttribute('aria-colspan')
      ).toBe('2');
      await click(opener);
      expect(
        screen.getByRole('radiogroup', { name: groupName(), description: 'Lab · draft-v1' })
      ).not.toBeNull();
      expect(screen.getByText('Lab').closest(`.${css.VisuallyHidden}`)).toBeNull();
    });

    it('applies only one command from the current effort bar and closes immediately', async () => {
      const state = levelled({ override: deep.key });
      await open(state);
      await click(segment('Medium'));
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key, 'medium');
      expect(list()).toBeNull();
    });

    it('features a staged model and applies only the chosen pair', async () => {
      const state = levelled({ models: [...longCatalog(), deep, other], override: other.key });
      await open(state);
      input(search(), 'careful-v2');
      const scroll = list()!.parentElement!;
      scroll.scrollTop = 200;
      await click(optionNamed(deep.display_name));
      expect(state.selectModel).not.toHaveBeenCalled();
      expect(search().value).toBe('');
      expect(scroll.scrollTop).toBe(0);
      const staged = optionNamed(deep.display_name);
      expect(staged.textContent).toContain('Selected');
      expect(staged.getAttribute('aria-current')).toBeNull();
      expect(optionNamed(other.display_name).getAttribute('aria-current')).toBe('true');
      expect(segment('High, default').getAttribute('aria-pressed')).toBe('true');
      await click(segment('Medium'));
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key, 'medium');
      expect(list()).toBeNull();
    });

    it('ignores the second click of a double-click on whatever moved under the pointer', async () => {
      const state = levelled();
      await open(state);
      await click(optionNamed(deep.display_name));
      act(() => {
        fireEvent.click(segment('Medium'), { detail: 2 });
        fireEvent.click(optionNamed(other.display_name), { detail: 2 });
      });
      expect(state.selectModel).not.toHaveBeenCalled();
      expect(optionNamed(deep.display_name).textContent).toContain('Selected');
    });

    it('keeps the staged choice and the search focus while the list is filtered', async () => {
      await open(levelled({ models: [...longCatalog(), deep, other] }));
      await click(optionNamed(deep.display_name));
      act(() => search().focus());
      input(search(), 'draft');
      input(search(), '');
      expect(optionNamed(deep.display_name).textContent).toContain('Selected');
      expect(document.activeElement).toBe(search());
    });

    it('keeps the staged choice after looking at another effort and the same runtime', async () => {
      const second = { ...runtime, id: 'runtime-two', deviceId: 'MOBILE' };
      const state = levelled({ runtimes: [runtime, second] });
      await open(state);
      await click(optionNamed(deep.display_name));
      await click(action());
      await keyDown(document.activeElement!, 'Escape');
      expect(state.selectModel).not.toHaveBeenCalled();
      await click(screen.getByRole('button', { name: 'Runtime' }));
      await click(screen.getByRole('menuitemradio', { name: '@runtime:example.org on DESKTOP' }));
      expect(optionNamed(deep.display_name).textContent).toContain('Selected');
      await click(trigger());
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key);
    });

    it.each(['outside', 'Escape', 'trigger', 'same row', 'hidden', 'unmount'])(
      'applies the plain key once on dismissal via %s',
      async (way) => {
        const state = levelled();
        await open(state);
        await click(optionNamed(deep.display_name));
        expect(state.selectModel).not.toHaveBeenCalled();
        if (way === 'outside') {
          // The outside press has to register the mutation before the Send click runs.
          act(() => {
            fireEvent.mouseDown(document.body);
          });
          expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key);
          await click(document.body);
        } else if (way === 'Escape') await keyDown(document.activeElement!, 'Escape');
        else if (way === 'trigger') await click(trigger());
        else if (way === 'same row') await click(optionNamed(deep.display_name));
        else if (way === 'hidden')
          act(() => root.render(<ModelPicker state={state} conversationHidden />));
        else act(() => root.render(null));
        expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key);
        expect(list()).toBeNull();
      }
    );

    it('can pick the previously current model again and dismiss a plain confirmed choice without writing', async () => {
      const state = levelled({ override: other.key });
      await open(state);
      await click(optionNamed(deep.display_name));
      await click(optionNamed(other.display_name));
      expect(optionNamed(other.display_name).textContent).toContain('Selected');
      expect(screen.queryByRole('group', { name: groupName() })).toBeNull();
      await keyDown(document.activeElement!, 'Escape');
      expect(state.selectModel).not.toHaveBeenCalled();
      expect(list()).toBeNull();
    });

    it.each(['runtime', 'catalog'])('discards a stage invalidated by the %s', async (change) => {
      const state = levelled();
      await open(state);
      await click(optionNamed(deep.display_name));
      const updated =
        change === 'runtime'
          ? { ...state, runtime: { ...runtime, id: 'different' } }
          : { ...state, models: [other] };
      act(() => root.render(<ModelPicker state={updated} />));
      if (list()) await keyDown(document.activeElement!, 'Escape');
      expect(state.selectModel).not.toHaveBeenCalled();
    });

    it('stages a model and its effort for the next-thread draft', async () => {
      const state = levelled();
      act(() => root.render(<ModelPicker state={state} newThread />));
      await click(screen.getByRole('button', { name: /^Choose model for the next thread/ }));
      await click(optionNamed(deep.display_name));
      expect(state.selectModel).not.toHaveBeenCalled();
      await click(segment('High, default'));
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key, 'high');
      expect(list()).toBeNull();
    });

    it('closes without writing when choosing the current level, but the current row clears a named override', async () => {
      const state = levelled({ override: deep.key, reasoning: 'xhigh' });
      await open(state);
      await click(segment('Extra high'));
      expect(state.selectModel).not.toHaveBeenCalled();
      expect(list()).toBeNull();
      await click(trigger());
      expect(optionNamed(deep.display_name).getAttribute('aria-description')).toBe(
        'Use model default effort'
      );
      await keyDown(list()!, 'Enter');
      await keyDown(document.activeElement!, 'Escape');
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key);
    });

    it('marks inheritance until the same model is pinned at the same effort', async () => {
      const state = levelled({
        inherited: [{ entity: 'helper', source: 'agent', model: deep.key, reasoning: 'high' }],
      });
      const defaultMark = () => optionNamed('Agent default').querySelector(`.${css.CurrentMark}`);
      await open(state);
      expect(defaultMark()).not.toBeNull();
      expect(optionNamed(deep.display_name).textContent).toContain('Current');
      expect(segment('High, default').getAttribute('aria-pressed')).toBe('true');
      await click(segment('High, default'));
      expect(state.selectModel).not.toHaveBeenCalled();
      await click(trigger());
      await click(optionNamed(deep.display_name));
      await keyDown(document.activeElement!, 'Escape');
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key);
      act(() => root.render(<ModelPicker state={{ ...state, pending: true, canMutate: false }} />));
      act(() => root.render(<ModelPicker state={{ ...state, override: deep.key }} />));
      expect(list()).toBeNull();
      await click(trigger());
      expect(defaultMark()).toBeNull();
      expect(optionNamed(deep.display_name).textContent).toContain('Current');
      expect(segment('High, default').getAttribute('aria-pressed')).toBe('true');
    });

    it('does not mark a level for different inherited levels, or show a current section for different models', async () => {
      const state = levelled({
        inherited: [
          { entity: 'helper', model: deep.key, reasoning: 'low' },
          { entity: 'reviewer', model: deep.key },
        ],
      });
      await open(state);
      expect(within(segments()).queryByRole('button', { pressed: true })).toBeNull();
      await click(segment('Medium'));
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(deep.key, 'medium');
      act(() =>
        root.render(
          <ModelPicker
            state={{
              ...state,
              inherited: [state.inherited[0]!, { entity: 'reviewer', model: other.key }],
            }}
          />
        )
      );
      expect(screen.queryByRole('group', { name: groupName() })).toBeNull();
      expect(screen.queryByText('Current', { exact: true })).toBeNull();
      expect(trigger().querySelector('[data-effort-glyph]')).toBeNull();
    });

    it('opens only the row’s levels even with an unknown selection, then applies the pair', async () => {
      const state = levelled({ selectionUnknown: true });
      await open(state);
      expect(screen.queryByText('Current', { exact: true })).toBeNull();
      await click(action());
      expect(list()).toBeNull();
      expect(state.selectModel).not.toHaveBeenCalled();
      const radios = within(levels()).getAllByRole('radio');
      expect(radios.map((radio) => radio.getAttribute('aria-label'))).toEqual([
        'Off',
        'Low, default',
        'Medium',
      ]);
      expect(radios[1]).toBe(document.activeElement);
      expect(within(levels()).queryByRole('radio', { checked: true })).toBeNull();
      await keyDown(radios[1]!, 'ArrowDown');
      expect(radios[2]).toBe(document.activeElement);
      await click(radios[2]!);
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(other.key, 'medium');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('applies a non-current model with its default effort as an explicit pair', async () => {
      const state = levelled({ override: deep.key });
      await open(state);
      await click(action());
      expect(state.selectModel).not.toHaveBeenCalled();
      await click(within(levels()).getByRole('radio', { name: 'Low, default' }));
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(other.key, 'low');
    });

    it.each(['Back', 'Escape', 'ArrowLeft'])(
      'returns from row effort with %s and can reopen with Right without applying',
      async (key) => {
        const state = levelled();
        await open(state);
        await click(action());
        if (key === 'Back') await click(screen.getByRole('button', { name: 'Back' }));
        else await keyDown(document.activeElement!, key);
        expect(document.activeElement).toBe(action());
        expect(screen.queryByRole('radiogroup')).toBeNull();
        await keyDown(action(), 'ArrowRight');
        expect(within(levels()).getByRole('radio', { name: 'Low, default' })).toBe(
          document.activeElement
        );
        expect(state.selectModel).not.toHaveBeenCalled();
      }
    );

    it('restores search from row effort, then Enter stages and focuses the default level', async () => {
      const state = levelled({ models: [...longCatalog(), deep, other] });
      await open(state);
      input(search(), 'draft-v1');
      search().setSelectionRange(0, 0);
      await keyDown(search(), 'ArrowRight');
      expect(document.activeElement).toBe(search());
      search().setSelectionRange(8, 8);
      await keyDown(search(), 'ArrowRight');
      const low = within(levels()).getByRole('radio', { name: 'Low, default' });
      expect(document.activeElement).toBe(low);
      expect(fireEvent.keyDown(low, { key: 'Enter', repeat: true })).toBe(false);
      expect(fireEvent.keyDown(low, { key: 'Enter', isComposing: true })).toBe(false);
      await keyDown(low, 'ArrowLeft');
      expect(document.activeElement).toBe(search());
      expect(search().value).toBe('draft-v1');
      expect(state.selectModel).not.toHaveBeenCalled();
      fireEvent.keyDown(search(), { key: 'Enter', isComposing: true });
      expect(state.selectModel).not.toHaveBeenCalled();
      await keyDown(search(), 'Enter');
      const stagedDefault = within(screen.getByRole('group', { name: groupName(other) })).getByRole(
        'button',
        { name: 'Low, default' }
      );
      expect(document.activeElement).toBe(stagedDefault);
      expect(fireEvent.keyDown(stagedDefault, { key: 'Enter', repeat: true })).toBe(false);
      expect(state.selectModel).not.toHaveBeenCalled();
      // JSDOM does not synthesize the button click when Enter is pressed.
      await click(stagedDefault);
      expect(state.selectModel).toHaveBeenCalledExactlyOnceWith(other.key, 'low');
    });

    it('keeps the row-specific view across refreshes, but does not revive it after the model disappears', async () => {
      const state = levelled();
      await open(state);
      await click(action());
      const low = within(levels()).getByRole('radio', { name: 'Low, default' });
      act(() =>
        root.render(
          <ModelPicker state={{ ...state, models: [...state.models, ...longCatalog().slice(3)] }} />
        )
      );
      expect(document.activeElement).toBe(low);
      act(() => root.render(<ModelPicker state={{ ...state, models: [deep] }} />));
      expect(document.activeElement).toBe(list());
      act(() => root.render(<ModelPicker state={state} />));
      expect(screen.queryByRole('radiogroup')).toBeNull();
      expect(state.selectModel).not.toHaveBeenCalled();
    });

    it('does not keep a draft effort target when the runtime changes to a catalog with the same key', async () => {
      const state = levelled();
      act(() => root.render(<ModelPicker state={state} newThread />));
      await click(screen.getByRole('button', { name: /^Choose model for the next thread/ }));
      await click(action());
      expect(levels()).not.toBeNull();
      const runtimeTwo = { ...runtime, id: 'runtime-two' };
      act(() => root.render(<ModelPicker state={{ ...state, runtime: runtimeTwo }} newThread />));
      expect(document.activeElement).toBe(action());
      expect(screen.queryByRole('radiogroup')).toBeNull();
      expect(state.selectModel).not.toHaveBeenCalled();
    });

    it('adds bars for the level to the button and names the level', () => {
      act(() =>
        root.render(<ModelPicker state={levelled({ override: deep.key, reasoning: 'medium' })} />)
      );

      const bars = [...trigger().querySelectorAll('[data-effort-glyph] rect')];
      expect(bars).toHaveLength(4);
      expect(bars.map((bar) => bar.getAttribute('data-filled'))).toEqual([
        'true',
        'true',
        'false',
        'false',
      ]);
      expect(trigger().getAttribute('data-effort')).toBe('true');
      const [, label] = (trigger().getAttribute('aria-labelledby') ?? '').split(' ');
      expect(document.getElementById(label!)?.textContent).toBe('Careful helper · Medium');
      expect(
        container.querySelector('[data-tooltip-label]')?.getAttribute('data-tooltip-hint')
      ).toBe('Careful helper · Medium');
    });

    it('fills no bar at off, which draws none of its own', () => {
      act(() =>
        root.render(<ModelPicker state={levelled({ override: other.key, reasoning: 'off' })} />)
      );
      const bars = [...trigger().querySelectorAll('[data-effort-glyph] rect')];
      expect(bars).toHaveLength(2);
      expect(bars.every((bar) => bar.getAttribute('data-filled') === 'false')).toBe(true);
    });

    it('keeps the button of a model without levels as it was', () => {
      act(() => root.render(<ModelPicker state={levelled({ override: 'reset' })} />));
      expect(trigger().querySelector('[data-effort-glyph]')).toBeNull();
      expect(trigger().hasAttribute('data-effort')).toBe(false);
      const [, label] = (trigger().getAttribute('aria-labelledby') ?? '').split(' ');
      expect(document.getElementById(label!)?.textContent).toBe('Deep reasoning');
    });
  });
});

describe('describeDefault', () => {
  const models = [{ key: 'opus', display_name: 'Opus', provider: 'anthropic', id: 'opus-id' }];
  const names: Record<string, string> = { dev: 'DevAgent', analyst: 'Analyst' };
  const nameOf = ({ entity }: { entity: string }) => names[entity] ?? entity;
  const sourceOf = (...sources: (string | undefined)[]) =>
    describeDefault(
      sources.map((source, index) => ({
        entity: `agent${index}`,
        model: 'opus',
        ...(source ? { source: source as 'agent' } : {}),
      })),
      models,
      nameOf
    ).source;

  it.each([
    [['agent'], 'agent'],
    [['agent', 'agent'], 'agent'],
    [['room', 'room'], 'room'],
    [['room_config'], 'room'],
    [['agent', 'room_config'], 'unknown'],
    [['agent', undefined], 'unknown'],
    [[undefined], 'unknown'],
    [[], 'unknown'],
  ])('names %j as %s', (sources, expected) => {
    expect(sourceOf(...sources)).toBe(expected);
  });

  it("lists each agent's display name with its model, one agent as a pair", () => {
    expect(
      describeDefault([{ entity: 'dev', model: 'opus', source: 'agent' }], models, nameOf)
    ).toEqual({ source: 'agent', agents: 'DevAgent · Opus', roomOverride: false });
    expect(
      describeDefault(
        [
          { entity: 'dev', model: 'opus', source: 'room' },
          { entity: 'analyst', model: 'sol', source: 'room' },
        ],
        models,
        nameOf
      )
    ).toEqual({ source: 'room', agents: 'DevAgent: Opus · Analyst: sol', roomOverride: true });
  });

  it("says !room_model set the model only when it set every agent's", () => {
    const roomOverride = (...sources: ('room' | 'room_config' | 'agent')[]) =>
      describeDefault(
        sources.map((source) => ({ entity: 'dev', model: 'opus', source })),
        models,
        nameOf
      ).roomOverride;
    expect(roomOverride('room', 'room')).toBe(true);
    expect(roomOverride('room', 'room_config')).toBe(false);
    expect(roomOverride('room', 'agent')).toBe(false);
    expect(roomOverride()).toBe(false);
  });
});

describe('TrappedModelPickerPanel', () => {
  it('takes a dialog label and, for a room setting, writes the current choice again', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const panelRoot = createRoot(host);
    const state = createState({ override: null, canMutate: true });
    const onCommand = vi.fn();
    const renderPanel = (pickerState: ModelPickerState, requestClose = vi.fn()) =>
      act(() =>
        panelRoot.render(
          <TrappedModelPickerPanel
            state={pickerState}
            defaults={{
              label: 'Use configured default',
              agents: '',
              description: 'Follow default.',
            }}
            room="50vh"
            ariaLabel="Model"
            roomSetting={{ canReset: true }}
            requestClose={requestClose}
            onCommand={onCommand}
          />
        )
      );
    try {
      renderPanel(state);
      const dialog = host.querySelector('[role="dialog"]');
      expect(dialog?.getAttribute('aria-label')).toBe('Model');
      const defaultOption = host.querySelector<HTMLElement>(
        '[role="row"][aria-selected="true"] button'
      );
      expect(defaultOption?.textContent).toContain('Use configured default');
      act(() => {
        defaultOption?.click();
      });
      expect(onCommand).toHaveBeenCalledTimes(1);
      expect(state.resetToRoomDefault).toHaveBeenCalledTimes(1);

      // Picking the default level of a plain-key model still closes without pinning key@level.
      const requestClose = vi.fn();
      const levelState = createState({
        models: [
          {
            key: 'deep',
            display_name: 'Deep',
            provider: 'acme',
            id: 'deep-1',
            reasoning_levels: ['low', 'medium', 'high'],
            reasoning_default: 'medium',
          },
        ],
        override: 'deep',
        reasoning: null,
        canMutate: true,
      });
      renderPanel(levelState, requestClose);
      act(() => {
        fireEvent.click(within(host).getByRole('button', { name: /^Deep/ }));
      });
      expect(levelState.selectModel).toHaveBeenCalledExactlyOnceWith('deep');
      vi.mocked(levelState.selectModel).mockClear();
      const defaultRadio = within(host).getByRole('button', {
        name: 'Medium, default',
        pressed: true,
      });
      act(() => {
        defaultRadio?.click();
      });
      expect(levelState.selectModel).not.toHaveBeenCalled();
      expect(requestClose).toHaveBeenCalledTimes(1);
    } finally {
      act(() => panelRoot.unmount());
      host.remove();
    }
  });
});

describe('ModelPicker inline provider usage', () => {
  let container: HTMLDivElement;
  let root: Root;
  let currentPathname = '';

  let currentLocation: ReturnType<typeof useLocation>;
  let back: () => void;
  function WithDestinations({ children }: { children: React.ReactNode }) {
    const navigate = useNavigate();
    back = () => {
      void navigate(-1);
    };
    currentLocation = useLocation();
    currentPathname = currentLocation.pathname;
    return <RoutedDestinationTestProvider>{children}</RoutedDestinationTestProvider>;
  }

  beforeEach(() => {
    currentPathname = '';
    mocks.ensureUsageLoaded.mockReset();
    mocks.usage.available = false;
    mocks.usage.runtimes = [];
    mocks.usage.snapshotsByRuntime = {};
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('triggers ensureLoaded(roomId), shows visual meter & accessible quotas strictly for state.runtime, and omits ambiguous groups', async () => {
    const snapshot = JSON.parse(JSON.stringify(contractFixture)) as ProviderUsageSnapshot;
    const runtimeKey = `${runtime.userId}:${runtime.deviceId}`;
    mocks.usage.available = true;
    mocks.usage.runtimes = [{ ...runtime, id: runtimeKey }];
    mocks.usage.snapshotsByRuntime = { [runtimeKey]: snapshot };

    const room = { roomId: '!room:example.org', getMember: () => undefined } as unknown as Room;
    const state = createState({
      models: [
        { key: 'opus_native', display_name: 'Opus', provider: 'Claude Code', id: 'claude-opus' },
        {
          key: 'sonnet_native',
          display_name: 'Sonnet',
          provider: 'Claude Code',
          id: 'claude-sonnet',
        },
        { key: 'neon', display_name: 'Neon', provider: 'OpenRouter', id: 'google/gemini-neon' },
        { key: 'haiku', display_name: 'Haiku', provider: 'Mixed', id: 'claude-haiku' },
        { key: 'astra', display_name: 'Astra', provider: 'Mixed', id: 'gpt-astra' },
      ],
    });

    act(() =>
      root.render(
        <MemoryRouter initialEntries={['/home/']}>
          <WithDestinations>
            <ModelPicker state={state} room={room} />
          </WithDestinations>
        </MemoryRouter>
      )
    );
    await click(container.querySelector('button[aria-label="Choose model"]')!);

    expect(mocks.ensureUsageLoaded).toHaveBeenCalledWith('!room:example.org');

    const claudeGroup = container.querySelector('[role="rowgroup"][aria-label="Claude Code"]')!;
    const claudeQuota = claudeGroup.querySelector('[data-inline-quota="claude_code:default"]')!;
    expect(claudeQuota.textContent).toBe('5h 62%·7d 78%');
    expect(claudeQuota.querySelector('[data-inline-quota-bar]')).not.toBeNull();
    // Accessible to screen readers: NOT inside aria-hidden and wired via aria-describedby, with 0 tab stops.
    expect(claudeQuota.closest('[aria-hidden="true"]')).toBeNull();
    expect(claudeQuota.getAttribute('role')).toBe('img');
    expect(claudeQuota.getAttribute('aria-label')).toContain('62% remaining');
    expect(claudeGroup.getAttribute('aria-describedby')).toBe(claudeQuota.getAttribute('id'));
    expect(claudeQuota.querySelectorAll('button, a, [tabindex]')).toHaveLength(0);

    const openRouterGroup = container.querySelector('[role="rowgroup"][aria-label="OpenRouter"]')!;
    expect(openRouterGroup.querySelector('[data-inline-quota="openrouter:1"]')?.textContent).toBe(
      '63% left'
    );

    const mixedGroup = container.querySelector('[role="rowgroup"][aria-label="Mixed"]')!;
    expect(mixedGroup.querySelector('[data-inline-quota]')).toBeNull();

    const footerButton = container.querySelector('[data-usage-footer] button') as HTMLButtonElement;
    expect(footerButton).not.toBeNull();
    expect(footerButton.textContent).toContain('All usage & limits');
    await click(footerButton);
    expect(currentPathname).toBe('/usage/');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('never shows another runtime quota when state.runtime has no snapshot', async () => {
    const snapshot = JSON.parse(JSON.stringify(contractFixture)) as ProviderUsageSnapshot;
    const otherRuntime = {
      id: '@other:example.org:OTHER',
      userId: '@other:example.org',
      deviceId: 'OTHER',
      curveKey: 'other-curve',
    };
    mocks.usage.available = true;
    mocks.usage.runtimes = [otherRuntime];
    mocks.usage.snapshotsByRuntime = { [otherRuntime.id]: snapshot };

    const state = createState({
      runtime,
      models: [
        { key: 'opus_native', display_name: 'Opus', provider: 'Claude Code', id: 'claude-opus' },
      ],
    });
    act(() =>
      root.render(
        <MemoryRouter initialEntries={['/home/']}>
          <ModelPicker state={state} />
        </MemoryRouter>
      )
    );
    await click(container.querySelector('button[aria-label="Choose model"]')!);

    expect(container.querySelector('[data-inline-quota]')).toBeNull();
    // Footer remains available so the user can still jump to /usage/ and switch runtimes.
    expect(container.querySelector('[data-usage-footer]')).not.toBeNull();
  });

  it('applies a stage before opening Model accounts and remembers the originating conversation', async () => {
    const state = createState({
      models: [
        {
          key: 'studio',
          display_name: 'Studio',
          provider: 'Lab',
          id: 'sketch',
          reasoning_levels: ['low', 'high'],
          reasoning_default: 'low',
        },
      ],
    });
    act(() =>
      root.render(
        <MemoryRouter initialEntries={['/home/room/test/?tab=one#reply']}>
          <WithDestinations>
            <ModelPicker state={state} />
          </WithDestinations>
        </MemoryRouter>
      )
    );
    await click(container.querySelector('button[aria-label="Choose model"]')!);

    expect(container.querySelector('[data-inline-quota]')).toBeNull();
    expect(container.querySelector('[data-usage-footer]')).toBeNull();
    const manage = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Manage accounts'
    );
    await click(screen.getByRole('button', { name: /^Studio/ }));
    expect(state.selectModel).not.toHaveBeenCalled();
    await click(manage!);
    expect(state.selectModel).toHaveBeenCalledExactlyOnceWith('studio');
    expect(currentLocation.pathname).toBe('/manage-connections/');
    expect(currentLocation.search).toBe('?view=models');
    expect(currentLocation.state).toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    act(() => back());
    expect(currentLocation).toMatchObject({
      pathname: '/home/room/test/',
      search: '?tab=one',
      hash: '#reply',
    });
  });

  it('links to Usage for personal Codex support without showing inline quotas', async () => {
    act(() =>
      root.render(
        <MemoryRouter initialEntries={['/home/']}>
          <WithDestinations>
            <PersonalCodexUsageAvailable value>
              <ModelPicker state={createState()} />
            </PersonalCodexUsageAvailable>
          </WithDestinations>
        </MemoryRouter>
      )
    );
    await click(container.querySelector('button[aria-label="Choose model"]')!);

    expect(container.querySelector('[data-inline-quota]')).toBeNull();
    const footer = screen.getByRole('button', { name: /All usage & limits/ });
    await click(footer);
    expect(currentPathname).toBe('/usage/');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps the current-only provider quota outside a Router without the usage footer', async () => {
    const snapshot = JSON.parse(JSON.stringify(contractFixture)) as ProviderUsageSnapshot;
    const runtimeKey = `${runtime.userId}:${runtime.deviceId}`;
    mocks.usage.available = true;
    mocks.usage.runtimes = [{ ...runtime, id: runtimeKey }];
    mocks.usage.snapshotsByRuntime = { [runtimeKey]: snapshot };

    const state = createState({
      override: 'opus_native',
      models: [
        { key: 'opus_native', display_name: 'Opus', provider: 'Claude Code', id: 'claude-opus' },
      ],
    });

    act(() => root.render(<ModelPicker state={state} />));
    const triggerButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose model"]'
    );
    expect(triggerButton).not.toBeNull();

    await click(triggerButton!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    const group = screen.getByRole('rowgroup', { name: 'Claude Code' });
    expect(group.querySelector('[data-inline-quota="claude_code:default"]')).not.toBeNull();
    expect(within(group).queryByRole('button')).toBeNull();
    expect(container.querySelector('[data-usage-footer]')).toBeNull();
  });
});
