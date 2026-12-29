import { useStore } from 'jotai';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { TextRange } from '../lib/fuzzyMatch';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getMemberDisplayName } from '../matrix/room';
import { useRecallRuntime } from '../search/RecallFeature';
import { makeHighlightRegex } from '../search/highlightRegex';
import type { RecallEntry } from '../search/recallHistory';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import { recallMatchRanges, recallTextTier, type RecallQuery } from '../search/recallIndex';
import type { RecallRank, RecallWordRank } from '../search/recallIndex';
import { recallTargetKey, splitRecallText } from '../search/recallSources';
import { getSearchResultBodySnippet } from '../search/searchResultPreview';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../threads/cross-room/crossRoomThreadIndex';
import type { ExecutableCommandPaletteItem } from './commandPaletteItems';
import { safeSnippetOffset, snippetLeadStart, touchesUnspacedScript } from './snippetLead';

export type CommandPaletteRecall = {
  items: ExecutableCommandPaletteItem[];
  ready?: boolean;
  busy?: boolean;
  note?:
    | 'recall.messageUnavailable'
    | 'recall.offline'
    | 'recall.partial'
    | 'recall.missingKeys'
    | 'recall.limited';
};
export type UseCommandPaletteRecall = (
  parsed: RecallQuery,
  enabled: boolean,
  titlesOnly: boolean
) => CommandPaletteRecall | undefined;

const SNIPPET_CHARS = 240;
const excerpt = (text: string, ranges: TextRange[], phrase: string[]) => {
  const hit = makeHighlightRegex(phrase)?.exec(text);
  const [first, last] = hit ? [hit.index, hit.index + hit[0].length] : (ranges[0] ?? [0, 0]);
  if (!last) return { snippet: getSearchResultBodySnippet(text, [], SNIPPET_CHARS), ranges };
  const start = snippetLeadStart(text, first);
  const shift = start ? 1 - start : 0;
  const limit = SNIPPET_CHARS - shift - 1;
  const edge = safeSnippetOffset(text, limit);
  const cut = touchesUnspacedScript(text, edge) ? edge : text.lastIndexOf(' ', edge);
  const end = text.length <= limit + 1 ? text.length : Math.max(last, cut);
  return {
    snippet: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
    ranges: ranges.flatMap(([a, b]): TextRange[] =>
      a >= start && b <= end ? [[a + shift, b + shift]] : []
    ),
  };
};

