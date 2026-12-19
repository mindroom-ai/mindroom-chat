import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import '../../theme/codeTokenStyles.css';
import { CopyMiniIcon } from './CopyMiniIcon';
import { IsolatedText, revealDirectionControls } from '../../ui/directional';
import {
  LONG_STRING_THRESHOLD,
  formatCopyValue,
  formatJsonStringInner,
  formatTimestampHint,
  getContainerEntries,
  isTimestampField,
  makeStringSnippet,
  type HighlightSegment,
  type JsonContainer,
  type TreeFilterResult,
  type TreeStructureMeta,
} from './jsonSourceTree';
import * as css from './JsonTreeView.css';

const MAX_INDENT_DEPTH = 6;

const renderHighlights = (segments: HighlightSegment[] | undefined) =>
  segments?.map((seg, i) =>
    seg.match ? (
      <mark key={i} className={css.MatchMark}>
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={i}>{seg.text}</React.Fragment>
    )
  );

type TreeRowProps = {
  gutter?: React.ReactNode;
  copy?: { label: string; copied: boolean; onClick: (el: Element) => void };
  children: React.ReactNode;
};

const TreeRow = ({ gutter, copy, children }: TreeRowProps) => {
  return (
    <div className={css.TreeLine}>
      <span className={css.TreeGutter} aria-hidden={gutter ? undefined : true}>
        {gutter}
      </span>
      <span className={css.TreeText}>{children}</span>
      {copy && (
        // eslint-disable-next-line mindroom/no-raw-button -- The copy icon stays inside the JSON row and shares its copied feedback.
        <button
          type="button"
          className={classNames(css.RowCopyBtn, copy.copied && css.RowCopyBtnCopied)}
          onClick={(e) => copy.onClick(e.currentTarget)}
          aria-label={copy.label}
        >
          {copy.copied ? (
            <Icon src={Icons.Check} size="50" />
          ) : (
            <CopyMiniIcon className={css.RowCopyIcon} />
          )}
        </button>
      )}
    </div>
  );
};

