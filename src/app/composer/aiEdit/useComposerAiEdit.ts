import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { Editor, Range, type RangeRef } from 'slate';
import { ReactEditor } from 'slate-react';
import { toPlainText } from '../../editor/output';
import { matchesHotkey } from '../../shortcuts/shortcuts';
import { liveCaptureAtom } from '../capture/liveCapture';
import type { DictationTranscriber } from '../dictation/dictationSession';
import { rewrite, type Rewrite } from './api';
import {
  aiSelection,
  applyAiText,
  extractAiText,
  snapshotAiDraft,
  undoAiText,
} from './slateAiEdit';
import { useComposerAiServer } from './useComposerAiServer';
import { voiceInstruction } from './voiceInstruction';

export const presets = {
  shorter: 'Make this shorter and more concise while keeping the key meaning.',
  clearer: 'Make this clearer, smoother, and easier to read.',
  bullets: 'Convert this into a concise bulleted list.',
};

type Action = 'fix' | 'custom' | 'voice' | keyof typeof presets;
type Problem =
  'targetLimit' | 'instructionLimit' | 'noTarget' | 'noSpeech' | 'micError' | 'rewriteError';
type Panel =
  | { kind: 'prompt'; selection: boolean }
  | { kind: 'listening'; apply: () => void }
  | { kind: 'transcribing' | 'rewriting' }
  | { kind: 'error'; problem: Problem; retry?: () => void }
  | {
      kind: 'review';
      action: Action;
      selection: boolean;
      before: string;
      after: string;
      retry: () => void;
      undo: () => void;
    };

type Session = {
  selection: RangeRef | null;
  controller?: AbortController;
  expected?: Editor['children'];
  original?: ReturnType<typeof snapshotAiDraft>;
  applied?: ReturnType<typeof applyAiText>;
};

