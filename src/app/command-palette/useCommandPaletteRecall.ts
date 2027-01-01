import { useStore } from 'jotai';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { TextRange } from '../lib/fuzzyMatch';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getMemberDisplayName } from '../matrix/room';
import { useRecallRuntime } from '../search/RecallFeature';
import { makeHighlightRegex } from '../search/highlightRegex';
import type { RecallEntry, RecallHistory } from '../search/recallHistory';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import {
  recallMatchRanges,
  type RecallQuery,
  type RecallRank,
  type RecallWordRank,
} from '../search/recallIndex';
import { splitRecallText } from '../search/recallText';
import { recallTargetKey } from '../event-store/cache/keywordEntries';
import { getSearchResultBodySnippet } from '../search/searchResultPreview';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../threads/cross-room/crossRoomThreadIndex';
import type { ExecutableCommandPaletteItem } from './commandPaletteItems';
import type { OpenRecall } from './commandPaletteTypes';
import { safeSnippetOffset, snippetLeadStart, touchesUnspacedScript } from './snippetLead';

export type CommandPaletteRecall = {
  items: ExecutableCommandPaletteItem[];
  ready?: boolean;
  busy?: boolean;
  note?: 'recall.messageUnavailable' | 'recall.partial' | 'recall.missingKeys' | 'recall.limited';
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

function contextKeys(entry: RecallEntry) {
  if (entry.kind !== 'message') return [];
  const root = entry.threadRootId ?? entry.eventId;
  return [
    recallTargetKey('title', entry.roomId, root),
    ...(root === entry.eventId ? [] : [recallTargetKey('message', entry.roomId, root)]),
  ];
}

async function mergeWinners<R extends RecallRank>(
  ranks: R[],
  previous: { ranks: R[]; entries: Map<string, RecallEntry> } | undefined,
  entries: Map<string, RecallEntry>,
  history: RecallHistory,
  limit: number,
  canKeep?: (key: string, entry: RecallEntry) => boolean
) {
  if (!previous || ranks.length >= limit) return ranks;
  const fresh = new Set(ranks.map(({ key }) => key));
  const candidates = new Map<string, RecallEntry>();
  const carry = previous.ranks.filter(({ key }) => {
    const entry = previous.entries.get(key);
    if (!entry || fresh.has(key) || !history.current(entry) || (canKeep && !canKeep(key, entry)))
      return false;
    candidates.set(key, entry);
    for (const id of contextKeys(entry)) {
      const context = previous.entries.get(id);
      if (context && !entries.has(id)) candidates.set(id, context);
    }
    return true;
  });
  if (!carry.length) return ranks;
  const verified = await history.verify(candidates.values());
  const next = [...ranks];
  const retain = (key: string) => {
    const entry = candidates.get(key);
    if (!entry || !verified.has(entry) || !history.current(entry)) return undefined;
    entries.set(key, entry);
    return entry;
  };
  for (const hit of carry) {
    if (next.length >= limit) break;
    const entry = retain(hit.key);
    if (!entry) continue;
    next.push(hit);
    for (const id of contextKeys(entry)) if (!entries.has(id)) retain(id);
  }
  return next;
}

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
    entries: Map<string, RecallEntry>;
    warming: boolean;
  }>();
  const [vector, setVector] = useState<{ scope: typeof scope; value: Float32Array }>();
  const [semantic, setSemantic] = useState<{
    scope: typeof scope;
    ranks: RecallRank[];
    entries: Map<string, RecallEntry>;
  }>();
  const lastQuery = useRef('');
  const refresh = useRef<() => void>(undefined);
  const latestRevision = useEffectEvent(() => revision);
  const latestWarming = useEffectEvent(() => coverage?.warming ?? false);
  const previousLexical = useEffectEvent(() => (lexical?.key === key ? lexical : undefined));
  const previousSemantic = useEffectEvent(() => (semantic?.scope === scope ? semantic : undefined));
  const [unavailable, setUnavailable] = useState<QueryKey>();
  const open = useOpenSearchResult();
  const read = useMemo(() => {
    const terms = new Set(parsed.terms.map(({ exact }) => exact.trim()));
    const cache = new WeakMap<
      RecallEntry,
      (start: number, byMeaning: boolean) => ReturnType<typeof excerpt>
    >();
    return (entry: RecallEntry) => {
      const cached = cache.get(entry);
      if (cached) return cached;
      const title = entry.kind === 'title';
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
      cache.set(entry, preview);
      return preview;
    };
  }, [parsed]);
  useEffect(() => {
    const activate = lastQuery.current !== text;
    if (history || !text) lastQuery.current = text;
    if (!history || !text) return;
    let current = true;
    const warming = latestWarming();
    const checked = new Map<string, RecallEntry | undefined>();
    const search = async (retry: boolean): Promise<void> => {
      const result = await history.search(parsed, titlesOnly, retry && activate);
      if (!current) return;
      const keys = result?.ranks.map(({ key }) => key) ?? [];
      const interrupted = new Map<string, RecallEntry>();
      const entries = keys.length
        ? await history.resolve(keys, true, (key, entry) => {
            if (entry) interrupted.set(key, entry);
          })
        : new Map<string, RecallEntry>();
      if (!current) return;
      let rerank = false;
      const ranks = (result?.ranks ?? []).filter((hit) => {
        const matches = (entry?: RecallEntry) =>
          entry && entry.stamp === result?.stamps.get(hit.key) && entry.timestamp === hit.ts;
        const entry = entries.get(hit.key);
        const accepted = !!matches(entry);
        const read = entry ?? interrupted.get(hit.key);
        // An interruption can confirm an earlier winner, but cannot undo a definite miss.
        checked.set(
          hit.key,
          matches(read) && (!checked.has(hit.key) || matches(checked.get(hit.key)))
            ? read
            : undefined
        );
        rerank ||= !accepted;
        return accepted;
      });
      // A peer or overlay can change a winner between reads. Re-rank to fill the cutoff,
      // rather than showing mismatched text or silently dropping a still-matching winner.
      if (retry && rerank) return search(false);
      const next = await mergeWinners(
        ranks,
        previousLexical(),
        entries,
        history,
        100,
        (id, entry) => {
          const read = checked.get(id);
          return (
            !checked.has(id) || (read?.stamp === entry.stamp && read.timestamp === entry.timestamp)
          );
        }
      );
      if (current) setLexical({ key, ranks: next, entries, warming });
    };
    void search(true);
    return () => {
      current = false;
    };
  }, [history, key, parsed, revision, text, titlesOnly]);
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
        .rank(vector.value, controller.signal, async (ranks, entries) => {
          if (controller.signal.aborted) return;
          const next = await mergeWinners(ranks, previousSemantic(), entries, history, 50);
          if (!controller.signal.aborted) setSemantic({ scope, ranks: next, entries });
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
  const related = ready && semantic?.scope === scope ? semantic.ranks : [];
  const items = [
    ...words.map((rank) => ({ rank, word: rank })),
    ...related.map((rank) => ({ rank, word: undefined })),
  ].flatMap(({ rank: { key: id, start }, word }): ExecutableCommandPaletteItem[] => {
    const byMeaning = !word;
    const rows = byMeaning ? semantic?.entries : lexical?.entries;
    const entry = rows?.get(id);
    if (!entry || !history.current(entry) || (titlesOnly && entry.kind !== 'title')) return [];
    const preview = read(entry);
    const room = mx.getRoom(entry.roomId);
    if (!room) return [];
    let threadRootId = entry.threadRootId;
    let threadName: string | undefined;
    if (entry.kind === 'message') {
      const rootId = threadRootId ?? entry.eventId;
      const titleKey = recallTargetKey('title', entry.roomId, rootId);
      const title = rows?.get(titleKey) ?? history.entries.get(titleKey);
      if (title && history.current(title)) threadName = title.text;
      else if (rootId !== entry.eventId) {
        const rootKey = recallTargetKey('message', entry.roomId, rootId);
        const root = rows?.get(rootKey) ?? history.entries.get(rootKey);
        threadName =
          root && history.current(root)
            ? getSearchResultBodySnippet(root.text, [], SNIPPET_CHARS)
            : '';
      } else {
        const indexKey = getCrossRoomThreadIndexKey(entry.roomId, rootId);
        if (threadRootId || room.getThread(rootId) || indexedThreads.has(indexKey)) threadName = '';
      }
      if (threadName !== undefined) threadRootId = rootId;
    }
    const select: OpenRecall = async (isCurrent = () => true) => {
      await history.revalidateMembership();
      if (!isCurrent()) return false;
      const verified = await history.verify([entry]);
      if (!isCurrent()) return false;
      const opened =
        verified.has(entry) &&
        (await open(
          entry.roomId,
          {
            mainEventId: entry.eventId,
            threadRootId,
            ...(entry.kind === 'title' ? { threadTitle: true } : {}),
          },
          { knownTarget: true, authorize: () => isCurrent() && history.current(entry) }
        ));
      if (!opened && isCurrent()) setUnavailable(key);
      return opened;
    };
    const row = {
      id,
      roomName: room.name,
      openRecall: select,
      recallRank: word,
      related: byMeaning,
    };
    return entry.kind === 'title'
      ? [
          {
            ...row,
            kind: 'thread',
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
            senderName: getMemberDisplayName(room, entry.sender) ?? entry.sender,
            ...preview(start, byMeaning),
            timestamp: entry.timestamp,
          },
        ];
  });
  const note =
    unavailable === key
      ? 'recall.messageUnavailable'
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
