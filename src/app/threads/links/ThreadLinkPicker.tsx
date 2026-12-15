import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import {
  endpointKey,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { getLocalizedThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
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
  const links = useThreadLinks(room, threadId);
  const [revision, refresh] = useState(0);
  const [selected, select] = useState<string>();
  const [href, setHref] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'invalid' | 'failed'>();
  const attempt = useRef<AbortController>(undefined);
  useEffect(() => {
    const unsubscribe = index.subscribeCatalogue(() => refresh((n) => n + 1));
    return () => {
      unsubscribe();
      attempt.current?.abort();
    };
  }, [index]);
  const options = useMemo(() => {
    void revision;
    const omit = new Set(
      links
        .filter(({ evidence }) => evidence.some(({ manualId }) => manualId))
        .map(({ other }) => endpointKey(other))
    );
    omit.add(endpointKey({ roomId: room.roomId, threadId }));
    return mx
      .getRooms()
      .flatMap((candidate) => {
        if (!canWriteThreadLink(mx, candidate)) return [];
        return [...(index.roots(candidate.roomId) ?? [])].flatMap((root) => {
          const id = root.getId();
          if (!id || root.isRedacted()) return [];
          const endpoint = { roomId: candidate.roomId, threadId: id };
          const value = endpointKey(endpoint);
          if (omit.has(value)) return [];
          const content = index.currentContent(candidate.roomId, root);
          const label = revealDirectionControls(
            getThreadSummaryInfo(content)?.summaryText ??
              getLocalizedThreadMessagePreviewText(content, t) ??
              t('threadLinks.untitled')
          );
          return [
            {
              value,
              label,
              detail: revealDirectionControls(candidate.name),
              endpoint,
              ts: root.getTs(),
            },
          ];
        });
      })
      .sort((a, b) => b.ts - a.ts);
  }, [index, links, mx, revision, room.roomId, threadId, t]);
  const selection = options.find(({ value }) => value === selected)?.endpoint;
  const submit = async (picked: ThreadEndpoint | undefined) => {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const target =
        picked ?? (await resolvePastedThread(mx, href, controller.signal).catch(() => undefined));
      if (controller.signal.aborted) return;
      if (!target || endpointKey(target) === endpointKey({ roomId: room.roomId, threadId })) {
        setError('invalid');
        return;
      }
      await addThreadLink(mx, { roomId: room.roomId, threadId }, target);
      if (!controller.signal.aborted) onClose();
    } catch {
      if (!controller.signal.aborted) setError('failed');
    } finally {
      attempt.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <FormSheet
      title={t('threadLinks.choose')}
      closeLabel={t('threadLinks.close')}
      onClose={onClose}
      busy={busy}
      footer={
        <SheetActions>
          <KitButton
            tone="primary"
            disabled={busy || (!selection && !href.trim())}
            onClick={() => void submit(selection)}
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
          if (href.trim()) void submit(undefined);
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
      {error === 'failed' && (
        <Text role="alert" size="T300">
          {t('threadLinks.failed')}
        </Text>
      )}
    </FormSheet>
  );
}
