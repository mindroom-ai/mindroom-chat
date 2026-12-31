import type { RecallQuery } from '../search/recallIndex';
import type { CommandPaletteListSection } from './CommandPaletteList';
import type { CommandPaletteSource } from './commandPaletteItems';
import { getCommandPaletteSectionLimit } from './commandPaletteQuery';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';
import type { CommandPaletteTab } from './commandPaletteTypes';

export type PressedPaletteThread = {
  id: string;
  section: Pick<CommandPaletteListSection, 'id' | 'title'>;
  sectionIndex: number;
  rowIndex: number;
};

/** Retain one DOM option in its original group without freezing the ranked results. */
export function keepPressedThread(
  sections: CommandPaletteListSection[],
  pressed: PressedPaletteThread,
  threads: CommandPaletteSource['threads'],
  query: RecallQuery,
  tab: CommandPaletteTab
): CommandPaletteListSection[] {
  const { id } = pressed;
  const from = sections.find((section) => section.items.some((item) => item.id === id));
  const ranked = from?.items.find((row) => row.id === id);
  // A server title hit can share the ID but has message markup, not a thread option's DOM.
  const thread = ranked?.kind === 'thread' ? ranked : undefined;
  if (thread && from?.id === pressed.section.id) return sections;

  // A local match may still be eligible below the display cutoff.
  const local =
    !thread || pressed.section.id === 'threads' ? threads.find((row) => row.id === id) : undefined;
  const [match] = local
    ? matchCommandPaletteSection({
        items: [local],
        query,
        config: { ...commandPaletteSearchConfig.threads, limit: 1 },
      })
    : [];
  const item = match?.item ?? thread;
  if (!item) return sections;

  // Transfer the current item, not the old click handler, and never show a second copy.
  const next = sections.flatMap((section) => {
    if (section !== from) return [section];
    const items = section.items.filter((row) => row.id !== id);
    return items.length || section.busy || section.trailingNotes?.length
      ? [{ ...section, items }]
      : [];
  });
  const to = next.findIndex((section) => section.id === pressed.section.id);
  const section = next[to] ?? { ...pressed.section, items: [] };
  const items = [...section.items];
  const marks = new Map(section.marks);
  const limit = getCommandPaletteSectionLimit('threads', tab);
  const replace = match && section.id === 'threads' && items.length >= limit;
  const [displaced] = items.splice(replace ? limit - 1 : pressed.rowIndex, replace ? 1 : 0, item);
  if (displaced) marks.delete(displaced.id);
  const ranges = match?.marks ?? from?.marks?.get(id);
  if (ranges) marks.set(id, ranges);
  next.splice(to < 0 ? pressed.sectionIndex : to, to < 0 ? 0 : 1, { ...section, items, marks });
  return next;
}