type QueryKey = object;
export const useCommandPaletteRecall: UseCommandPaletteRecall = (parsed, enabled, titlesOnly) => {
  const mx = useMatrixClient();
  const indexedThreads = useStore().get(crossRoomThreadIndexAtom).entries;
  const { runtime, revision } = useRecallRuntime(mx);
  const history = runtime?.history;
  const meaning = titlesOnly || parsed.strict ? undefined : runtime?.meaning;
  const coverage = history?.coverage();
  const status = meaning?.status();
  const ready = status?.ready;
  const text = enabled ? parsed.text : '';
  const key = useMemo<QueryKey>(() => ({ text, history, titlesOnly }), [text, history, titlesOnly]);
  const scope = useMemo(() => ({ key, meaning }), [key, meaning]);
  const [lexical, setLexical] = useState<{
    key: QueryKey;
    ranks: RecallWordRank[];
    warming: boolean;
  }>();
  const [vector, setVector] = useState<{ scope: typeof scope; value: Float32Array }>();
  const [semantic, setSemantic] = useState<{
    scope: typeof scope;
    ranks: Map<string, RecallRank & { entry: RecallEntry | undefined }>;
  }>();
  const refresh = useRef<() => void>(undefined);
  const latestRevision = useEffectEvent(() => revision);
  const latestWarming = useEffectEvent(() => coverage?.warming ?? false);
  const [unavailable, setUnavailable] = useState<QueryKey>();
  const open = useOpenSearchResult();
  const read = useMemo(() => {
    const terms = new Set(parsed.terms.map(({ exact }) => exact.trim()));
    const cache = new WeakMap<
      RecallEntry,
      { tier: number; preview: (start: number, byMeaning: boolean) => ReturnType<typeof excerpt> }
    >();
    return (entry: RecallEntry) => {
      const cached = cache.get(entry);
      if (cached) return cached;
      const title = entry.kind === 'title';
      const tier = recallTextTier(parsed, entry.text, title);
      const last = new Map<boolean, { start: number; value: ReturnType<typeof excerpt> }>();
      const preview = (start: number, byMeaning: boolean) => {
        const previous = last.get(byMeaning);
        if (previous?.start === start) return previous.value;
        const part = splitRecallText(entry.text).find((part) => part.start === start);
        const text = entry.text.slice(start, part?.end);
        const row = byMeaning
          ? excerpt(text, [], [])
          : excerpt(text, recallMatchRanges(text, terms, title), parsed.phrase);
        last.set(byMeaning, { start, value: row });
        return row;
      };
      const result = { tier, preview };
      cache.set(entry, result);
      return result;
    };
  }, [parsed]);
  useEffect(() => {
    if (!history || !text) return;
    let current = true;
    const warming = latestWarming();
    void history.worker.send({ action: 'search', query: parsed, titlesOnly }).then((result) => {
      if (current)
        setLexical((previous) => {
          const ranks = new Map(result?.ranks?.map((hit) => [hit.key, hit]));
          for (const hit of previous?.key === key ? previous.ranks : []) {
            const entry = history.entries.get(hit.key);
            if (entry && history.current(entry) && !ranks.has(hit.key)) {
              const tier = read(entry).tier;
              if (tier) ranks.set(hit.key, { ...hit, tier });
            }
          }
          return { key, ranks: [...ranks.values()], warming };
        });
    });
    return () => {
      current = false;
    };
  }, [history, key, parsed, read, revision, text, titlesOnly]);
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
        if (value && !controller.signal.aborted) setVector({ scope, value });
      });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [meaning, ready, scope, text]);
  useEffect(() => {
    if (!history || !meaning || vector?.scope !== scope || status?.state) return;
    const controller = new AbortController();
    let scanned: number | undefined;
    let running: Promise<void> | undefined;
    const scan = () => {
      if (running || controller.signal.aborted || scanned === latestRevision()) return;
      scanned = latestRevision();
      running = meaning
        .rank(vector.value, controller.signal, (ranks) => {
          if (controller.signal.aborted) return;
          const hits = ranks.map((hit) => ({ ...hit, entry: history.entries.get(hit.key) }));
          setSemantic((previous) => {
            const next = new Map(hits.map((hit) => [hit.key, hit]));
            for (const [id, hit] of previous?.scope === scope ? previous.ranks : []) {
              if (!next.has(id) && hit.entry && history.current(hit.entry)) next.set(id, hit);
            }
            return { scope, ranks: next };
          });
        })
        .finally(() => {
          running = undefined;
          scan();
        });
    };
    refresh.current = scan;
    scan();
    return () => {
      controller.abort();
      refresh.current = undefined;
    };
  }, [history, meaning, scope, status?.state, vector]);
  useEffect(() => refresh.current?.(), [revision]);
  if (!history || !text || !coverage) return undefined;
  const words = lexical?.key === key ? lexical.ranks : [];
  const related = ready && semantic?.scope === scope ? semantic.ranks.values() : [];
  const items = [...words, ...related].flatMap(
    ({ key: id, start, ...rank }): ExecutableCommandPaletteItem[] => {
      const byMeaning = !('tier' in rank);
      const entry = byMeaning ? rank.entry : history.entries.get(id);
      if (!entry || !history.current(entry) || (titlesOnly && entry.kind !== 'title')) return [];
      const { tier, preview } = read(entry);
      if (!byMeaning && !tier) return [];
      const room = mx.getRoom(entry.roomId);
      if (!room) return [];
      let threadRootId = entry.threadRootId;
      let threadName: string | undefined;
      let threadTitleKey: string | undefined;
      let titleInfo: RecallEntry['titleInfo'];
      if (entry.kind === 'message') {
        const rootId = threadRootId ?? entry.eventId;
        const titleKey = recallTargetKey('title', entry.roomId, rootId);
        const title = history.entries.get(titleKey);
        if (title && history.current(title)) {
          threadName = title.text;
          titleInfo = title.titleInfo;
        } else if (rootId !== entry.eventId) {
          const root = history.entries.get(recallTargetKey('message', entry.roomId, rootId));
          threadName =
            root && history.current(root)
              ? getSearchResultBodySnippet(root.text, [], SNIPPET_CHARS)
              : '';
        } else {
          const indexKey = getCrossRoomThreadIndexKey(entry.roomId, rootId);
          if (threadRootId || room.getThread(rootId) || indexedThreads.has(indexKey))
            threadName = '';
        }
        if (threadName !== undefined) {
          threadRootId = rootId;
          if (!byMeaning) threadTitleKey = titleKey;
        }
      }
      const select = async () => {
        const opened = await open(
          entry.roomId,
          {
            mainEventId: entry.eventId,
            threadRootId,
            ...(entry.kind === 'title' ? { threadTitle: true } : {}),
          },
          { knownTarget: true, authorize: () => history.current(entry) }
        );
        if (!opened) setUnavailable(key);
        return opened;
      };
      const row = {
        id,
        roomName: room.name,
        openRecall: select,
        recallRank: byMeaning ? undefined : { key: id, start, ...rank, tier },
        related: byMeaning,
      };
      return entry.kind === 'title'
        ? [
            {
              ...row,
              kind: 'thread',
              titleInfo: entry.titleInfo,
              roomId: entry.roomId,
              threadId: entry.eventId,
              summaryText:
                entry.text.length <= SNIPPET_CHARS ? entry.text : preview(start, byMeaning).snippet,
            },
          ]
        : [
            {
              ...row,
              kind: 'message',
              threadName,
              ...(threadTitleKey && { threadTitleKey, titleInfo }),
              senderName: getMemberDisplayName(room, entry.sender) ?? entry.sender,
              ...preview(start, byMeaning),
              timestamp: entry.timestamp,
            },
          ];
    }
  );
  const note =
    unavailable === key
      ? 'recall.messageUnavailable'
      : !navigator.onLine
        ? 'recall.offline'
        : coverage.partial
          ? 'recall.partial'
          : coverage.missingKeys
            ? 'recall.missingKeys'
            : coverage.limited
              ? 'recall.limited'
              : undefined;
  return {
    items,
    ready: lexical?.key === key,
    busy: coverage.warming || lexical?.key !== key || lexical.warming,
    note,
  };
};
