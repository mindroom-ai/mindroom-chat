import { BaseRange, Descendant, Editor, Element, Node, Path, Range, Text, Transforms } from 'slate';
import { HistoryEditor } from 'slate-history';
import { BlockType, VOID_BLOCK_TYPES } from './types';
import type {
  CustomElement,
  EmoticonElement,
  LinkElement,
  MentionElement,
  ParagraphElement,
} from './slate';

export const createParagraphElement = (text = ''): ParagraphElement => ({
  type: BlockType.Paragraph,
  children: [{ text }],
});

// Atoms (mentions, emoticons) hold one empty text child, as Slate requires of void elements.
const emptyChildren = () => [{ text: '' }];

/** A Unicode emoji, or a custom emoji by its mxc URI and shortcode. */
export const createEmoticonElement = (key: string, shortcode: string): EmoticonElement => ({
  type: BlockType.Emoticon,
  key,
  shortcode,
  children: emptyChildren(),
});

/** A mention pill; permalinks to an event carry its ID and the `via` servers to reach it. */
export const createMentionElement = (
  targetId: string,
  label: string,
  highlight: boolean,
  eventId?: string,
  via?: string[],
  href?: string
): MentionElement => ({
  type: BlockType.Mention,
  id: targetId,
  name: label,
  highlight,
  ...(eventId === undefined ? {} : { eventId }),
  ...(via === undefined ? {} : { viaServers: via }),
  ...(href ? { href } : {}),
  children: emptyChildren(),
});

export const createLinkElement = (href: string, text: string): LinkElement => ({
  type: BlockType.Link,
  href,
  children: [{ text }],
});

const INLINE_TYPES: ReadonlySet<string> = new Set([BlockType.Link, ...VOID_BLOCK_TYPES]);

const isInlineElement = (element: CustomElement): boolean => INLINE_TYPES.has(element.type);

const isVoidElement = (element: CustomElement): boolean => VOID_BLOCK_TYPES.has(element.type);

/** Sets up inline atoms and the marks that new text can inherit. */
export const withInlineElements = <T extends Editor>(editor: T): T => {
  const { isInline, isVoid, markableVoid, getMarks } = editor;
  // eslint-disable-next-line no-param-reassign
  editor.isInline = (element) => isInlineElement(element) || isInline(element);
  // eslint-disable-next-line no-param-reassign
  editor.isVoid = (element) => isVoidElement(element) || isVoid(element);
  // eslint-disable-next-line no-param-reassign
  editor.markableVoid = (element) =>
    element.type === BlockType.Emoticon || element.type === BlockType.Mention
      ? true
      : markableVoid(element);

  const withoutProvenance = (marks: Editor['marks']) => {
    if (!marks?.fromEncryptedMessage) return marks;
    const { fromEncryptedMessage: _source, ...format } = marks;
    return format;
  };
  // Plain-text fragments inherit derived marks; rich fragments keep their own leaves.
  // eslint-disable-next-line no-param-reassign
  editor.getMarks = () => withoutProvenance(getMarks());

  let pending = withoutProvenance(editor.marks);
  // A non-null object (even {}) prevents Slate React's native DOM insertion and
  // makes Slate insert a fresh text leaf instead of extending the quoted leaf.
  Object.defineProperty(editor, 'marks', {
    get() {
      if (pending || !editor.selection) return pending;
      const start = Range.start(editor.selection);
      if (!Editor.hasPath(editor, start.path)) return null;
      const [leaf] = Editor.leaf(editor, Editor.insertionPoint(editor, start));
      const { text: _text, fromEncryptedMessage, ...format } = leaf;
      return fromEncryptedMessage ? format : null;
    },
    set(next: Editor['marks']) {
      pending = withoutProvenance(next);
    },
  });
  return editor;
};

/**
 * Slate 0.147 loses container structure (such as lists) when a rich clipboard fragment replaces
 * an expanded selection whose blocks differ in depth, because `insertFragment` deletes and
 * inserts inside one `withoutNormalizing` pass. Deleting and normalizing first inside one undo
 * batch preserves the pasted structure and keeps Undo single-step.
 */
export const withRichFragmentPaste = <T extends Editor>(editor: T): T => {
  const { insertFragmentData, insertFragment } = editor;
  let pastingFragment = false;
  // eslint-disable-next-line no-param-reassign
  editor.insertFragment = (fragment, options) => {
    if (
      pastingFragment &&
      fragment.length > 0 &&
      !options?.at &&
      editor.selection &&
      Range.isExpanded(editor.selection)
    ) {
      const run = () => {
        Transforms.delete(editor);
        insertFragment(fragment, options);
      };
      if (HistoryEditor.isHistoryEditor(editor)) HistoryEditor.withNewBatch(editor, run);
      else run();
      return;
    }
    insertFragment(fragment, options);
  };
  // eslint-disable-next-line no-param-reassign
  editor.insertFragmentData = (data) => {
    pastingFragment = true;
    try {
      return insertFragmentData(data);
    } finally {
      pastingFragment = false;
    }
  };
  return editor;
};

const isCodeNode = (node: Node): boolean =>
  Text.isText(node)
    ? node.code === true
    : Element.isElement(node) &&
      (node.type === BlockType.CodeBlock || node.type === BlockType.CodeLine);

