import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { getLocalizedLinkedThreadPreviewText } from '../../event-store/thread-links/linkedThreadPreview';
import { endpointKey, hasManualLink } from '../../event-store/thread-links/threadLinkEvidence';
import { createThreadLinkHistoryReader } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { replaceMatrixUserIdsWithDisplayNames } from '../../event-store/threads/threadMessagePreview';
import {
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { moveMenuFocus } from '../../ui/glass/menuBehaviour';
import { KitButton } from '../../ui/kit/Button';
import { FormSheet } from '../../ui/kit/FormSheet';
import { PickerOptions } from '../../ui/kit/PickerOptions';
import { SheetActions } from '../../ui/kit/PropertyList';
import { TextField } from '../../ui/kit/TextField';
import { addThreadLink, canWriteThreadLink, resolvePastedThread } from './threadLinkActions';
import { useThreadLinks } from './useThreadLinks';
import * as css from './ThreadLinks.css';

export function ThreadLinkPicker({
  room,
  threadId,
  onClose,
}: {
  room: Room;
  threadId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  const sessionId = useActiveSession()?.sessionId;
  const joinedRooms = useAtomValue(allRoomsAtom);
  const { roomId } = room;
  const links = useThreadLinks(room, threadId);
  const [revision, changed] = useForceUpdate();
  const [selected, select] = useState<string>();
  const [href, setHref] = useState('');
  const [stage, setStage] = useState<'lookup' | 'write'>();
  const busy = stage !== undefined;
  const [sourceChecked, setSourceChecked] = useState(false);
  const [error, setError] = useState<'invalid' | 'failed'>();
  const attempt = useRef<AbortController>(undefined);
  useEffect(() => {
    const unsubscribe = index.subscribeCatalogue(changed);
    const stopTitles = joinedRooms.map((id) =>
      subscribeToThreadSummaryState(sessionId, id, changed)
    );
    return () => {
      unsubscribe();
      stopTitles.forEach((stop) => stop());
    };
  }, [changed, index, joinedRooms, sessionId]);
  useEffect(() => {
    const controller = new AbortController();
    const { loadExact } = createThreadLinkHistoryReader(mx, room, controller.signal);
    void loadExact(threadId)
      .catch(() => undefined)
      .then(() => {
        if (!controller.signal.aborted) setSourceChecked(true);
      });
    return () => {
      controller.abort();
      attempt.current?.abort();
    };
  }, [mx, room, threadId]);
  const source = { roomId, threadId };
  const sourceReady = !!index.root(source) && canWriteThreadLink(mx, room);
  const options = useMemo(() => {
    void revision;
    const omit = new Set(links.filter(hasManualLink).map(({ other }) => endpointKey(other)));
    omit.add(endpointKey({ roomId, threadId }));
    return joinedRooms
      .flatMap((id) => {
        const candidate = mx.getRoom(id);
        if (!canWriteThreadLink(mx, candidate)) return [];
        const summaries = getThreadSummaryStateSnapshot(sessionId, id);
        return [...index.roots(id)].flatMap((root) => {
          const rootId = root.getId();
          if (!rootId) return [];
          const endpoint = { roomId: id, threadId: rootId };
          const value = endpointKey(endpoint);
          if (omit.has(value)) return [];
          const content = index.currentContent(id, root);
          const excerpt = getLocalizedLinkedThreadPreviewText(content, t);
          const title =
            summaries.get(rootId)?.summaryText ?? getThreadSummaryInfo(content)?.summaryText;
          const label = replaceMatrixUserIdsWithDisplayNames(
            candidate,
            title ?? excerpt ?? t('threadLinks.untitled')
          );
          const detail =
            title && excerpt && title !== excerpt
              ? `${candidate.name} · ${excerpt}`
              : candidate.name;
          return [
            {
              value,
              label: revealDirectionControls(label),
              detail: revealDirectionControls(detail),
              endpoint,
              ts: root.getTs(),
            },
          ];
        });
      })
      .sort((a, b) => b.ts - a.ts);
  }, [index, joinedRooms, links, mx, revision, roomId, sessionId, threadId, t]);
  const selection = options.find(({ value }) => value === selected)?.endpoint;
  const submit = async () => {
    if (!sourceReady || attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    setStage(selection ? 'write' : 'lookup');
    setError(undefined);
    try {
      const target =
        selection ??
        (await resolvePastedThread(mx, href, controller.signal).catch((error: unknown) => {
          if (isThreadHistoryUnavailable(error)) return undefined;
          throw error;
        }));
      if (controller.signal.aborted) return;
      if (!target || endpointKey(target) === endpointKey(source)) {
        setError('invalid');
        return;
      }
      setStage('write');
      await addThreadLink(mx, source, target);
      if (!controller.signal.aborted) onClose();
    } catch {
      if (!controller.signal.aborted) setError('failed');
    } finally {
      attempt.current = undefined;
      setStage(undefined);
      controller.abort();
    }
  };
  return (
    <FormSheet
      title={t('threadLinks.choose')}
      closeLabel={t('sharedUi.textViewer.close')}
      onClose={() => {
        attempt.current?.abort();
        onClose();
      }}
      busy={stage === 'write'}
      footer={
        <SheetActions>
          <KitButton
            tone="primary"
            disabled={!sourceReady || busy || (!selection && !href.trim())}
            onClick={() => void submit()}
          >
            {t('threadLinks.link')}
          </KitButton>
        </SheetActions>
      }
    >
      <div
        role="menu"
        tabIndex={-1}
        aria-label={t('threadLinks.choose')}
        className={css.Options}
        onKeyDown={(event) => moveMenuFocus(event, event.currentTarget)}
      >
        <PickerOptions
          searchable
          disabled={busy}
          limit={60}
          onSearchChange={() => select(undefined)}
          options={options}
          selected={(value) => selected === value}
          onChoose={(value) => {
            setHref('');
            select(value);
            setError(undefined);
          }}
        />
      </div>
      <form
        className={css.Paste}
        onSubmit={(event) => {
          event.preventDefault();
          if (href.trim()) void submit();
        }}
      >
        <TextField
          label={t('threadLinks.paste')}
          value={href}
          disabled={busy}
          error={error === 'invalid' ? t('threadLinks.invalid') : undefined}
          before={<Icon src={Icons.Link} size="100" aria-hidden />}
          onChange={(event) => {
            setHref(event.currentTarget.value);
            select(undefined);
            setError(undefined);
          }}
          {...ownDirectionLine}
        />
      </form>
      {(error === 'failed' || (sourceChecked && !sourceReady)) && (
        <Text role="alert" size="T300">
          {t('threadLinks.failed')}
        </Text>
      )}
    </FormSheet>
  );
}
