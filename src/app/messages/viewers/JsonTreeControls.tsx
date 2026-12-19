import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../../lib/keyboard';
import { IsolatedText } from '../../ui/directional';
import { TextField } from '../../ui/kit/TextField';
import type { TreeFilterResult, TreeStructureMeta } from './jsonSourceTree';
import type { UpdateTreeView } from './JsonTreeView';
import * as css from './JsonTreeView.css';

export function JsonTreeToolbar({
  foldStrings,
  structure,
  updateView,
  isRaw = false,
}: {
  foldStrings: boolean;
  structure: TreeStructureMeta;
  updateView: UpdateTreeView;
  isRaw?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {/* eslint-disable-next-line mindroom/no-raw-button -- Collapse all fits the narrow JSON toolbar beside expansion and string folding. */}
      <button
        type="button"
        className={css.ToolbarButton}
        disabled={isRaw}
        onClick={() =>
          updateView((s) => ({
            ...s,
            collapsed: new Set(structure.allCollapsibleAtDepthGte1),
            foldStrings: true,
            overrides: {},
          }))
        }
      >
        {t('sharedUi.eventSourceViewer.collapseAll')}
      </button>
      {/* eslint-disable-next-line mindroom/no-raw-button -- Expand all shares the JSON toolbar's compact sizing and raw-mode locking. */}
      <button
        type="button"
        className={css.ToolbarButton}
        disabled={isRaw}
        onClick={() =>
          updateView((s) => ({ ...s, collapsed: new Set(), foldStrings: false, overrides: {} }))
        }
      >
        {t('sharedUi.eventSourceViewer.expandAll')}
      </button>
      {/* eslint-disable-next-line mindroom/no-raw-button -- Fold strings retains pressed-hover paint alongside the other tree tools. */}
      <button
        type="button"
        className={css.ToolbarButton}
        aria-pressed={foldStrings}
        disabled={isRaw}
        onClick={() => updateView((s) => ({ ...s, foldStrings: !s.foldStrings, overrides: {} }))}
      >
        {t('sharedUi.eventSourceViewer.foldStrings')}
      </button>
    </>
  );
}

export function JsonTreeFilter({
  filter,
  filterQuery,
  setFilterQuery,
  isRaw = false,
}: {
  filter: TreeFilterResult | null;
  filterQuery: string;
  setFilterQuery: (query: string) => void;
  isRaw?: boolean;
}) {
  const { t } = useTranslation();
  const filterInputRef = useRef<HTMLInputElement>(null);
  return (
    <div
      className={css.FilterGroup}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || isRaw || !filterQuery || isComposingKey(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setFilterQuery('');
        filterInputRef.current?.focus();
      }}
    >
      <TextField
        ref={filterInputRef}
        type="search"
        className={css.FilterField}
        value={filterQuery}
        disabled={isRaw}
        placeholder={t('sharedUi.eventSourceViewer.filterPlaceholder')}
        ariaLabel={t('sharedUi.eventSourceViewer.filterPlaceholder')}
        clear={
          !isRaw && filterQuery
            ? { label: t('commandPalette.clearSearch'), onClear: () => setFilterQuery('') }
            : undefined
        }
        onChange={(e) => setFilterQuery(e.target.value)}
      />
      {filter && (
        <span className={css.FilterCount} aria-live="polite">
          <IsolatedText
            text={t('sharedUi.eventSourceViewer.matchCount', { count: filter.matchCount })}
          />
        </span>
      )}
    </div>
  );
}
