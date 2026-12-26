import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSetAtom } from 'jotai';
import { startsWithUnspacedScript, type TextRange } from '../lib/fuzzyMatch';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getMemberDisplayName } from '../matrix/room';
import { settingsModalAtom } from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import { RoomSettingsPage } from '../navigation/roomSettingsState';
import { useOpenRoomSettings } from '../navigation/useRoomSettingsState';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { useRecallRuntime } from '../search/RecallFeature';
import { recallSessionId, useRecallSettings } from '../search/recallSettings';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import { fuseRecallRanks, recallMatchRanges, recallQueryTerms } from '../search/recallIndex';
import type { RecallRank } from '../search/recallIndex';
import { recallTargetKey, splitRecallText } from '../search/recallSources';
import { getSearchResultBodySnippet } from '../search/searchResultPreview';
import type { CommandPaletteListNote } from './CommandPaletteList';
import type { ExecutableCommandPaletteItem } from './commandPaletteItems';

export type CommandPaletteRecall = {
  items: ExecutableCommandPaletteItem[];
  notes: CommandPaletteListNote[];
  actions: ExecutableCommandPaletteItem[];
};
export type UseCommandPaletteRecall = (
  query: string,
  enabled: boolean,
  titlesOnly: boolean
) => CommandPaletteRecall | undefined;

const SNIPPET_CHARS = 240;
const CJK_LEAD = 8;
const excerpt = (text: string, ranges: TextRange[]) => {
  const [first, last] = ranges[0] ?? [0, 0];
  if (!last) return { snippet: getSearchResultBodySnippet(text, [], SNIPPET_CHARS), ranges };
  const safe = (at: number) => Math.max(0, at - Number(/[\uDC00-\uDFFF]/u.test(text.charAt(at))));
  const unspaced = (at: number) =>
    startsWithUnspacedScript(text.slice(at, at + 2)) ||
    startsWithUnspacedScript(text.slice(safe(at - 1), at));
  const cjkLead = [...text.slice(safe(first - CJK_LEAD), first)].some(startsWithUnspacedScript);
  const lead = safe(first - (cjkLead ? CJK_LEAD : 20));
  const space = text.indexOf(' ', lead);
  const start = !lead || unspaced(lead) ? lead : Math.min(first, space < 0 ? first : space + 1);
  const shift = start ? 1 - start : 0;
  const limit = SNIPPET_CHARS - shift - 1;
  const edge = safe(limit);
  const cut = unspaced(edge) ? edge : text.lastIndexOf(' ', edge);
  const end = text.length <= limit + 1 ? text.length : Math.max(last, cut);
  return {
    snippet: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
    ranges: ranges.filter(([, b]) => b <= end).map(([a, b]): TextRange => [a + shift, b + shift]),
  };
};

