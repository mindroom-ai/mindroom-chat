import React, { useContext, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import '../../theme/codeTokenStyles.css';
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
  const foldBtnRef = useRef<HTMLButtonElement>(null);
  if (!ctx || (ctx.filter && !ctx.filter.visiblePaths.has(path))) return null;

  const shownKey = keyName !== undefined ? revealDirectionControls(keyName) : undefined;
  const comma = hasTrailingComma ? <span className="token punctuation">,</span> : null;
  const keyPrefix = keyName !== undefined && (
    <>
      <span className="token property">
        &quot;
        {renderHighlights(ctx.filter?.keyHighlights.get(path)) ?? formatJsonStringInner(keyName)}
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
              className={css.FoldPill}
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
        <div className={depth < MAX_INDENT_DEPTH ? css.TreeChildren : undefined}>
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
  const leafText =
    renderHighlights(ctx.filter?.valueHighlights.get(path)) ??
    (quoted ? formatJsonStringInner(String(value)) : String(value));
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
          className={css.StringPreviewBtn}
          onClick={() => unfoldKeepingFocus(ctx.toggleString)}
          aria-expanded={false}
        >
          <span className="token string">{makeStringSnippet(value)}</span>
        </button>
      ) : (
        <span className={tokenClass}>
          {quoted && '"'}
          {leafText}
          {quoted && '"'}
        </span>
      )}
      {isLong && typeof value === 'string' ? (
        <span className={css.StringPillWrap}>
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

export function JsonTreeView({ value, context }: { value: unknown; context: TreeCtx }) {
  const { t } = useTranslation();
  const { filter } = context;
  if (filter?.matchCount === 0)
    return (
      <div className={css.EmptyFilter}>
        <IsolatedText text={t('sharedUi.eventSourceViewer.noMatches', { query: filter.query })} />
      </div>
    );
  return (
    <div className={css.TreeRoot}>
      <JsonTreeContext value={context}>
        <JsonTreeNode value={value} path="" depth={0} hasTrailingComma={false} />
      </JsonTreeContext>
    </div>
  );
}
