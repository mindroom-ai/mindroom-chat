// @vitest-environment jsdom
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { KnownMembership, type MatrixClient, type Room } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ar from '../i18n/locales/additions/ar.json';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomProvider } from '../matrix/hooks/useRoom';
import type { TriggerWakeInfo } from '../matrix/protocol/triggerWake';
import { userRoomProfileAtom } from '../navigation/userRoomProfile';
import { roomTriggersDialogAtom } from '../navigation/roomDestinationDialogs';
import { getHomeRoomPath } from '../routes/pathUtils';
import { TriggerWakeMarker } from './TriggerWakeMarker';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- required by hoisted inference
const translated = vi.hoisted(() => ({ templates: {} as Record<string, string> }));
const copyMocks = vi.hoisted(() => ({
  copyToClipboard: vi.fn<(text: string, container?: Element | null) => Promise<boolean>>(),
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  const t = (key: string, options?: Record<string, unknown>) =>
    translated.templates[key]?.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(options?.[name])
    ) ?? translateFromEn(key, options);
  return { useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('../lib/dom', async () => {
  const actual = await vi.importActual<typeof import('../lib/dom')>('../lib/dom');
  return { ...actual, copyToClipboard: copyMocks.copyToClipboard };
});
vi.mock('./TriggerWakeMarker.css', () => ({
  Marker: 'Marker',
  Trigger: 'Trigger',
  Title: 'Title',
  Summary: 'Summary',
  Panel: 'Panel',
  PanelHeader: 'PanelHeader',
  Meta: 'Meta',
  MetaLink: 'MetaLink',
  CopyButton: 'CopyButton',
  Prompt: 'Prompt',
  InlineCode: 'InlineCode',
  Payload: 'Payload',
}));
vi.mock('./Time.css', () => ({}));
vi.mock('@tabler/icons-react', () => ({
  IconBolt: () => <svg />,
  IconClock: () => <svg data-testid="clock" />,
}));
vi.mock('../preferences/useHour24Clock', () => ({ useHour24Clock: () => [true, () => {}] }));
vi.mock('../preferences/useSettingValue', () => ({ useSettingValue: () => 'D MMM YYYY' }));

const TS = Date.UTC(2026, 0, 15, 12, 0);

const reactiveWake = (overrides: Partial<TriggerWakeInfo> = {}): TriggerWakeInfo => ({
  sourceKind: 'reactive',
  triggerId: 'tr_demo_watch',
  kind: 'pr.opened',
  sourceType: 'github',
  triage: 'Urgent fix',
  prompt: 'Review the incoming pull request.',
  eventJson: '{\n  "pr": 42\n}',
  rawBody: 'raw',
  ...overrides,
});

afterEach(() => {
  cleanup();
  translated.templates = {};
  copyMocks.copyToClipboard.mockReset();
});

describe('TriggerWakeMarker', () => {
  it('opens one scheduled row among others to its time, whole prompt and copy', async () => {
    copyMocks.copyToClipboard.mockResolvedValue(true);
    translated.templates['staleThreads.reasons.scheduled'] = ar.staleThreads.reasons.scheduled;
    const rawBody = '  @mindroom_helper:example.org Check the weather.\n<script>unsafe</script>\n';
    const wake: TriggerWakeInfo = { sourceKind: 'scheduled', prompt: rawBody, rawBody };
    const { container } = render(
      <>
        <TriggerWakeMarker wake={wake} ts={TS} />
        <TriggerWakeMarker wake={wake} ts={TS + 60_000} />
      </>
    );
    const [first, second] = screen.getAllByRole('button', {
      name: ar.staleThreads.reasons.scheduled,
      expanded: false,
    });
    expect(screen.getAllByTestId('clock')).toHaveLength(2);
    expect(container.textContent).not.toContain('Check the weather');
    fireEvent.click(second!);
    expect(first?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
      new Date(TS + 60_000).toISOString()
    );
    expect(container.textContent).toContain(rawBody);
    expect(container.querySelector('script')).toBeNull();
    const copy = screen.getByRole('button', { name: 'Copy Text' });
    fireEvent.click(copy);
    await waitFor(() => expect(copyMocks.copyToClipboard).toHaveBeenCalledWith(rawBody, copy));
  });

  it('renders a collapsed reactive wake pill and expands details in place', () => {
    const { container } = render(<TriggerWakeMarker wake={reactiveWake()} ts={TS} />);
    expect(container.querySelector('[data-trigger-wake="reactive"]')).not.toBeNull();

    const trigger = screen.getByRole('button');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBeNull();
    expect(trigger.textContent).toBe('Triggeredpr.opened · tr_demo_watch');
    expect(Array.from(trigger.querySelectorAll('bdi')).map((el) => el.textContent)).toEqual([
      'pr.opened',
      'tr_demo_watch',
    ]);
    expect(container.querySelector('[data-trigger-wake-details]')).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panel = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
    expect(panel?.getAttribute('data-trigger-wake-details')).toBe('true');
    expect(panel?.textContent).toContain('Trigger tr_demo_watch');
    expect(panel?.textContent).toContain('Source github / pr.opened');
    expect(panel?.textContent).toContain('Triage: Urgent fix');
    expect(panel?.querySelector('.Meta time')?.getAttribute('datetime')).toBe(
      new Date(TS).toISOString()
    );
    expect(panel?.textContent).toContain('Review the incoming pull request.');

    const payload = screen.getByRole('region', { name: 'Event payload JSON' });
    expect(payload.tagName).toBe('PRE');
    expect(payload.getAttribute('dir')).toBe('ltr');
    expect(payload.getAttribute('tabindex')).toBe('0');
    expect(payload.textContent).toBe('{\n  "pr": 42\n}');

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-trigger-wake-details]')).toBeNull();
  });

  it.each([
    ['github_pr', 'github_pr.update', 'Pull request update'],
    ['room_message', 'room.message', 'Room watch'],
    ['thread_tag', 'thread_tag.added', 'Thread tag'],
    ['script_check', 'script_check.match', 'Script check'],
    ['external_event', 'deployment.completed', 'Event subscription'],
    [undefined, 'github_pr.update', 'Pull request update'],
  ])('names a %s wake with kind %s without exposing its trigger ID', (sourceType, kind, label) => {
    render(
      <TriggerWakeMarker
        wake={reactiveWake({ kind, sourceType, sourceKind: sourceType ? 'reactive' : 'external' })}
      />
    );
    const toggle = screen.getByRole('button', { name: label });
    expect(toggle.textContent).not.toContain('tr_demo_watch');
    fireEvent.click(toggle);
    expect(screen.getByText(/Trigger tr_demo_watch/)).toBeTruthy();
  });

  it('renders an external webhook wake without timestamp or JSON payload', () => {
    const wake: TriggerWakeInfo = {
      sourceKind: 'external',
      triggerId: 'deploy-hook',
      kind: 'deploy.finished',
      prompt: 'Staging deploy completed.',
      rawBody: 'Staging deploy completed.',
    };
    const { container } = render(<TriggerWakeMarker wake={wake} />);
    expect(container.querySelector('[data-trigger-wake="external"]')).not.toBeNull();

    const trigger = screen.getByRole('button');
    expect(trigger.textContent).toBe('Webhookdeploy.finished · deploy-hook');

    fireEvent.click(trigger);
    const panel = container.querySelector('[data-trigger-wake-details="true"]');
    expect(panel?.textContent).toContain('Trigger deploy-hook');
    expect(panel?.textContent).toContain('Source deploy.finished');
    expect(panel?.textContent).toContain('Staging deploy completed.');
    expect(panel?.querySelector('time')).toBeNull();
    expect(panel?.querySelector('pre')).toBeNull();
  });

  it('falls back to sourceType in summary and deduplicates identical summary parts', () => {
    const { rerender } = render(
      <TriggerWakeMarker
        wake={reactiveWake({ kind: undefined, sourceType: 'monitor', triggerId: 'tr_mon' })}
      />
    );
    expect(screen.getByRole('button').textContent).toBe('Triggeredmonitor · tr_mon');

    rerender(
      <TriggerWakeMarker
        wake={reactiveWake({
          kind: 'deploy-hook',
          sourceType: undefined,
          triggerId: 'deploy-hook',
        })}
      />
    );
    expect(screen.getByRole('button').textContent).toBe('Triggereddeploy-hook');
  });

  it('reveals direction controls in untrusted fields while preserving Arabic bidi isolates', () => {
    translated.templates = {
      'mindroomUi.messages.triggerWakeMarker.triggerLabel':
        ar.mindroomUi.messages.triggerWakeMarker.triggerLabel,
    };
    render(
      <TriggerWakeMarker
        wake={reactiveWake({
          triggerId: 'tr_\u202Edemo',
          prompt: 'Check \u202Epayload',
          eventJson: '{"v": "\u202Ex"}',
        })}
      />
    );
    const trigger = screen.getByRole('button');
    expect(trigger.textContent).toContain('tr_<U+202E>demo');

    fireEvent.click(trigger);
    const panel = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
    expect(panel?.textContent).toContain('\u2068tr_<U+202E>demo\u2069');
    expect(panel?.textContent).toContain('Check <U+202E>payload');
    expect(panel?.querySelector('pre')?.textContent).toBe('{"v": "<U+202E>x"}');
  });

  it('renders safe clickable links in the expanded prompt while keeping JSON strictly plain text', () => {
    render(
      <TriggerWakeMarker
        wake={reactiveWake({
          prompt:
            'Inspect [build log](https://example.org/log), https://status.example.org/run/7, [bad](javascript:alert(1)), and <script>alert(1)</script>.',
          eventJson: '{"url": "[build log](https://example.org/log) https://example.org"}',
        })}
      />
    );

    fireEvent.click(screen.getByRole('button'));

    const markdownLink = screen.getByRole('link', { name: 'build log' });
    expect(markdownLink.getAttribute('href')).toBe('https://example.org/log');
    expect(markdownLink.getAttribute('target')).toBe('_blank');
    expect(markdownLink.getAttribute('rel')).toBe('noreferrer noopener');

    const bareLink = screen.getByRole('link', { name: 'https://status.example.org/run/7' });
    expect(bareLink.getAttribute('href')).toBe('https://status.example.org/run/7');
    expect(bareLink.getAttribute('target')).toBe('_blank');
    expect(bareLink.getAttribute('rel')).toBe('noreferrer noopener');

    expect(screen.getAllByRole('link')).toHaveLength(2);
    const panel = screen
      .getByRole('region', { name: 'Event payload JSON' })
      .closest('[data-trigger-wake-details="true"]');
    expect(panel?.querySelector('script')).toBeNull();
    expect(panel?.textContent).toContain('[bad](javascript:alert(1))');
    expect(panel?.textContent).toContain('<script>alert(1)</script>');

    const payload = screen.getByRole('region', { name: 'Event payload JSON' });
    expect(payload.querySelector('a')).toBeNull();
    expect(payload.textContent).toBe(
      '{"url": "[build log](https://example.org/log) https://example.org"}'
    );
  });

  it('copies rawBody from the expanded panel copy button with copied feedback', async () => {
    copyMocks.copyToClipboard.mockResolvedValue(true);
    const rawBody = '@mindroom_helper:example.org Deploy failed\n\n```json\n{"id": 9}\n```';
    render(<TriggerWakeMarker wake={reactiveWake({ rawBody })} />);

    fireEvent.click(screen.getByRole('button'));
    const copyButton = screen.getByRole('button', { name: 'Copy Text' });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(copyMocks.copyToClipboard).toHaveBeenCalledWith(rawBody, copyButton);
      expect(screen.getByRole('button', { name: 'Copied' })).toBe(copyButton);
    });
  });

  it('routes permalinks and raw references in the expanded prompt through the in-app mention handler', async () => {
    const ROOM_ID = '!ops:example.org';
    const eventId = '$HistoricalWakeEvent';
    const pair = `${eventId} (room ${ROOM_ID})`;
    const url = `https://example.net/(${ROOM_ID})`;
    const rawBody = `Review ${pair} and keep \`${ROOM_ID}\` as code. Inspect ${url}.`;
    const room = {
      roomId: ROOM_ID,
      name: 'Ops',
      getMyMembership: () => KnownMembership.Join,
      getCanonicalAlias: () => null,
      getAltAliases: () => [],
      isSpaceRoom: () => false,
      getThread: () => null,
      findEventById: () => undefined,
      getMember: (userId: string) =>
        userId === '@alice:example.org' ? { userId, name: 'Alice', rawDisplayName: 'Alice' } : null,
      getJoinedMembers: () => [],
      loadMembersIfNeeded: () => Promise.resolve(true),
    } as unknown as Room;
    const client = {
      getUserId: () => '@reader:example.org',
      getRoom: (roomId: string) => (roomId === ROOM_ID ? room : null),
      getRooms: () => [room],
      on: () => undefined,
      removeListener: () => undefined,
    } as unknown as MatrixClient;
    const store = createStore();
    function LocationProbe() {
      const location = useLocation();
      return <output data-testid="location">{location.pathname}</output>;
    }

    render(
      <JotaiProvider store={store}>
        <DestinationTestProvider>
          <MatrixClientProvider value={client}>
            <MemoryRouter initialEntries={['/home']}>
              <LocationProbe />
              <TriggerWakeMarker
                roomId={ROOM_ID}
                wake={reactiveWake({
                  prompt:
                    'See [thread](https://matrix.to/#/!ops:example.org/$evt1), https://matrix.to/#/!ops:example.org/$evt2, https://matrix.to/#/@alice:example.org, and [docs](https://example.org/docs). ' +
                    rawBody,
                  rawBody,
                  eventJson: JSON.stringify({ reference: pair }),
                })}
              />
            </MemoryRouter>
          </MatrixClientProvider>
        </DestinationTestProvider>
      </JotaiProvider>
    );

    fireEvent.click(screen.getByRole('button', { expanded: false }));

    const mdPermalink = screen.getByRole('link', { name: 'thread' });
    expect(mdPermalink.getAttribute('data-mention-id')).toBe(ROOM_ID);
    expect(mdPermalink.getAttribute('data-mention-event-id')).toBe('$evt1');
    expect(mdPermalink.getAttribute('class')).toBeNull();
    expect(fireEvent.click(mdPermalink)).toBe(false);
    expect(screen.getByTestId('location').textContent).toBe(getHomeRoomPath(ROOM_ID, '$evt1'));

    const [barePermalink, exactPill] = screen.getAllByRole('link', { name: 'Message in #Ops' });
    expect(exactPill?.getAttribute('data-mention-event-id')).toBe(eventId);
    expect(fireEvent.click(exactPill!)).toBe(false);
    expect(screen.getByTestId('location').textContent).toBe(getHomeRoomPath(ROOM_ID, eventId));
    expect(screen.getByText(ROOM_ID, { selector: 'code' })).toBeTruthy();
    expect(barePermalink?.getAttribute('data-mention-id')).toBe(ROOM_ID);
    expect(barePermalink?.getAttribute('data-mention-event-id')).toBe('$evt2');
    expect(fireEvent.click(barePermalink!)).toBe(false);
    expect(screen.getByTestId('location').textContent).toBe(getHomeRoomPath(ROOM_ID, '$evt2'));

    const userMention = screen.getByRole('link', { name: '@Alice' });
    expect(userMention.getAttribute('data-mention-id')).toBe('@alice:example.org');
    expect(fireEvent.click(userMention)).toBe(false);
    expect(store.get(userRoomProfileAtom)).toMatchObject({
      roomId: ROOM_ID,
      userId: '@alice:example.org',
    });

    const externalLink = screen.getByRole('link', { name: 'docs' });
    expect(externalLink.getAttribute('href')).toBe('https://example.org/docs');
    expect(externalLink.getAttribute('target')).toBe('_blank');
    expect(externalLink.getAttribute('rel')).toBe('noreferrer noopener');
    expect(externalLink.getAttribute('data-mention-id')).toBeNull();

    const urlLink = screen.getByRole('link', { name: url });
    expect(urlLink.getAttribute('href')).toBe(url);
    expect(urlLink.getAttribute('data-mention-id')).toBeNull();
    expect(screen.queryByRole('link', { name: '#Ops' })).toBeNull();

    const payload = screen.getByRole('region', { name: 'Event payload JSON' });
    expect(payload.querySelector('a')).toBeNull();
    expect(payload.textContent).toContain(pair);
    copyMocks.copyToClipboard.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Copy Text' }));
    await waitFor(() =>
      expect(copyMocks.copyToClipboard).toHaveBeenCalledWith(rawBody, expect.anything())
    );
  });

  it('links to its trigger row from the expanded panel when rendered inside the matching RoomProvider', () => {
    const store = createStore();
    render(
      <JotaiProvider store={store}>
        <DestinationTestProvider>
          <RoomProvider value={{ roomId: '!ops:example.org' } as Room}>
            <TriggerWakeMarker roomId="!ops:example.org" wake={reactiveWake()} />
          </RoomProvider>
        </DestinationTestProvider>
      </JotaiProvider>
    );

    // Collapsed pill stays unchanged.
    const expandButton = screen.getByRole('button', { expanded: false });
    expect(expandButton.textContent).toBe('Triggeredpr.opened · tr_demo_watch');
    expect(screen.queryByRole('button', { name: 'View trigger tr_demo_watch' })).toBeNull();

    fireEvent.click(expandButton);
    const linkButton = screen.getByRole('button', { name: 'View trigger tr_demo_watch' });
    expect(linkButton.getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(linkButton);

    expect(store.get(roomTriggersDialogAtom)).toEqual({
      roomId: '!ops:example.org',
      triggerId: 'tr_demo_watch',
      opener: linkButton,
    });
  });

  it('keeps the trigger ID as plain text outside a matching RoomProvider', () => {
    // Search previews have no RoomProvider.
    const { rerender } = render(
      <TriggerWakeMarker roomId="!ops:example.org" wake={reactiveWake()} />
    );
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.queryByRole('button', { name: /View trigger/ })).toBeNull();
    expect(document.querySelector('[data-trigger-wake-details]')?.textContent).toContain(
      'Trigger tr_demo_watch'
    );

    // Cross-room fork prefix rows sit inside another room's RoomProvider.
    rerender(
      <RoomProvider value={{ roomId: '!fork:example.org' } as Room}>
        <TriggerWakeMarker roomId="!ops:example.org" wake={reactiveWake()} />
      </RoomProvider>
    );
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.queryByRole('button', { name: /View trigger/ })).toBeNull();
    expect(document.querySelector('[data-trigger-wake-details]')?.textContent).toContain(
      'Trigger tr_demo_watch'
    );
  });
});
