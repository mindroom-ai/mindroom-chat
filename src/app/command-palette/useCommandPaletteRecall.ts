import { useEffect, useMemo, useState } from 'react';
import { startsWithUnspacedScript, type TextRange } from '../lib/fuzzyMatch';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getMemberDisplayName } from '../matrix/room';
import { useRecallRuntime } from '../search/RecallFeature';
import type { RecallEntry } from '../search/recallHistory';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import { recallMatchRanges, recallTextTier, type RecallQuery } from '../search/recallIndex';
import type { RecallRank, RecallWordRank } from '../search/recallIndex';
import { recallTargetKey, splitRecallText } from '../search/recallSources';
import { getSearchResultBodySnippet } from '../search/searchResultPreview';
import type { ExecutableCommandPaletteItem } from './commandPaletteItems';

export type CommandPaletteRecall = {
  items: ExecutableCommandPaletteItem[];
  ready?: boolean;
  busy?: boolean;
  note?: 'recall.messageUnavailable' | 'recall.offline' | 'recall.partial' | 'recall.missingKeys';
};
export type UseCommandPaletteRecall = (
  query: string,
  enabled: boolean,
  titlesOnly: boolean,
  parsed: RecallQuery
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
export const useCommandPaletteRecall: UseCommandPaletteRecall = (
  _query,
  enabled,
  titlesOnly,
  parsed
) => {
  const mx = useMatrixClient();
  const { runtime, revision } = useRecallRuntime(mx);
  const history = runtime?.history;
  const meaning = titlesOnly || parsed.strict ? undefined : runtime?.meaning;
  const coverage = history?.coverage();
  const status = meaning?.status();
  const ready = status?.ready;
  const text = enabled ? parsed.text : '';
  const key = useMemo<QueryKey>(() => ({ text, history, titlesOnly }), [text, history, titlesOnly]);
  const [lexical, setLexical] = useState<{ key: QueryKey; ranks: RecallWordRank[] }>();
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
  const read = useMemo(() => {
    const terms = new Set(parsed.terms.map(({ exact }) => exact.trim()));
    const cache = new WeakMap<
      RecallEntry,
      { tier: number; preview: (start: number) => ReturnType<typeof excerpt> }
    >();
    return (entry: RecallEntry) => {
      const cached = cache.get(entry);
      if (cached) return cached;
      const title = entry.kind === 'title';
      const tier = recallTextTier(parsed, entry.text, title);
      let last: { start: number; value: ReturnType<typeof excerpt> } | undefined;
      const preview = (start: number) => {
        if (last?.start === start) return last.value;
        const part = splitRecallText(entry.text).find((part) => part.start === start);
        const text = entry.text.slice(start, part?.end);
        const value = excerpt(text, tier ? recallMatchRanges(text, terms, title) : []);
        last = { start, value };
        return value;
      };
      const result = { tier, preview };
      cache.set(entry, result);
      return result;
    };
  }, [parsed]);
  useEffect(() => {
    if (!history || !text) return;
    let current = true;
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
          return { key, ranks: [...ranks.values()] };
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
  }, [key, meaning, coverage?.warming, status?.state, vector]);
  if (!history || !text || !coverage) return undefined;
  const words = lexical?.key === key ? lexical.ranks : [];
  const related =
    !status?.state && semantic?.key === key && semantic.provider === meaning ? semantic.ranks : [];
  const items = [...words, ...related].flatMap(
    ({ key: id, start, ...rank }: RecallRank | RecallWordRank): ExecutableCommandPaletteItem[] => {
      const byMeaning = !('tier' in rank);
      const entry = history.entries.get(id);
      if (!entry || !history.current(entry) || (titlesOnly && entry.kind !== 'title')) return [];
      const { tier, preview } = read(entry);
      if (byMeaning ? tier : !tier) return [];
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
      const row = {
        id,
        roomName: room.name,
        openRecall: select,
        recallRank: byMeaning ? undefined : { key: id, start, ...rank, tier },
      };
      return entry.kind === 'title'
        ? [
            {
              ...row,
              kind: 'thread',
              roomId: entry.roomId,
              threadId: entry.eventId,
              summaryText: entry.text.length <= SNIPPET_CHARS ? entry.text : preview(start).snippet,
            },
          ]
        : [
            {
              ...row,
              kind: 'message',
              threadName,
              senderName: getMemberDisplayName(room, entry.sender) ?? entry.sender,
              ...preview(start),
              timestamp: entry.timestamp,
              related: byMeaning,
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
            : undefined;
  return {
    items,
    ready: lexical?.key === key,
    busy: coverage.warming || lexical?.key !== key,
    note,
  };
};