export const useComposerAiEdit = ({
  editor,
  roomId,
  ownerKey,
  hidden,
  autocomplete,
  onOpen,
  transcriber,
}: {
  editor: Editor;
  roomId: string;
  ownerKey: string;
  hidden: boolean;
  autocomplete: boolean;
  onOpen?: () => void;
  transcriber?: () => DictationTranscriber;
}) => {
  const server = useComposerAiServer(roomId);
  const store = useStore();
  const liveCapture = useAtomValue(liveCaptureAtom);
  const blocked = hidden || liveCapture !== undefined;
  const [panel, show] = useState<Panel>();
  const [selection, setSelection] = useState<Range | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const active = useRef<Session>(undefined);

  const dispose = useCallback(() => {
    active.current?.controller?.abort();
    active.current?.selection?.unref();
    active.current = undefined;
  }, []);
  const clear = useCallback(() => {
    dispose();
    show(undefined);
  }, [dispose]);
  const close = () => {
    clear();
    ReactEditor.focus(editor);
  };
  const onChange = useCallback(() => {
    if (!server) return;
    setHasDraft(Boolean(toPlainText(editor.children).trim()));
    const next = aiSelection(editor);
    setSelection((prev) => (prev && next && Range.equals(prev, next) ? prev : next));
    // Slate flushes onChange asynchronously. The produced tree, not a synchronous boolean,
    // identifies our own change, even if a manual edit lands before Slate flushes.
    const expected = active.current?.expected;
    if (expected && editor.children !== expected) clear();
  }, [clear, editor, server]);
  useLayoutEffect(() => {
    clear();
    onChange();
    return dispose;
  }, [clear, dispose, onChange, ownerKey, blocked]);

  const usable = Boolean(server) && !blocked;
  const begin = (selectionOnly: boolean) => {
    if (!usable || (selectionOnly && autocomplete)) return undefined;
    const range = aiSelection(editor);
    if (selectionOnly ? !range : !toPlainText(editor.children).trim()) return undefined;
    dispose();
    const session = {
      selection: range ? Editor.rangeRef(editor, range, { affinity: 'inward' }) : null,
    };
    active.current = session;
    return session;
  };
  const open = (selectionOnly = false) => {
    const session = begin(selectionOnly);
    if (!session) return false;
    onOpen?.();
    show({ kind: 'prompt', selection: !!session.selection });
    return true;
  };
  const fail = (problem: Problem, retry?: () => void) => show({ kind: 'error', problem, retry });

  const run = async (session: Session, request: Rewrite, action: Action) => {
    if (
      !server ||
      active.current !== session ||
      (session.expected && editor.children !== session.expected)
    )
      return;
    session.controller?.abort();
    const controller = new AbortController();
    session.controller = controller;
    session.expected = editor.children;
    const retry = () => {
      void run(session, request, action);
    };
    show({ kind: 'rewriting' });
    try {
      const result = await rewrite(server.key.sessions, request, controller.signal);
      if (controller.signal.aborted || editor.children !== session.expected) return;
      const range = session.applied ? session.applied.range : session.selection?.current;
      if (session.selection && !range) {
        fail('noTarget');
        return;
      }
      const snapshot = (session.original ??= snapshotAiDraft(editor));
      const text = result.text.replace(/\r\n?/g, '\n');
      const applied = applyAiText(editor, range ?? null, text, !!session.applied);
      session.applied = applied;
      session.expected = editor.children;
      show({
        kind: 'review',
        action,
        selection: !!session.selection,
        before: request.target_text,
        after: text,
        retry,
        undo: () => {
          if (editor.children === session.expected) undoAiText(editor, snapshot, applied.batch);
          close();
        },
      });
    } catch {
      if (!controller.signal.aborted) fail('rewriteError', retry);
    }
  };
  const submit = (session: Session, action: Action, instruction?: string) => {
    if (!server) return;
    const range = session.selection?.current;
    if (session.selection && !range) {
      fail('noTarget');
      return;
    }
    const text = extractAiText(editor, range ?? null);
    if (!text.target_text.trim()) {
      fail('noTarget');
      return;
    }
    if ([...text.target_text].length > server.status.max_text_chars) {
      fail('targetLimit');
      return;
    }
    if (instruction && [...instruction].length > server.status.max_instruction_chars) {
      fail('instructionLimit');
      return;
    }
    void run(
      session,
      {
        ...text,
        room_id: roomId,
        ...(instruction ? { mode: 'prompt', instruction } : { mode: 'fix' }),
      },
      action
    );
  };
  const speak = (session: Session) => {
    if (
      !transcriber ||
      active.current !== session ||
      (session.expected && editor.children !== session.expected)
    )
      return;
    const controller = new AbortController();
    session.controller = controller;
    session.expected = editor.children;
    const retry = () => speak(session);
    const voice = voiceInstruction(store, transcriber(), roomId, controller.signal, () =>
      show({ kind: 'transcribing' })
    );
    if (!voice) {
      fail('micError', retry);
      return;
    }
    show({
      kind: 'listening',
      apply: () => {
        voice.apply();
        show({ kind: 'transcribing' });
      },
    });
    void voice.instruction.then(
      (instruction) => {
        if (controller.signal.aborted || editor.children !== session.expected) return;
        if (instruction) submit(session, 'voice', instruction);
        else fail('noSpeech', retry);
      },
      () => {
        if (!controller.signal.aborted) fail('micError', retry);
      }
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      !event.repeat &&
      matchesHotkey('mod+k', event) &&
      event.currentTarget.contains(document.activeElement) &&
      open()
    ) {
      event.preventDefault();
      event.stopPropagation(); // The command palette also listens for this chord on window.
    } else if (panel?.kind === 'listening' && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      panel.apply();
    } else if (panel && event.key === 'Escape' && !autocomplete) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  return {
    panel: usable ? panel : undefined,
    selection: usable && !autocomplete && !panel ? selection : null,
    showButton: usable && hasDraft,
    showVoice: !!transcriber,
    open,
    close,
    clear,
    onChange,
    onKeyDown,
    submit: (action: Action, instruction?: string) => {
      const session = active.current ?? begin(true);
      if (session) submit(session, action, instruction);
    },
    speak: () => {
      const session = active.current ?? begin(true);
      if (session) speak(session);
    },
  };
};
