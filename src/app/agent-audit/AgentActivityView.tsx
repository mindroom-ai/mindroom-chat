import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Spinner, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { setOverlayOpenerFallback } from '../lib/overlayFocus';
import { KitButton } from '../ui/kit/Button';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { AgentActionDetailModal } from './AgentActionDetailModal';
import { AgentActionTimeline } from './AgentActionTimeline';
import { useAgentActionContext, useAuditRooms } from './useAgentActionContext';
import { AgentActivityFilters } from './AgentActivityFilters';
import { agentAuditErrorKey } from './agentAuditApi';
import { isRedactedAction, type AgentAction, type AgentActionFilters } from './agentAuditTypes';
import { useAgentActionDetail, useAgentAuditFeed, useAgentAuditOrigin } from './useAgentAudit';
import * as css from './agentAudit.css';

const TEXT_DEBOUNCE_MS = 300;

const originNotice = {
  pending: 'featureUi.agentAudit.discovering',
  unavailable: 'featureUi.agentAudit.discoveryUnavailable',
  no_direct: 'featureUi.agentAudit.noDirect',
} as const;

export function AgentActivityView() {
  const { t } = useTranslation();
  const origin = useAgentAuditOrigin();
  const mx = useMatrixClient();
  if (origin.status !== 'ready')
    return (
      <p role="status" className={css.State}>
        {t(originNotice[origin.status])}
      </p>
    );
  // Never carry filters or pending text to another account or backend.
  return (
    <AgentActivityFeed
      key={JSON.stringify([mx.getHomeserverUrl(), origin.userId, origin.selectedOrigin])}
      origin={origin}
    />
  );
}

function AgentActivityFeed({ origin }: { origin: ReturnType<typeof useAgentAuditOrigin> }) {
  const { t } = useTranslation();
  const feedEl = useRef<HTMLElement>(null);
  const rooms = useAuditRooms();
  const roomOptions = useMemo(
    () =>
      Array.from(rooms, ([value, room]) => ({ value, label: room.name || value })).sort(
        (a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value)
      ),
    [rooms]
  );
  const [everyCall, setEveryCall] = useState(false);
  const language = useAppLanguageCode();
  const dateTime = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium' }),
    [language]
  );
  const formatTime = (timestamp: string) => dateTime.format(new Date(timestamp));
  const [filterDraft, setDraft] = useState<AgentActionFilters>({});
  const draft =
    filterDraft.room_id && !rooms.has(filterDraft.room_id)
      ? { ...filterDraft, room_id: undefined }
      : filterDraft;
  if (draft !== filterDraft) setDraft(draft);
  const [text, setText] = useState<Pick<AgentActionFilters, 'agent_name' | 'q'>>({});
  const [selected, setSelected] = useState<{
    action: AgentAction;
    opener: HTMLElement;
  }>();
  const { transport, userId } = origin;
  const { agent_name: agentName, q } = draft;
  useEffect(() => {
    const timer = window.setTimeout(() => setText({ agent_name: agentName, q }), TEXT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [agentName, q]);

  const feed = useAgentAuditFeed(transport, userId, {
    ...draft,
    agent_name: text.agent_name,
    q: text.q,
  });
  const detail = useAgentActionDetail(transport, userId, selected?.action.action_id ?? '');
  const resetStaleFeed = useEffectEvent((actionId: string) => {
    if (feed.items.some((item) => item.action_id === actionId && !isRedactedAction(item)))
      void feed.refresh();
  });
  const maskedId = detail.data && isRedactedAction(detail.data) ? detail.data.action_id : undefined;
  useEffect(() => {
    if (maskedId) resetStaleFeed(maskedId);
  }, [maskedId]);
  const listedMask =
    selected &&
    !isRedactedAction(selected.action) &&
    feed.items.find(
      (item) => item.action_id === selected.action.action_id && isRedactedAction(item)
    );
  // Keep a newer mask in the open selection even if the list changes again.
  if (selected && listedMask) setSelected({ ...selected, action: listedMask });
  const detailData =
    selected && isRedactedAction(selected.action) && !maskedId ? undefined : detail.data;
  const context = useAgentActionContext(feed.items, rooms, detailData ?? selected?.action);
  const notice = feed.error
    ? t(agentAuditErrorKey(feed.error))
    : feed.isPaused
      ? t('featureUi.agentAudit.network')
      : feed.isLoading
        ? t('featureUi.agentAudit.loading')
        : !feed.filterError && feed.items.length === 0
          ? t('featureUi.agentAudit.empty')
          : undefined;
  return (
    <section ref={feedEl} tabIndex={-1} aria-label={t('agentAudit.title')} className={css.Activity}>
      <AgentActivityFilters
        origins={origin.origins}
        origin={origin.selectedOrigin}
        selectOrigin={origin.selectOrigin}
        rooms={roomOptions}
        everyCall={everyCall}
        setEveryCall={setEveryCall}
        draft={draft}
        update={(patch) => setDraft((previous) => ({ ...previous, ...patch }))}
        applyText={() => setText({ agent_name: agentName, q })}
        filterError={feed.filterError && t(`featureUi.agentAudit.${feed.filterError}`)}
        reset={() => {
          setDraft({});
          setText({});
        }}
        refresh={() => {
          void feed.refresh();
        }}
        refreshDisabled={!feed.canRefresh || feed.isFetching}
      />
      {feed.items.length > 0 && (
        <AgentActionTimeline
          items={feed.items}
          everyCall={everyCall}
          {...context}
          openDetail={(action, opener) => {
            setOverlayOpenerFallback(opener, () => feedEl.current ?? false);
            setSelected({ action, opener });
          }}
        />
      )}
      {notice && (
        <div role="status" className={css.State}>
          {feed.isLoading && <Spinner size="200" variant="Secondary" />}
          <Text size="T300">{notice}</Text>
        </div>
      )}
      {feed.hasNextPage && (
        <div className={css.Inline}>
          <KitButton
            disabled={feed.isFetching}
            onClick={() => {
              void feed.fetchNextPage();
            }}
          >
            {t('featureUi.agentAudit.loadMore')}
          </KitButton>
          {feed.isFetchingNextPage && (
            <Text size="T300" role="status">
              {t('featureUi.agentAudit.loadingMore')}
            </Text>
          )}
        </div>
      )}
      {selected && (
        <AgentActionDetailModal
          key={selected.action.action_id}
          action={selected.action}
          opener={selected.opener}
          close={() => setSelected(undefined)}
          query={{ ...detail, data: detailData }}
          isTargetRedacted={context.isTargetRedacted}
          formatTime={formatTime}
        />
      )}
    </section>
  );
}