type QueryKey = object;
export const useCommandPaletteRecall: UseCommandPaletteRecall = (query, enabled, titlesOnly) => {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const { runtime, revision } = useRecallRuntime(mx);
  const history = runtime?.history;
  const meaning = titlesOnly ? undefined : runtime?.meaning;
  const coverage = history?.coverage();
  const status = meaning?.status();
  const ready = status?.ready;
  const preferences = useRecallSettings(recallSessionId(mx));
  const providerState =
    preferences.mode === 'keywords' && preferences.review ? 'changed' : status?.state;
  const text = enabled ? query.trim() : '';
  const key = useMemo<QueryKey>(() => ({ text, history, titlesOnly }), [text, history, titlesOnly]);
  const [lexical, setLexical] = useState<{ key: QueryKey; ranks: RecallRank[] }>();
  const [vector, setVector] = useState<{
    key: QueryKey;
    vector: Float32Array;
    provider: typeof meaning;
  }>();
  const [semantic, setSemantic] = useState<{
    key: QueryKey;
    ranks: RecallRank[];
    provider: typeof meaning;
  }>();
  const [unavailable, setUnavailable] = useState<QueryKey>();
  const open = useOpenSearchResult();
  const settings = useSetAtom(settingsModalAtom);
  const openRoomSettings = useOpenRoomSettings();
  const roomId = useSelectedRoom();
  useEffect(() => {
    if (!history || !text) return;
    let current = true;
    void history.worker.send({ action: 'search', query: text, titlesOnly }).then((result) => {
      if (current) setLexical({ key, ranks: result?.ranks ?? [] });
    });
    return () => {
      current = false;
    };
  }, [history, key, revision, text, titlesOnly]);
  useEffect(() => {
    if (!meaning || !text) return;
    const timer = window.setTimeout(meaning.requestConnection, 250);
    return () => window.clearTimeout(timer);
  }, [meaning, text]);
  useEffect(() => {
    if (!meaning || !text || !ready) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void meaning.query(text, controller.signal).then((value) => {
        if (value && !controller.signal.aborted)
          setVector({ key, vector: value, provider: meaning });
      });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [key, meaning, ready, text]);
  useEffect(() => {
    if (!meaning || vector?.key !== key || vector.provider !== meaning || status?.state) return;
    const controller = new AbortController();
    void meaning.rank(vector.vector, controller.signal, (ranks) =>
      setSemantic({ key, ranks, provider: meaning })
    );
    return () => controller.abort();
  }, [key, meaning, revision, status?.state, vector]);
  if (!history || !text || !coverage) return undefined;
  const words = lexical?.key === key ? lexical.ranks : [];
  const related =
    !status?.state && semantic?.key === key && semantic.provider === meaning ? semantic.ranks : [];
  const warming = coverage.warming || lexical?.key !== key;
  const notes: CommandPaletteListNote[] = [];
  if (!titlesOnly) {
    notes.push({
      id: 'coverage',
      text: t('recall.coverage', coverage),
    });
    if (status)
      notes.push({
        id: 'semantic-coverage',
        text: t('recall.semanticCoverage', { count: status.count }),
      });
    if (!navigator.onLine) notes.push({ id: 'offline', text: t('recall.offline') });
    if (lexical?.key !== key)
      notes.push({ id: 'searching', text: t('recall.warming'), busy: true });
    else if (coverage.warming)
      notes.push({ id: 'indexing', text: t('recall.indexing'), busy: true });
    if (coverage.partial) notes.push({ id: 'partial', text: t('recall.partial') });
    if (coverage.missingKeys) notes.push({ id: 'keys', text: t('recall.missingKeys') });
    if (coverage.limited || status?.cacheLimited)
      notes.push({ id: 'limited', text: t('recall.limited') });
    if (providerState) notes.push({ id: 'provider', text: t(`recall.${providerState}`) });
    if (unavailable === key) notes.push({ id: 'stale', text: t('recall.messageUnavailable') });
  }
  const terms = new Set(recallQueryTerms(text));
  const items = fuseRecallRanks(words, related).flatMap(
    ({ key: id, start, related: byMeaning }): ExecutableCommandPaletteItem[] => {
      const entry = history.entries.get(id);
      if (!entry || !history.current(entry) || (titlesOnly && entry.kind !== 'title')) return [];
      const room = mx.getRoom(entry.roomId);
      if (!room) return [];
      let threadName: string | undefined;
      if (entry.kind === 'message' && entry.threadRootId) {
        const title = history.entries.get(
          recallTargetKey('title', entry.roomId, entry.threadRootId)
        );
        if (title && history.current(title)) threadName = title.text;
        else {
          const root = history.entries.get(
            recallTargetKey('message', entry.roomId, entry.threadRootId)
          );
          threadName =
            root && history.current(root)
              ? getSearchResultBodySnippet(root.text, [], SNIPPET_CHARS)
              : '';
        }
      }
      const range = splitRecallText(entry.text).find((part) => part.start === start);
      const passage = entry.text.slice(start, range?.end);
      const matches = byMeaning ? [] : recallMatchRanges(passage, terms, entry.kind === 'title');
      const select = async () => {
        const opened = await open(
          entry.roomId,
          {
            mainEventId: entry.eventId,
            threadRootId: entry.threadRootId,
            ...(entry.kind === 'title' ? { threadTitle: true } : {}),
          },
          { knownTarget: true, authorize: () => history.current(entry) }
        );
        if (!opened) setUnavailable(key);
        return opened;
      };
      const row = { id: `history:${id}`, roomName: room.name, recallKey: id, openRecall: select };
      return entry.kind === 'title'
        ? [
            {
              ...row,
              kind: 'thread',
              roomId: entry.roomId,
              threadId: entry.eventId,
              summaryText:
                entry.text.length <= SNIPPET_CHARS ? entry.text : excerpt(passage, matches).snippet,
            },
          ]
        : [
            {
              ...row,
              kind: 'message',
              threadName,
              senderName: getMemberDisplayName(room, entry.sender) ?? entry.sender,
              ...excerpt(passage, matches),
              timestamp: entry.timestamp,
              related: byMeaning,
            },
          ];
    }
  );
  if (titlesOnly) return { items, notes, actions: [] };
  if (!items.length && !warming) notes.push({ id: 'no-history-hits', text: t('recall.noMatches') });
  const actions: ExecutableCommandPaletteItem[] = [
    {
      id: 'recall-settings',
      kind: 'action',
      title: t('recall.settings'),
      onSelect: () =>
        settings({ initialPage: SettingsPages.StoragePage, initialSetting: 'recall' }),
    },
  ];
  if (coverage.partial && roomId)
    actions.push({
      id: 'recall-download-room',
      kind: 'action',
      title: t('recall.roomDownload'),
      onSelect: () => openRoomSettings(roomId, RoomSettingsPage.GeneralPage),
    });
  return { items, notes, actions };
};