export const rangeTouchesCode = (editor: Editor, range: Range): boolean =>
  !Editor.nodes(editor, { at: range, match: isCodeNode }).next().done;

const isEmptyBlock = (node: Descendant): boolean =>
  Element.isElement(node) &&
  !INLINE_TYPES.has(node.type) &&
  node.children.every((child) => Text.isText(child) && child.text === '');

/** True when the composer holds nothing but one empty line. */
export const isEmptyEditor = (editor: Pick<Editor, 'children'>): boolean =>
  editor.children.length <= 1 && editor.children.every(isEmptyBlock);

/** Replaces the whole document with one empty paragraph and puts the caret in it. */
export const resetEditor = (editor: Editor) => {
  Editor.withoutNormalizing(editor, () => {
    for (let index = editor.children.length - 1; index >= 0; index -= 1) {
      Transforms.removeNodes(editor, { at: [index] });
    }
    Transforms.insertNodes(editor, createParagraphElement(), { at: [0] });
    Transforms.select(editor, Editor.start(editor, []));
  });
};

/** Forgets undo and redo steps, so a fresh composer cannot undo back into a sent message. */
export const resetEditorHistory = (editor: Editor) => {
  if (!HistoryEditor.isHistoryEditor(editor)) return;
  // eslint-disable-next-line no-param-reassign
  editor.history = { undos: [], redos: [] };
};

/**
 * Puts back the content of a failed submission. Anything typed since is kept after it,
 * so a retry never discards newer input.
 */
export const restoreEditorContent = (editor: Editor, content: Descendant[]) => {
  if (content.length === 0) return;
  const nodes = structuredClone(content);
  Editor.withoutNormalizing(editor, () => {
    if (isEmptyEditor(editor)) {
      for (let index = editor.children.length - 1; index >= 0; index -= 1) {
        Transforms.removeNodes(editor, { at: [index] });
      }
    }
    Transforms.insertNodes(editor, nodes, { at: [0], select: false });
  });
};

// Inserting a void element leaves the caret inside it; one offset forward is the text after it.
const stepOutOfAtom = (editor: Editor) => {
  const { selection } = editor;
  if (selection && Editor.void(editor, { at: selection })) {
    Transforms.move(editor, { unit: 'offset' });
  }
};

/** Replaces `range` with `element` and places the caret after it. */
export const replaceWithElement = (editor: Editor, range: BaseRange, element: CustomElement) => {
  Transforms.select(editor, range);
  Transforms.insertNodes(editor, element);
  stepOutOfAtom(editor);
};

/** The character right after a collapsed caret; empty at the end of a line. */
const charAfterCaret = (editor: Editor): string => {
  const { selection } = editor;
  if (!selection || !Range.isCollapsed(selection)) return '';
  const after = Editor.after(editor, selection.focus);
  return after ? Editor.string(editor, { anchor: selection.focus, focus: after }) : '';
};

/**
 * Leaves the caret where typing continues after an insertion: past an atom it sits in, and
 * after a space with `withSpace`; a space already there is stepped over rather than doubled.
 */
export const moveCursor = (editor: Editor, withSpace?: boolean) => {
  stepOutOfAtom(editor);
  if (!withSpace) return;
  if (charAfterCaret(editor) === ' ') Transforms.move(editor, { unit: 'offset' });
  else Editor.insertText(editor, ' ');
};

/**
 * Whether the caret sits right after the space that follows a mention pill. A picked mention
 * brings that space with it, so a space typed there, as people do after a name, adds nothing.
 */
export const isAfterMentionSpace = (editor: Editor): boolean => {
  const { selection } = editor;
  if (!selection || !Range.isCollapsed(selection)) return false;
  const { path, offset } = selection.focus;
  const index = path.at(-1);
  if (offset !== 1 || !index || !Node.has(editor, path)) return false;
  const leaf = Node.get(editor, path);
  if (!Text.isText(leaf) || !leaf.text.startsWith(' ')) return false;
  const previous = Node.get(editor, [...Path.parent(path), index - 1]);
  return Element.isElement(previous) && previous.type === BlockType.Mention;
};

/** The run of non-space characters right before a collapsed caret, for autocomplete queries. */
export function getPrevWorldRange(editor: Editor): BaseRange | undefined {
  const { selection } = editor;
  if (!selection || Range.isExpanded(selection)) return undefined;
  const caret = selection.focus;
  const [leaf] = Editor.leaf(editor, caret);
  if (!Text.isText(leaf)) return undefined;
  const wordStart = leaf.text.slice(0, caret.offset).search(/\S+$/);
  if (wordStart < 0) return undefined;
  return { anchor: { path: caret.path, offset: wordStart }, focus: caret };
}

type EditorMentions = {
  users: Set<string>;
  room: boolean;
};

/** Users and `@room` mentioned in the document, for the `m.mentions` property. */
export const getMentions = (editor: Editor, ownUserId?: string): EditorMentions => {
  const mentions: EditorMentions = { users: new Set(), room: false };
  const entries = Editor.nodes<MentionElement>(editor, {
    at: [],
    match: (node) => Element.isElement(node) && node.type === BlockType.Mention,
  });
  Array.from(entries).forEach(([mention]) => {
    if (mention.id === '@room') mentions.room = true;
    else if (mention.id.startsWith('@') && mention.id !== ownUserId) mentions.users.add(mention.id);
  });
  return mentions;
};
