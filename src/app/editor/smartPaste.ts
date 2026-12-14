import {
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
import type { DesktopPasteSource } from '../lib/desktopBridge';
import { composerCodeBlockRanges } from '../rich-text/markdown/composerMarkdown';
import { sealUndoBatch } from './history';
import { codeBlockInput, inlineCode } from './input';
import { BlockType } from './types';
import { createParagraphElement, rangeTouchesCode } from './utils';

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
  inline: boolean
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
      const at = (point: Point) =>
        offset + Editor.string(editor, { anchor: Editor.start(editor, path), focus: point }).length;
      if (Path.isAncestor(path, start.path)) from = at(start);
      if (Path.isAncestor(path, end.path)) to = at(end);
      const text = Node.string(node);
      offset += text.length + 1;
      return text;
    });
    const source = lines.join('\n');
    // Let ordinary paste fill an explicit Markdown link opener before the user closes it.
    const link = /\[[^[\]\n]*\]\([ \t]*$/.exec(source.slice(0, from));
    // An odd backslash run before the replacement would escape the opening backtick.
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
  // A code wrapper can introduce a separator or alter arguments after a leading command-like
  // token. Leave these pastes alone unless the entire draft (including the prefix) is replaced.
  if (
    startsWithPlainCommandPrefix(editor) &&
    !(
      Editor.isStart(editor, Range.start(selection), []) &&
      Editor.isEnd(editor, Range.end(selection), [])
    )
  )
    return undefined;
  const text = rawText.replace(/\r\n?/g, '\n');
  const multiline = text.includes('\n');
  if (markdown && markdownSelectionBypassesPaste(editor, selection, !multiline)) return undefined;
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
