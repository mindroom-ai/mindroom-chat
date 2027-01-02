import { useMemo } from 'react';
import { useAtom } from 'jotai';
import { getCompactLaterSortAtom } from '../../preferences/compactLaterSort';
import {
  getCompactRoomSectionsAtom,
  type CompactRoomSections,
  type CompactThreadLayout,
} from './compactRoomSections';
import type { CompactSectionHeaderProps } from './CompactSectionHeader';
import type { CompactThreadSectionId } from './compactThreadSections';

export type CompactSectionControls = {
  sectionOrder?: readonly CompactThreadSectionId[];
  foldedSections: readonly CompactThreadSectionId[];
  laterSort: CompactSectionHeaderProps['laterSort'];
  onToggleFold: (id: CompactThreadSectionId) => void;
  onReorder: (order: CompactThreadSectionId[]) => void;
};

/** The account's shared section controls, using the view's effective layout, not its saved one. */
export function useCompactSectionControls(
  userId: string,
  resolveLayout: (choice: CompactRoomSections) => CompactThreadLayout
) {
  const [choice, update] = useAtom(useMemo(() => getCompactRoomSectionsAtom(userId), [userId]));
  const [preferredLaterSort, setLaterSort] = useAtom(
    useMemo(() => getCompactLaterSortAtom(userId), [userId])
  );
  const layout = resolveLayout(choice);
  const sectionControls: CompactSectionControls = {
    sectionOrder: choice.order,
    foldedSections: choice.folded,
    laterSort:
      layout === 'group' ? { value: preferredLaterSort, onChange: setLaterSort } : undefined,
    onToggleFold: (id) => update({ type: 'TOGGLE_FOLD', id }),
    onReorder: (order) => update({ type: 'REORDER_SECTIONS', order }),
  };
  return {
    layout,
    laterSort: sectionControls.laterSort?.value ?? 'nextUp',
    sectionControls,
    onSelectLayout: (next: CompactThreadLayout) => update({ type: 'SET_LAYOUT', layout: next }),
  };
}
