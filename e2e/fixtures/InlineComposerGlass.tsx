import { useState } from 'react';
import { Icons } from 'folds';
import { Editor } from 'slate';
import { useSlate } from 'slate-react';
import { ComposerActionsMenu } from '../../src/app/composer/ComposerActionsMenu';
import { ComposerInlineFormatting } from '../../src/app/composer/ComposerFormattingToolbar';
import { ComposerIconButton } from '../../src/app/composer/ComposerIconButton';
import { ComposerSendButton } from '../../src/app/composer/ComposerSendButton';
import { ConversationTools } from '../../src/app/composer/RoomInput.css';
import { CustomEditor, useEditor } from '../../src/app/editor/Editor';
import { ModelPicker } from '../../src/app/models/ModelPicker';
import { TriggerDivider } from '../../src/app/models/ModelPicker.css';
import { REASONING_LEVELS, type ReasoningLevel } from '../../src/app/models/modelProtocol';
import { ComposerInsets, composerGutter } from '../../src/app/ui/styles/RoomOverlay.css';

const runtime = {
  id: 'fixture-runtime',
  userId: '@runtime:fixture',
  deviceId: 'FIXTURE',
  curveKey: 'fixture',
};

function DraftSelection() {
  const editor = useSlate();
  return (
    <output
      hidden
      data-slate-selection={editor.selection ? Editor.string(editor, editor.selection) : ''}
    />
  );
}

/** The conversation editor at its split-pane minimum, with a selectable model and every tool. */
export function InlineComposerGlass() {
  const editor = useEditor();
  const [expanded, setExpanded] = useState(false);
  const [level, setLevel] = useState<ReasoningLevel>();
  const [action, setAction] = useState('');
  return (
    <main style={{ marginBlockStart: 'auto', marginInline: 'auto', width: 360 }}>
      <div
        className={`${ComposerInsets} ${ConversationTools}`}
        style={{ paddingInline: composerGutter }}
      >
        <CustomEditor
          editor={editor}
          inlineBottom
          layout="stacked"
          top={<DraftSelection />}
          before={
            <>
              <ModelPicker
                newThread
                state={{
                  eligible: true,
                  runtime,
                  runtimes: [runtime],
                  models: [
                    {
                      key: 'sketch',
                      id: 'sketch',
                      display_name: 'Sketch',
                      provider: 'Sample',
                      reasoning_levels: [...REASONING_LEVELS],
                      reasoning_default: 'medium',
                    },
                  ],
                  inherited: [],
                  override: level ? 'sketch' : null,
                  reasoning: level ?? null,
                  loading: false,
                  pending: false,
                  canMutate: true,
                  refresh: () => {},
                  chooseRuntime: () => {},
                  selectModel: (_model, effort) => setLevel(effort ?? 'medium'),
                  resetToRoomDefault: () => setLevel(undefined),
                }}
              />
              <span className={TriggerDivider} aria-hidden="true" />
              <ComposerActionsMenu onAttach={() => {}} onAttachAppLogs={() => {}} />
              <ComposerIconButton label="Emoji" icon={Icons.Smile} onPress={() => {}} />
              <ComposerIconButton label="AI edit" icon={Icons.Bulb} onPress={() => {}} />
            </>
          }
          bottom={
            <ComposerInlineFormatting expanded={expanded} onToggle={() => setExpanded(!expanded)} />
          }
          after={
            <>
              <ComposerIconButton
                label="Dictate"
                icon={Icons.Mic}
                onPress={() => setAction('Dictate')}
              />
              <ComposerSendButton
                label="Send message"
                upArrow
                agentReplying={false}
                hasContent={() => true}
                empty={false}
                defaultMode="auto"
                onSend={() => setAction('Send')}
              />
            </>
          }
        />
      </div>
      <output>{action}</output>
    </main>
  );
}
