import { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Spinner, Text } from 'folds';
import { ClientEvent, RoomEvent } from 'matrix-js-sdk';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { AgentActionDetailModal } from './AgentActionDetailModal';
import { AgentActivityFilters } from './AgentActivityFilters';
import { agentAuditErrorMessage } from './agentAuditApi';
import type { AgentAction, AgentActionFilters } from './agentAuditTypes';
import { useAgentAuditFeed, useAgentAuditOrigin } from './useAgentAudit';
import { auditStrings as s, categoryLabels, statusLabels } from './strings';
import * as css from './agentAudit.css';

const TEXT_DEBOUNCE_MS = 300;

const useRoomOptions = () => {
  const mx = useMatrixClient();
  const [version, update] = useForceUpdate();
  useEffect(() => {
    mx.on(ClientEvent.Room, update);
    mx.on(ClientEvent.DeleteRoom, update);
    mx.on(RoomEvent.MyMembership, update);
    mx.on(RoomEvent.Name, update);
    return () => {
      mx.removeListener(ClientEvent.Room, update);
      mx.removeListener(ClientEvent.DeleteRoom, update);
      mx.removeListener(RoomEvent.MyMembership, update);
      mx.removeListener(RoomEvent.Name, update);
    };
  }, [mx, update]);
  return useMemo(() => {
    void version;
    return mx
      .getRooms()
      .filter((room) => isJoinedRoom(room) && !room.isSpaceRoom())
      .map((room) => ({ value: room.roomId, label: room.name || room.roomId }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  }, [mx, version]);
};

function ActionBadges({ action }: { action: AgentAction }) {
  const statusVariant =
    action.status === 'failed'
      ? 'Critical'
      : action.status === 'denied' || action.status === 'running'
        ? 'Warning'
        : 'Success';
  return (
    <span className={css.Inline}>
      <Badge variant={statusVariant} fill="Soft" radii="300">
        <Text size="L400">{statusLabels[action.status]}</Text>
      </Badge>
      <Badge variant="Secondary" fill="Soft" radii="300">
        <Text size="L400">{categoryLabels[action.category]}</Text>
      </Badge>
    </span>
  );
}

const originNotice = {
  pending: s.discovering,
  unavailable: s.discoveryUnavailable,
  no_direct: s.noDirect,
};

export function AgentActivityView() {
  const origin = useAgentAuditOrigin();
  if (origin.status !== 'ready')
    return (
      <p role="status" className={css.State}>
        {originNotice[origin.status]}
      </p>
    );
  // Keep drafts and action selections inside their account.
  return <AgentActivityFeed key={origin.userId} origin={origin} />;
}

function AgentActivityFeed({ origin }: { origin: ReturnType<typeof useAgentAuditOrigin> }) {
  const mx = useMatrixClient();
  const rooms = useRoomOptions();
  const language = useAppLanguageCode();
  const dateTime = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }),
    [language]
  );
  const formatTime = (timestamp: string) => dateTime.format(new Date(timestamp));
  const [filterDraft, setDraft] = useState<AgentActionFilters>({});
  const draft =
    filterDraft.room_id && !rooms.some(({ value }) => value === filterDraft.room_id)
      ? { ...filterDraft, room_id: undefined }
      : filterDraft;
  if (draft !== filterDraft) setDraft(draft);
  const [text, setText] = useState<Pick<AgentActionFilters, 'agent_name' | 'q'>>({});
  const [selected, setSelected] = useState<{
    action: AgentAction;
    opener: HTMLElement;
    transportKey?: string;
  }>();
  const { transport, userId } = origin;
  if (selected && selected.transportKey !== transport?.key) setSelected(undefined);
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
  const notice = feed.error
    ? agentAuditErrorMessage(feed.error)
    : feed.isPaused
      ? s.network
      : feed.isLoading
        ? s.loading
        : !feed.filterError && feed.items.length === 0
          ? s.empty
          : undefined;
  return (
    <section aria-label={s.activity} className={css.Activity}>
      <AgentActivityFilters
        origins={origin.origins}
        origin={origin.selectedOrigin}
        selectOrigin={origin.selectOrigin}
        rooms={rooms}
        draft={draft}
        update={(patch) => setDraft((previous) => ({ ...previous, ...patch }))}
        applyText={() => setText({ agent_name: agentName, q })}
        filterError={feed.filterError}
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
        // Keep list semantics in Safari VoiceOver when list-style is none.
        // eslint-disable-next-line jsx-a11y/no-redundant-roles
        <ul role="list" aria-label={s.results} className={css.List}>
          {feed.items.map((action) => (
            <li key={action.action_id}>
              <button
                type="button"
                className={css.ActionRow}
                onClick={(event) =>
                  setSelected({ action, opener: event.currentTarget, transportKey: transport?.key })
                }
              >
                <span className={css.ActionText}>
                  <strong>{action.summary}</strong>
                  <span className={css.Inline}>
                    <span>{action.agent_name}</span>
                    {action.room_id && (
                      <span>{mx.getRoom(action.room_id)?.name || action.room_id}</span>
                    )}
                    {action.tool_name && <span>{action.tool_name}</span>}
                  </span>
                </span>
                <span className={css.ActionMeta}>
                  <ActionBadges action={action} />
                  <time dateTime={action.timestamp}>{formatTime(action.timestamp)}</time>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {notice && (
        <div role="status" className={css.State}>
          {feed.isLoading && <Spinner size="200" variant="Secondary" />}
          <Text size="T300">{notice}</Text>
        </div>
      )}
      {feed.hasNextPage && (
        <div className={css.Inline}>
          <Button
            type="button"
            variant="Secondary"
            fill="Soft"
            radii="300"
            disabled={feed.isFetching}
            onClick={() => {
              void feed.fetchNextPage();
            }}
          >
            <Text size="B400">{s.loadMore}</Text>
          </Button>
          {feed.isFetchingNextPage && (
            <Text size="T300" role="status">
              {s.loadingMore}
            </Text>
          )}
        </div>
      )}
      {selected && selected.transportKey === transport?.key && (
        <AgentActionDetailModal
          key={selected.action.action_id}
          action={selected.action}
          opener={selected.opener}
          close={() => setSelected(undefined)}
          transport={transport}
          userId={userId}
          formatTime={formatTime}
        />
      )}
    </section>
  );
}