type InteractiveTreeCtx = {
  compact?: false;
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

type CompactTreeCtx = { compact: true };
type TreeCtx = InteractiveTreeCtx | CompactTreeCtx;

export const COMPACT_TREE_CONTEXT: TreeCtx = { compact: true };

function JsonTreeNode({
  value,
  path,
  keyName,
  depth,
  hasTrailingComma,
  ctx,
}: {
  value: unknown;
  path: string;
  keyName?: string;
  depth: number;
  hasTrailingComma: boolean;
  ctx: TreeCtx;
}) {
  const { t } = useTranslation();
  const foldBtnRef = useRef<HTMLButtonElement>(null);

  const filter = ctx.compact ? null : ctx.filter;
  const shownKey = keyName !== undefined ? revealDirectionControls(keyName) : undefined;
  const comma = hasTrailingComma ? <span className="token punctuation">,</span> : null;
  const keyPrefix = keyName !== undefined && (
    <>
      <span className="token property">
        &quot;
        {renderHighlights(filter?.keyHighlights.get(path)) ?? formatJsonStringInner(keyName)}
        &quot;
      </span>
      <span className="token punctuation">: </span>
    </>
  );
  const rowCopy = ctx.compact
    ? undefined
    : {
        copied: ctx.copiedId === `row:${path}`,
        label:
          shownKey !== undefined
            ? t('sharedUi.eventSourceViewer.copyField', { field: shownKey })
            : t('sharedUi.eventSourceViewer.copyValue'),
        onClick: (el: Element) => ctx.copy(`row:${path}`, formatCopyValue(value), el),
      };
  const foldBtn = (collapsed: boolean, disabled: boolean, name: string, onClick: () => void) => (
    // eslint-disable-next-line mindroom/no-raw-button -- Tree expansion uses an aligned caret with conditional focus and availability.
    <button
      ref={foldBtnRef}
      type="button"
      className={css.FoldButton}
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
    const forceOpen = filter?.autoExpandPaths.has(path) ?? false;
    const isCollapsed = ctx.compact ? depth > 0 : !forceOpen && ctx.collapsed.has(path);
    const label = shownKey ?? `${open}${close}`;
    const gutter = ctx.compact
      ? undefined
      : foldBtn(isCollapsed, forceOpen, label, () => ctx.toggleContainer(path));
    if (isCollapsed) {
      const summary = t(
        isArray ? 'sharedUi.eventSourceViewer.itemCount' : 'sharedUi.eventSourceViewer.keyCount',
        { count: entries.length }
      );
      return (
        <div>
          <TreeRow gutter={gutter} copy={rowCopy}>
            {keyPrefix}
            <span className="token punctuation">{open}</span>
            {ctx.compact ? (
              <IsolatedText text={summary} />
            ) : (
              // eslint-disable-next-line mindroom/no-raw-button -- The folded node is a syntax token whose replacement restores focus.
              <button
                type="button"
                className={css.FoldPill}
                aria-expanded={false}
                onClick={() => unfoldKeepingFocus(ctx.toggleContainer)}
              >
                <IsolatedText text={summary} />
              </button>
            )}
            <span className="token punctuation">{close}</span>
            {comma}
          </TreeRow>
        </div>
      );
    }
    const visible = filter ? entries.filter((e) => filter.visiblePaths.has(e.path)) : entries;
    // The modal owns the full interactive tree. A peek doesn't mount thousands of clipped nodes.
    const shown = ctx.compact ? visible.slice(0, 12) : visible;
    return (
      <div>
        <TreeRow gutter={gutter} copy={rowCopy}>
          {keyPrefix}
          <span className="token punctuation">{open}</span>
        </TreeRow>
        <div className={depth < MAX_INDENT_DEPTH ? css.TreeChildren : undefined}>
          {shown.map((e, i) => (
            <JsonTreeNode
              key={e.segment}
              ctx={ctx}
              value={e.value}
              path={e.path}
              keyName={e.key}
              depth={depth + 1}
              hasTrailingComma={i < visible.length - 1}
            />
          ))}
          {shown.length < visible.length && <TreeRow>…</TreeRow>}
        </div>
        <TreeRow>
          <span className="token punctuation">{close}</span>
          {comma}
        </TreeRow>
      </div>
    );
  }

  const isLong = typeof value === 'string' && value.length > LONG_STRING_THRESHOLD;
  const tokenClass =
    typeof value === 'number'
      ? 'token number'
      : typeof value === 'boolean'
        ? 'token keyword'
        : value === null
          ? 'token tag'
          : 'token string';
  const quoted = tokenClass === 'token string';
  const renderToken = () => (
    <span className={tokenClass}>
      {quoted && '"'}
      {renderHighlights(filter?.valueHighlights.get(path)) ??
        (quoted ? formatJsonStringInner(String(value)) : String(value))}
      {quoted && '"'}
    </span>
  );
  if (ctx.compact) {
    return (
      <TreeRow>
        {keyPrefix}
        {isLong ? <span className="token string">{makeStringSnippet(value)}</span> : renderToken()}
        {comma}
      </TreeRow>
    );
  }
  const matched = filter?.matchedValuePaths.has(path) ?? false;
  const folded =
    isLong &&
    !matched &&
    (Object.hasOwn(ctx.overrides, path) ? Boolean(ctx.overrides[path]) : ctx.foldStrings);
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
        // eslint-disable-next-line mindroom/no-raw-button -- The quoted preview participates in JSON line breaks and restores focus on replacement.
        <button
          type="button"
          className={css.StringPreviewBtn}
          onClick={() => unfoldKeepingFocus(ctx.toggleString)}
          aria-expanded={false}
        >
          <span className="token string">{makeStringSnippet(value)}</span>
        </button>
      ) : (
        renderToken()
      )}
      {isLong && typeof value === 'string' ? (
        <span className={css.StringPillWrap}>
          {/* eslint-disable-next-line mindroom/no-raw-button -- The string toggle stays with the trailing comma and cannot collapse an expanded search match. */}
          <button
            type="button"
            className={css.StringLenPill}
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
        <span className={classNames('token comment', css.TimestampHint)}>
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
export type UpdateTreeView = (updater: (state: TreeViewState) => TreeViewState) => void;

export function createTreeContext(
  view: TreeViewState,
  structure: TreeStructureMeta,
  updateView: UpdateTreeView,
  rest: Omit<
    InteractiveTreeCtx,
    keyof TreeViewState | 'compact' | 'toggleContainer' | 'toggleString'
  >
): InteractiveTreeCtx {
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

  return {
    ...rest,
    collapsed: view.collapsed ?? structure.defaultCollapsed,
    foldStrings: view.foldStrings,
    overrides: view.overrides,
    toggleContainer,
    toggleString,
  };
}

export function JsonTreeView({ value, context: ctx }: { value: unknown; context: TreeCtx }) {
  const { t } = useTranslation();
  const filter = ctx.compact ? null : ctx.filter;
  if (filter?.matchCount === 0)
    return (
      <div className={css.EmptyFilter}>
        <IsolatedText text={t('sharedUi.eventSourceViewer.noMatches', { query: filter.query })} />
      </div>
    );
  return (
    <div className={css.TreeRoot}>
      <JsonTreeNode ctx={ctx} value={value} path="" depth={0} hasTrailingComma={false} />
    </div>
  );
}
