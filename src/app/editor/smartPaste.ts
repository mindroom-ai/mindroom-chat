import { isMindroomUiHref } from '../destinations/destinationUrl';
import {
  createEditor,
  Editor,
  Element,
  Node,
  Path,
  Point,
  Range,
  Text,
  Transforms,
  type Descendant,
  type NodeEntry,
} from 'slate';
import { HistoryEditor } from 'slate-history';
import { findLinks } from '../rich-text/linkifyMindroomUrls';
import type { DesktopPasteSource } from '../lib/desktopBridge';
import { parseHttpUrl } from '../lib/httpUrl';
import { claimedSite, stripBidiControls } from '../rich-text/linkDestination';
import { composerCodeBlockRanges } from '../rich-text/markdown/composerMarkdown';
import { LinkRule } from '../rich-text/markdown/inline/rules';
import { HTML_ENTITY_START } from '../rich-text/markdown/utils';
import { sealUndoBatch } from './history';
import { codeBlockInput, inlineCode } from './input';
import { addsOnlyMarkdownLink } from './linkPasteHtml';
import { findMessageCommand, sendsAsTyped, takeMessageCommand } from './messageCommand';
import { messageBody, toMatrixCustomHTML, trimCustomHtml } from './output';
import { BlockType } from './types';
import { createParagraphElement, rangeTouchesCode, withInlineElements } from './utils';

// Only languages loaded by ReactPrism. VS Code mode IDs need not be Prism grammar names.
const vscodeModes = new Set([
  'bash',
  'c',
  'cpp',
  'csharp',
  'css',
  'diff',
  'docker',
  'elixir',
  'go',
  'graphql',
  'haskell',
  'html',
  'ini',
  'java',
  'javascript',
  'json',
  'jsx',
  'kotlin',
  'lua',
  'makefile',
  'markdown',
  'nix',
  'php',
  'powershell',
  'python',
  'r',
  'ruby',
  'rust',
  'scss',
  'sql',
  'swift',
  'toml',
  'tsx',
  'typescript',
  'xml',
  'yaml',
]);
const vscodeAliases = new Map([
  ['dockerfile', 'docker'],
  ['javascriptreact', 'jsx'],
  ['jsonc', 'json'],
  ['shellscript', 'bash'],
  ['typescriptreact', 'tsx'],
]);

const readVSCodeLanguage = (clipboard: Pick<DataTransfer, 'getData'>): string | undefined => {
  const data = clipboard.getData('vscode-editor-data');
  if (!data || data.length > 4096) return undefined;
  try {
    const metadata = JSON.parse(data) as { mode?: unknown } | null;
    const mode = metadata?.mode;
    if (typeof mode !== 'string') return undefined;
    const language = vscodeAliases.get(mode) ?? mode;
    return vscodeModes.has(language) ? language : undefined;
  } catch {
    return undefined;
  }
};

const hasEscapingBackslash = (source: string, at: number): boolean => {
  let start = at;
  while (start > 0 && source[start - 1] === '\\') start -= 1;
  return (at - start) % 2 === 1;
};

// A blank indented line has no code token yet. Probe it without shifting line numbers.
const probeIndentedLine = (source: string, at: number): string => {
  if (source[at - 1] !== ' ' && source[at - 1] !== '\t') return source;
  const start = source.lastIndexOf('\n', at - 1) + 1;
  const end = source.indexOf('\n', at);
  return /[^ \t]/.test(source.slice(start, end === -1 ? undefined : end))
    ? source
    : `${source.slice(0, at)}x${source.slice(at)}`;
};

