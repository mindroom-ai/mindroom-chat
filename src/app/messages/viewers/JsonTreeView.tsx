import React, { useContext, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import '../../theme/codeTokenStyles.css';
import { isComposingKey } from '../../lib/keyboard';
import { TextField } from '../../ui/kit/TextField';
import { IsolatedText, revealDirectionControls } from '../../ui/directional';
import {
  LONG_STRING_THRESHOLD,
  formatCopyValue,
  formatJsonStringInner,
  formatTimestampHint,
  getContainerEntries,
  isTimestampField,
  makeStringSnippet,
  splitHighlightSegments,
  type JsonContainer,
  type TreeFilterResult,
  type TreeStructureMeta,
} from './jsonSourceTree';
import * as css from './JsonTreeView.css';

type TreeStyles = Pick<
  typeof css,
  | 'ToolbarButton'
  | 'FilterGroup'
  | 'FilterField'
  | 'FilterCount'
  | 'TreeRoot'
  | 'TreeLine'
  | 'TreeGutter'
  | 'FoldButton'
  | 'TreeText'
  | 'TreeChildren'
  | 'FoldPill'
  | 'StringPreviewBtn'
  | 'StringLenPill'
  | 'StringPillWrap'
  | 'TimestampHint'
  | 'MatchMark'
  | 'RowCopyBtn'
  | 'RowCopyBtnCopied'
  | 'RowCopyIcon'
  | 'EmptyFilter'
>;
const TreeStylesContext = React.createContext<TreeStyles>(css);
const MAX_INDENT_DEPTH = 6;

const CopyMiniIcon = ({ className }: { className: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    aria-hidden="true"
  >
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

const HighlightedText = ({
  text,
  query,
  styles,
}: {
  text: string;
  query: string;
  styles: TreeStyles;
}) =>
  !query ? (
    <>{text}</>
  ) : (
    <>
      {splitHighlightSegments(text, query).map((seg, i) =>
        seg.match ? (
          <mark key={i} className={styles.MatchMark}>
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={i}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );

type TreeRowProps = {
  gutter?: React.ReactNode;
  copy?: { label: string; copied: boolean; onClick: (el: Element) => void };
  children: React.ReactNode;
};

const TreeRow = ({ gutter, copy, children }: TreeRowProps) => {
  const styles = useContext(TreeStylesContext);
  return (
    <div className={styles.TreeLine}>
      <span className={styles.TreeGutter} aria-hidden={gutter ? undefined : true}>
        {gutter}
      </span>
      <span className={styles.TreeText}>{children}</span>
      {copy && (
        <button
          type="button"
          className={classNames(styles.RowCopyBtn, copy.copied && styles.RowCopyBtnCopied)}
          onClick={(e) => copy.onClick(e.currentTarget)}
          aria-label={copy.label}
        >
          {copy.copied ? (
            <Icon src={Icons.Check} size="50" />
          ) : (
            <CopyMiniIcon className={styles.RowCopyIcon} />
          )}
        </button>
      )}
    </div>
  );
};

export type TreeCtx = {
  copiedId: string | null;
  collapsed: ReadonlySet<string>;
  foldStrings: boolean;
  overrides: Readonly<Record<string, boolean>>;
  filter: TreeFilterResult | null;
  language: string;
  eventDefaults?: boolean;
  toggleContainer: (path: string) => void;
  toggleString: (path: string) => void;
  copy: (id: string, text: string, el: Element) => void;
};

const JsonTreeContext = React.createContext<TreeCtx | null>(null);

function JsonTreeNode({
  value,
  path,
  keyName,
  depth,
  hasTrailingComma,
}: {
  value: unknown;
  path: string;
  keyName?: string;
  depth: number;
  hasTrailingComma: boolean;
}) {
  const { t } = useTranslation();
  const ctx = useContext(JsonTreeContext);
  const styles = useContext(TreeStylesContext);
  const foldBtnRef = useRef<HTMLButtonElement>(null);
  if (!ctx || (ctx.filter && !ctx.filter.visiblePaths.has(path))) return null;

  const query = ctx.filter?.query ?? '';
  const shownKey = keyName !== undefined ? revealDirectionControls(keyName) : undefined;
  const comma = hasTrailingComma ? <span className="token punctuation">,</span> : null;
  const keyPrefix = keyName !== undefined && (
    <>
      <span className="token property">
        &quot;
        <HighlightedText text={formatJsonStringInner(keyName)} query={query} styles={styles} />
        &quot;
      </span>
      <span className="token punctuation">: </span>
    </>
  );
  const rowCopy = {
    copied: ctx.copiedId === `row:${path}`,
    label:
      shownKey !== undefined
        ? t('sharedUi.eventSourceViewer.copyField', { field: shownKey })
        : t('sharedUi.eventSourceViewer.copyValue'),
    onClick: (el: Element) => ctx.copy(`row:${path}`, formatCopyValue(value), el),
  };
  const foldBtn = (collapsed: boolean, disabled: boolean, name: string, onClick: () => void) => (
    <button
      ref={foldBtnRef}
      type="button"
      className={styles.FoldButton}
      disabled={disabled}
      aria-expanded={!collapsed}
      aria-label={t(
        collapsed
          ? 'sharedUi.eventSourceViewer.expandNode'
          : 'sharedUi.eventSourceViewer.collapseNode',
        { name }
      )}
      onClick={disabled ? undefined : onClick}
    >
      <Icon src={collapsed ? Icons.ChevronRight : Icons.ChevronBottom} size="50" />
    </button>
  );
  const unfoldKeepingFocus = (toggle: (p: string) => void) => {
    toggle(path);
    foldBtnRef.current?.focus();
  };

  if (value !== null && typeof value === 'object') {
    const isArray = Array.isArray(value);
    const entries = getContainerEntries(value as JsonContainer, path);
    const [open, close] = isArray ? ['[', ']'] : ['{', '}'];
    if (entries.length === 0) {
      return (
        <TreeRow copy={rowCopy}>
          {keyPrefix}
          <span className="token punctuation">{`${open}${close}`}</span>
          {comma}
        </TreeRow>
      );
    }
    const forceOpen = ctx.filter?.autoExpandPaths.has(path) ?? false;
    const isCollapsed = !forceOpen && ctx.collapsed.has(path);
    const label = shownKey ?? `${open}${close}`;
    if (isCollapsed) {
      const summary = t(
        isArray ? 'sharedUi.eventSourceViewer.itemCount' : 'sharedUi.eventSourceViewer.keyCount',
        { count: entries.length }
      );
      return (
        <div>
          <TreeRow
            gutter={foldBtn(true, false, label, () => ctx.toggleContainer(path))}
            copy={rowCopy}
          >
            {keyPrefix}
            <span className="token punctuation">{open}</span>
            <button
              type="button"
              className={styles.FoldPill}
              aria-expanded={false}
              onClick={() => unfoldKeepingFocus(ctx.toggleContainer)}
            >
              <IsolatedText text={summary} />
            </button>
            <span className="token punctuation">{close}</span>
            {comma}
          </TreeRow>
        </div>
      );
    }
    const visible = ctx.filter
      ? entries.filter((e) => ctx.filter!.visiblePaths.has(e.path))
      : entries;
    return (
      <div>
        <TreeRow
          gutter={foldBtn(false, forceOpen, label, () => ctx.toggleContainer(path))}
          copy={rowCopy}
        >
          {keyPrefix}
          <span className="token punctuation">{open}</span>
        </TreeRow>
        <div className={depth < MAX_INDENT_DEPTH ? styles.TreeChildren : undefined}>
          {visible.map((e, i) => (
            <JsonTreeNode
              key={e.segment}
              value={e.value}
              path={e.path}
              keyName={e.key}
              depth={depth + 1}
              hasTrailingComma={i < visible.length - 1}
            />
          ))}
        </div>
        <TreeRow>
          <span className="token punctuation">{close}</span>
          {comma}
        </TreeRow>
      </div>
    );
  }

  const isLong = typeof value === 'string' && value.length > LONG_STRING_THRESHOLD;
  const matched = ctx.filter?.matchedValuePaths.has(path) ?? false;
  const folded =
    isLong &&
    !matched &&
    (Object.hasOwn(ctx.overrides, path) ? Boolean(ctx.overrides[path]) : ctx.foldStrings);
  const tokenClass =
    typeof value === 'number'
      ? 'token number'
      : typeof value === 'boolean'
        ? 'token keyword'
        : value === null
          ? 'token tag'
          : 'token string';
  const quoted = tokenClass === 'token string';
  const leafText = quoted ? formatJsonStringInner(String(value)) : String(value);
  const hint =
    ctx.eventDefaults && typeof value === 'number' && isTimestampField(keyName, value)
      ? formatTimestampHint(value, ctx.language)
      : undefined;

  return (
    <TreeRow
      gutter={
        isLong
          ? foldBtn(folded, matched, shownKey ?? '""', () => ctx.toggleString(path))
          : undefined
      }
      copy={rowCopy}
    >
      {keyPrefix}
      {folded && typeof value === 'string' ? (
        <button
          type="button"
          className={styles.StringPreviewBtn}
          onClick={() => unfoldKeepingFocus(ctx.toggleString)}
          aria-expanded={false}
        >
          <span className="token string">{makeStringSnippet(value)}</span>
        </button>
      ) : (
        <span className={tokenClass}>
          {quoted && '"'}
          <HighlightedText text={leafText} query={query} styles={styles} />
          {quoted && '"'}
        </span>
      )}
      {isLong && typeof value === 'string' ? (
        <span className={styles.StringPillWrap}>
          <button
            type="button"
            className={styles.StringLenPill}
            disabled={!folded && matched}
            aria-expanded={!folded}
            aria-label={t(
              folded
                ? 'sharedUi.eventSourceViewer.expandString'
                : 'sharedUi.eventSourceViewer.collapseString'
            )}
            onClick={!folded && matched ? undefined : () => ctx.toggleString(path)}
          >
            {folded ? (
              <IsolatedText
                text={t('sharedUi.eventSourceViewer.charCount', { count: value.length })}
              />
            ) : (
              t('sharedUi.eventSourceViewer.collapseAll')
            )}
          </button>
          {comma}
        </span>
      ) : (
        comma
      )}
      {hint && (
        <span className={classNames('token comment', styles.TimestampHint)}>
          {' // '}
          <bdi>{hint}</bdi>
        </span>
      )}
    </TreeRow>
  );
}

export type TreeViewState = {
  collapsed: Set<string> | null;
  foldStrings: boolean;
  overrides: Record<string, boolean>;
};
export const INITIAL_TREE_VIEW: TreeViewState = {
  collapsed: null,
  foldStrings: true,
  overrides: {},
};
type UpdateTreeView = (updater: (state: TreeViewState) => TreeViewState) => void;

export function treeToggles(updateView: UpdateTreeView, structure: TreeStructureMeta) {
  const toggleContainer = (path: string) =>
    updateView((s) => {
      const next = new Set(s.collapsed ?? structure.defaultCollapsed);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { ...s, collapsed: next };
    });
  const toggleString = (path: string) =>
    updateView((s) => ({
      ...s,
      overrides: {
        ...s.overrides,
        [path]: !(Object.hasOwn(s.overrides, path) ? s.overrides[path] : s.foldStrings),
      },
    }));

  return { toggleContainer, toggleString };
}

export function JsonTreeActions({
  foldStrings,
  structure,
  updateView,
  isRaw = false,
  styles = css,
}: {
  foldStrings: boolean;
  structure: TreeStructureMeta;
  updateView: UpdateTreeView;
  isRaw?: boolean;
  styles?: TreeStyles;
}) {
  const { t } = useTranslation();
  return (
    <>
      {' '}
      <button
        type="button"
        className={styles.ToolbarButton}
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
      <button
        type="button"
        className={styles.ToolbarButton}
        disabled={isRaw}
        onClick={() =>
          updateView((s) => ({ ...s, collapsed: new Set(), foldStrings: false, overrides: {} }))
        }
      >
        {t('sharedUi.eventSourceViewer.expandAll')}
      </button>
      <button
        type="button"
        className={styles.ToolbarButton}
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
  styles = css,
}: {
  filter: TreeFilterResult | null;
  filterQuery: string;
  setFilterQuery: (query: string) => void;
  isRaw?: boolean;
  styles?: TreeStyles;
}) {
  const { t } = useTranslation();
  const filterInputRef = useRef<HTMLInputElement>(null);
  return (
    <div
      className={styles.FilterGroup}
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
        className={styles.FilterField}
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
        <span className={styles.FilterCount} aria-live="polite">
          <IsolatedText
            text={t('sharedUi.eventSourceViewer.matchCount', { count: filter.matchCount })}
          />
        </span>
      )}
    </div>
  );
}

export function JsonTreeView({
  value,
  context,
  styles = css,
}: {
  value: unknown;
  context: TreeCtx;
  styles?: TreeStyles;
}) {
  const { t } = useTranslation();
  const { filter } = context;
  if (filter?.matchCount === 0)
    return (
      <div className={styles.EmptyFilter}>
        <IsolatedText text={t('sharedUi.eventSourceViewer.noMatches', { query: filter.query })} />
      </div>
    );
  return (
    <div className={styles.TreeRoot}>
      <TreeStylesContext value={styles}>
        <JsonTreeContext value={context}>
          <JsonTreeNode value={value} path="" depth={0} hasTrailingComma={false} />
        </JsonTreeContext>
      </TreeStylesContext>
    </div>
  );
}