const touchesMarkdownCode = (source: string, from: number, to: number, block: boolean): boolean => {
  // Terminate the last composer line so an empty paragraph counts inside an open fence.
  const codeBlocks = block ? composerCodeBlockRanges(`${probeIndentedLine(source, from)}\n`) : [];
  const touches = (start: number, end: number) => from <= end && to >= start;
  let offset = 0;
  let ticks = 0;
  let blockIndex = 0;
  for (const [index, line] of source.split('\n').entries()) {
    const end = offset + line.length;
    const codeBlock = codeBlocks[blockIndex];
    if (codeBlock && index >= codeBlock[0]) {
      if (touches(offset, end)) return true;
      if (index + 1 === codeBlock[1]) blockIndex += 1;
      ticks = 0;
    } else if (line.trim() === '') {
      ticks = 0;
    } else {
      let previous = 0;
      for (const run of line.matchAll(/`+/g)) {
        const start = run.index;
        const next = start + run[0].length;
        if (touches(offset + (ticks ? previous : start), offset + next)) return true;
        if (ticks === run[0].length) ticks = 0;
        else if (ticks === 0) ticks = run[0].length - Number(hasEscapingBackslash(line, start));
        previous = next;
      }
      if (ticks && touches(offset + previous, end)) return true;
    }
    if (end >= to) break;
    offset = end + 1;
  }
  return false;
};

const markdownSelectionBypassesPaste = (
  editor: Editor,
  selection: Range,
  inline: boolean,
  commandLength = 0
): boolean => {
  const [start, end] = Range.edges(selection);
  const runs: NodeEntry<Element>[][] = [];
  for (const [node, path] of Editor.nodes(editor, {
    at: [],
    match: (n): n is Element =>
      Element.isElement(n) &&
      Editor.isBlock(editor, n) &&
      Editor.hasInlines(editor, n) &&
      n.type !== BlockType.CodeLine,
  })) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    // Only consecutive top-level paragraphs are rendered together as Markdown blocks.
    if (
      run &&
      previous &&
      node.type === BlockType.Paragraph &&
      previous[0].type === BlockType.Paragraph &&
      path.length === 1 &&
      previous[1].length === 1 &&
      path[0] === previous[1][0]! + 1
    ) {
      run.push([node, path]);
    } else runs.push([[node, path]]);
  }
  return runs.some((run) => {
    if (Path.compare(start.path, run.at(-1)![1]) > 0 || Path.compare(end.path, run[0]![1]) < 0)
      return false;
    let offset = 0;
    let from = 0;
    let to = Infinity;
    const lines = run.map(([node, path]) => {
      const skip = path.length === 1 && path[0] === 0 ? commandLength : 0;
      const at = (point: Point) =>
        offset -
        skip +
        Editor.string(editor, { anchor: Editor.start(editor, path), focus: point }).length;
      if (Path.isAncestor(path, start.path)) from = at(start);
      if (Path.isAncestor(path, end.path)) to = at(end);
      const text = Node.string(node).slice(skip);
      offset += text.length + 1;
      return text;
    });
    const source = lines.join('\n');
    // Let ordinary paste fill or edit an explicit Markdown link destination.
    const link = /\[[^[\]\n]*\]\([ \t]*[^\s()]*$/.exec(source.slice(0, from));
    // An odd backslash run before the replacement would escape the opening delimiter.
    return (
      (link !== null && !hasEscapingBackslash(source, link.index)) ||
      (inline && hasEscapingBackslash(source, from)) ||
      touchesMarkdownCode(source, from, to, run[0]![0].type === BlockType.Paragraph)
    );
  });
};

/** Turn a point into a top-level insertion index, splitting its block if needed. */
const splitAtBlockBoundary = (editor: Editor, at: Point): number => {
  const index = at.path[0]!;
  const path = [index];
  if (Editor.isStart(editor, at, path)) return index;
  if (!Editor.isEnd(editor, at, path)) {
    Transforms.splitNodes(editor, {
      at,
      match: (node, p) => Element.isElement(node) && p.length === 1,
      mode: 'highest',
    });
  }
  return index + 1;
};

const insertCodeBlocks = (editor: Editor, selection: Range, blocks: Descendant[]): void => {
  const [start, end] = Range.edges(selection);
  // Split right to left so the start point stays valid. Removing whole blocks between the
  // splits avoids Slate merging the unselected suffix into a different kind of block.
  const endIndex = Range.isExpanded(selection) ? splitAtBlockBoundary(editor, end) : undefined;
  const blockCount = editor.children.length;
  const insertion = splitAtBlockBoundary(editor, start);
  const suffixIndex =
    endIndex === undefined ? insertion : endIndex + (editor.children.length - blockCount);
  const next = editor.children[suffixIndex];
  const trailing = [insertion + blocks.length];
  // Keep the empty paragraph so the caret survives redo, which skips selection changes.
  const nodes =
    next && Element.isElement(next) && next.type === BlockType.Paragraph
      ? blocks
      : [...blocks, createParagraphElement()];
  Transforms.insertNodes(editor, nodes, { at: [insertion] });
  for (let remaining = suffixIndex - insertion; remaining > 0; remaining -= 1) {
    Transforms.removeNodes(editor, { at: [insertion + nodes.length] });
  }
  Transforms.select(editor, Editor.start(editor, trailing));
};

const startsWithPlainCommandPrefix = (editor: Editor): boolean => {
  // Acting commands can read text inside rich containers. Keep the flattened check,
  // but a leading slash or bang inside code is not an active prefix.
  for (const [leaf, path] of Node.texts(editor)) {
    const first = leaf.text.trimStart()[0];
    if (first === undefined) continue;
    return /^[!/]/.test(first) && !rangeTouchesCode(editor, Editor.range(editor, path));
  }
  return false;
};

const markdownLinkDestination = (href: string): string => {
  // A raw pipe would split a GFM table cell before the inline link can be parsed.
  const escaped = href.replaceAll('|', '%7C').replace(new RegExp(HTML_ENTITY_START, 'gi'), '\\&');
  // Keep ordinary URLs readable, including balanced parentheses. Escape delimiters only when
  // the composer would not recognize the whole destination as written.
  return LinkRule.match(`[label](${escaped})`)?.[2] === escaped
    ? escaped
    : escaped.replace(/[()[\]]/g, '\\$&');
};

/** Find the link label's edges even when the selected spaces have different Slate marks. */
const trimLinkLabelRange = (editor: Editor, at: Range): Range | undefined => {
  const [start, end] = Range.edges(at);
  const edge = (reverse: boolean): Point | undefined => {
    for (const [node, path] of Editor.nodes<Text>(editor, { at, match: Text.isText, reverse })) {
      const from = Path.equals(path, start.path) ? start.offset : 0;
      const to = Path.equals(path, end.path) ? end.offset : node.text.length;
      const part = node.text.slice(from, to);
      const trimmed = reverse ? part.trimEnd() : part.trimStart();
      if (trimmed) return { path, offset: reverse ? from + trimmed.length : to - trimmed.length };
    }
    return undefined;
  };
  const anchor = edge(false);
  const focus = edge(true);
  return anchor && focus ? { anchor, focus } : undefined;
};

/** Pasting a single web address over words gives those words a link without changing their marks. */
export const insertLinkPaste = (
  editor: Editor,
  rawText: string,
  {
    markdown,
    exceedsBudget,
    linkSchemes,
    parseCommands = true,
  }: {
    markdown: boolean;
    exceedsBudget: (body: string, html: string) => boolean;
    linkSchemes?: readonly string[];
    parseCommands?: boolean;
  }
): 'inserted' | 'attachment' | undefined => {
  const { selection } = editor;
  if (!selection || Range.isCollapsed(selection)) return undefined;
  const href = rawText.trim();
  // URL accepts missing or extra slashes and strips some controls. Those aren't clipboard URLs.
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f\\<>"]/.test(href) || stripBidiControls(href) !== href) return undefined;
  if (!isMindroomUiHref(href)) {
    if (!/^https?:\/\/[^/]/i.test(href)) return undefined;
    const url = parseHttpUrl(href);
    if (!url || url.username || url.password) return undefined;
  }

  const [selectionStart, selectionEnd] = Range.edges(selection);
  const line = Path.parent(selectionStart.path);
  const block = Node.get(editor, line);
  if (
    !Path.equals(line, Path.parent(selectionEnd.path)) ||
    !Element.isElement(block) ||
    editor.isInline(block) ||
    !Editor.nodes(editor, {
      at: selection,
      match: (node) => Element.isElement(node) && editor.isInline(node),
    }).next().done ||
    rangeTouchesCode(editor, selection)
  )
    return undefined;

  const command = parseCommands ? findMessageCommand(editor.children) : undefined;
  if (
    command
      ? sendsAsTyped(command.command) ||
        (Path.equals(selectionStart.path, [0, 0]) && selectionStart.offset < command.length)
      : parseCommands && startsWithPlainCommandPrefix(editor)
  )
    return undefined;

  const source = Node.string(block);
  const from = Editor.string(editor, {
    anchor: Editor.start(editor, line),
    focus: selectionStart,
  }).length;
  const text = Editor.string(editor, selection);
  const trimmed = text.trim();
  const to = from + text.length;
  if (
    !trimmed ||
    text.includes('\n') ||
    findLinks(source).some(
      ({ start: a, end: b, type, value }) =>
        a < to &&
        b > from &&
        (type === 'email' || (type === 'url' && claimedSite(value) !== undefined))
    )
  )
    return undefined;
  // Keep incidental whitespace in the draft, outside the Markdown link. The renderer can
  // trim it at paragraph edges only if it is not part of the label.
  const labelRange =
    markdown && trimmed !== text ? trimLinkLabelRange(editor, selection) : selection;
  if (
    !labelRange ||
    (markdown && markdownSelectionBypassesPaste(editor, labelRange, true, command?.length))
  )
    return undefined;
  const [start, end] = Range.edges(labelRange);
  const runs = (anchor: Point, focus: Point) =>
    Array.from(
      Editor.nodes<Text>(editor, { at: { anchor, focus }, match: Text.isText }),
      ([node, path]) => ({
        ...node,
        text: node.text.slice(
          Path.equals(path, anchor.path) ? anchor.offset : 0,
          Path.equals(path, focus.path) ? focus.offset : undefined
        ),
      })
    );
  const label = runs(start, end);
  const destination = markdown ? markdownLinkDestination(href) : '';
  const nodes: Descendant[] = markdown
    ? [
        { text: '[' },
        ...label.map((run) => ({
          ...run,
          text: run.text.replace(/\\[\s\S]|[[\]\\]/g, (c) => (c.length > 1 ? c : `\\${c}`)),
        })),
        { text: `](${destination})` },
      ]
    : [{ type: BlockType.Link, href, children: label }];
  const before = [...runs(Editor.start(editor, selectionStart.path), start), ...nodes];
  const after = runs(end, Editor.end(editor, selectionEnd.path));
  const insert = (draft: Editor) =>
    Editor.withoutNormalizing(draft, () => {
      // Replace the selected leaves, including their unselected pieces. Slate moves both
      // endpoints into the preceding empty leaf as the originals disappear, even on redo.
      Transforms.insertNodes(draft, after, { at: Path.next(selectionEnd.path) });
      Transforms.insertNodes(draft, [...before, { text: '' }], { at: selectionStart.path });
      Transforms.removeNodes(draft, { match: Text.isText, hanging: true });
    });
  // Preview off-editor to check the real send output and size without touching the draft.
  const preview = withInlineElements(createEditor());
  preview.children = editor.children;
  preview.selection = selection;
  insert(preview);
  const forSend = (draft: Editor) =>
    parseCommands ? takeMessageCommand(draft.children).document : draft.children;
  const render = (document: Descendant[]) =>
    toMatrixCustomHTML(document, { markdown, linkSchemes });
  const document = forSend(preview);
  const html = render(document);
  if (markdown && !addsOnlyMarkdownLink(render(forSend(editor)), html, destination, linkSchemes))
    return undefined;
  if (exceedsBudget(messageBody(document, markdown), trimCustomHtml(html))) return 'attachment';
  HistoryEditor.withNewBatch(editor, () => insert(editor));
  sealUndoBatch(editor);
  return 'inserted';
};

export const insertSmartPaste = (
  editor: Editor,
  rawText: string,
  source: Exclude<DesktopPasteSource, 'none'>,
  clipboard: Pick<DataTransfer, 'getData'>,
  markdown: boolean,
  exceedsBudget?: (payload: Descendant[]) => boolean
): 'inserted' | 'attachment' | undefined => {
  const { selection } = editor;
  if (
    !selection ||
    (Range.isCollapsed(selection) && Editor.marks(editor)?.code === true) ||
    rangeTouchesCode(editor, selection)
  )
    return undefined;
  const text = rawText.replace(/\r\n?/g, '\n');
  const multiline = text.includes('\n');
  const replacesDraft =
    Range.isExpanded(selection) &&
    Editor.isStart(editor, Range.start(selection), []) &&
    Editor.isEnd(editor, Range.end(selection), []);
  // Existing command prefixes and Markdown syntax matter only if part of the draft survives.
  if (
    !replacesDraft &&
    (startsWithPlainCommandPrefix(editor) ||
      (markdown && markdownSelectionBypassesPaste(editor, selection, !multiline)))
  )
    return undefined;
  const language = multiline && source === 'vscode' ? readVSCodeLanguage(clipboard) : undefined;
  const inline = multiline
    ? undefined
    : markdown
      ? { text: inlineCode(text) }
      : { text, code: true };
  const payload: Descendant[] = inline
    ? [{ type: BlockType.Paragraph, children: [inline] }]
    : codeBlockInput(text, markdown, language);
  if (exceedsBudget?.(payload)) return 'attachment';
  HistoryEditor.withNewBatch(editor, () => {
    if (inline) {
      if (Range.isExpanded(selection)) Transforms.delete(editor);
      const at = editor.selection?.anchor;
      // An insert_text operation moves the caret on redo; a separate selection does not replay.
      if (
        markdown &&
        at &&
        !editor.marks &&
        Text.equals(Node.leaf(editor, at.path), inline, { loose: true })
      ) {
        Transforms.insertText(editor, inline.text);
      } else Transforms.insertNodes(editor, inline, { select: true });
      if (!markdown) Editor.removeMark(editor, 'code');
    } else Editor.withoutNormalizing(editor, () => insertCodeBlocks(editor, selection, payload));
  });
  sealUndoBatch(editor);
  return 'inserted';
};
