import { IconAlertCircle } from '@tabler/icons-react';
import { config, Spinner } from 'folds';
import { PopOut } from '../ui/directional';
import { Room } from 'matrix-js-sdk';
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { IconButton } from '../ui/glass/GlassPrimitives';
import { IconTooltip } from '../ui/IconTooltip';
import { EffortGlyph, effortBars } from './EffortGlyph';
import { isDiscoveryError } from './modelController';
import type { ModelInheritedEntry, ReasoningLevel } from './modelProtocol';
import { ModelIcon } from './ModelIcon';
import { useHasPersonalCodexUsage } from '../usage/personalCodexUsageAvailable';
import { useRuntimeProviderUsage } from '../usage/useProviderUsage';
import { useModelPicker, type ModelPickerState } from './useModelPicker';
import { currentChoice, TrappedModelPickerPanel, type DefaultWords } from './ModelPickerPanel';
import * as css from './ModelPicker.css';

/** The gap between the menu and its button. */
const POP_OUT_OFFSET = 8;

/** Where the thread's default comes from: each agent's own model, the room's, or a mix or unknown. */
export type DefaultSource = 'agent' | 'room' | 'unknown';

/**
 * What the default row says: its source, each agent's model by name ("DevAgent · Opus", or
 * "DevAgent: Opus · Analyst: Sol"), empty before an agent names them, and whether `!room_model` set it.
 */
export const describeDefault = (
  inherited: ModelPickerState['inherited'],
  models: ModelPickerState['models'],
  nameOf: (entry: ModelInheritedEntry) => string
): { source: DefaultSource; agents: string; roomOverride: boolean } => {
  const labels = new Map(models.map((model) => [model.key, model.display_name]));
  const named = inherited.map((entry) => [nameOf(entry), labels.get(entry.model) ?? entry.model]);
  const kinds = new Set(
    inherited.map(({ source }) => (source === 'room_config' ? 'room' : source))
  );
  const [kind] = kinds;
  return {
    source: kinds.size === 1 && (kind === 'agent' || kind === 'room') ? kind : 'unknown',
    agents:
      named.length === 1 ? named[0]!.join(' · ') : named.map((pair) => pair.join(': ')).join(' · '),
    roomOverride: inherited.length > 0 && inherited.every(({ source }) => source === 'room'),
  };
};
const DEFAULT_LABELS = {
  agent: 'agentDefault',
  room: 'roomModel',
  unknown: 'defaultChoice',
} as const;

/**
 * The composer's model button: the logo of the model's provider, and a compact menu of the
 * catalog above it, on phones too.
 */
export function ModelPicker({
  state,
  newThread = false,
  room: membersRoom,
  conversationHidden,
}: {
  state: ModelPickerState;
  newThread?: boolean;
  /** The room whose members name the agents; without it, agents go by their entity names. */
  room?: Room;
  /** The conversation it is in is hidden (a cover over it, a side panel in its place): it closes. */
  conversationHidden?: boolean;
}) {
  const { t } = useTranslation();
  const usage = useRuntimeProviderUsage(membersRoom?.roomId, state.runtime);
  const hasPersonalUsage = useHasPersonalCodexUsage();
  const [openedFor, setOpenedFor] = useState<string | null>();
  const open = openedFor !== undefined;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const triggerId = useId();
  const triggerLabelId = useId();
  const [staged, setStaged] = useState<{ runtimeId: string; key: string }>();
  // Consume before sending: an outside press, a close and unmount can share the same turn.
  const uncommitted = useRef<typeof staged>(undefined);
  const runtimeId = state.runtime?.id;
  const offered = (key: string) =>
    state.models.find((model) => model.key === key && model.reasoning_levels);
  const stagedModel = staged && staged.runtimeId === runtimeId ? offered(staged.key) : undefined;
  const selectedModel = state.models.find((model) => model.key === state.override);
  const { model: shownModel, level: active } = currentChoice(state);
  const described = describeDefault(
    state.inherited,
    state.models,
    // The runtime names each entity's account; without it, or before its member loads, the entity.
    ({ entity, user_id: userId }) => (userId && membersRoom?.getMember(userId)?.name) || entity
  );
  const defaults: DefaultWords = {
    label: t(
      state.selectionUnknown
        ? 'mindroomUi.models.modelPicker.useRoomModel'
        : `mindroomUi.models.modelPicker.${DEFAULT_LABELS[described.source]}`
    ),
    agents: state.selectionUnknown ? '' : described.agents,
    description: newThread
      ? t('mindroomUi.models.modelPicker.nextThreadOnly')
      : described.roomOverride
        ? t('mindroomUi.models.modelPicker.roomOverrideThreadOnly')
        : t('mindroomUi.models.modelPicker.threadOnly'),
  };
  // Without an override the button names what each agent runs, as the default row in the menu does.
  const modelLabel =
    selectedModel?.display_name ??
    state.override ??
    (defaults.agents
      ? t('mindroomUi.models.modelPicker.roomDefaultWith', {
          label: defaults.label,
          models: defaults.agents,
        })
      : defaults.label);
  // A model with levels names the level it runs at too, and shows it as bars after its logo.
  const levels = shownModel?.reasoning_levels;
  const bars = levels && active ? effortBars(levels, active) : undefined;
  const modelAndLevel = active
    ? t('mindroomUi.models.modelPicker.withLevel', {
        model: modelLabel,
        level: t(`mindroomUi.models.modelPicker.levels.${active}`),
      })
    : modelLabel;
  // A failed discovery shows in the menu only; the thread still runs the model it did.
  const failure = isDiscoveryError(state.error) ? undefined : state.error;
  const status =
    failure ?? (state.pending ? t('mindroomUi.models.modelPicker.pending') : undefined);
  const label = [state.runtime && !state.selectionUnknown ? modelAndLevel : undefined, status]
    .filter(Boolean)
    .join(' · ');
  const chooseModel = t(
    newThread
      ? 'mindroomUi.models.modelPicker.chooseNextThread'
      : 'mindroomUi.models.modelPicker.chooseModel'
  );

  const stage = (key?: string) => {
    const next = key && runtimeId ? { key, runtimeId } : undefined;
    uncommitted.current = next;
    setStaged(next);
  };
  const commitStaged = (level?: ReasoningLevel) => {
    const choice = uncommitted.current;
    uncommitted.current = undefined;
    if (!choice || choice.runtimeId !== runtimeId || !state.canMutate || state.pending) return;
    const model = offered(choice.key);
    if (!model) return;
    if (level !== undefined) state.selectModel(model.key, level);
    else if (state.selectionUnknown || state.override !== model.key || state.reasoning !== null)
      state.selectModel(model.key);
  };
  const close = (level?: ReasoningLevel) => {
    commitStaged(level);
    stage();
    setOpenedFor(undefined);
  };
  if (conversationHidden && open) setOpenedFor(undefined);
  else if (!newThread && open && runtimeId && openedFor !== runtimeId) {
    // Discovery can reveal a chooser, but a new automatic target needs a fresh opening.
    setOpenedFor(openedFor ? undefined : runtimeId);
  }

  // The page can change size under an open menu: the window resizes, or a phone's keyboard comes
  // up and useMobileKeyboardViewportFix shortens #root a frame later. Once the page has its new
  // size the button is measured again, so the menu stays above it.
  const [, remeasure] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => remeasure());
    observer.observe(document.getElementById('root') ?? document.body);
    return () => observer.disconnect();
  }, [open]);

  // Hidden conversations and navigation have no click handler to apply the staged choice.
  const finishStaging = useEffectEvent(() => {
    if (!open) commitStaged();
    if (staged && (!open || !stagedModel)) stage();
  });
  const commitOnUnmount = useEffectEvent(() => commitStaged());
  useLayoutEffect(() => finishStaging(), [open, staged, stagedModel]);
  useLayoutEffect(() => () => commitOnUnmount(), []);

  const openPicker = () => {
    setOpenedFor(runtimeId ?? null);
    // A refresh clears a rejection before it can be read; Retry is beside it.
    if (!failure || !state.canMutate) state.refresh();
    usage.ensureLoaded();
  };

  const anchor = open ? triggerRef.current?.getBoundingClientRect() : undefined;
  // The room above the button, less a phone's status bar: folds puts a pop-out that does not fit
  // above beside the button instead.
  const room = anchor
    ? `calc(${
        anchor.y - POP_OUT_OFFSET
      }px - var(--app-inset-top, env(safe-area-inset-top, 0px)) - ${config.space.S200})`
    : '';

  return (
    <PopOut
      anchor={anchor}
      offset={POP_OUT_OFFSET}
      position="Top"
      align="Start"
      content={
        anchor ? (
          <TrappedModelPickerPanel
            state={{
              ...state,
              chooseRuntime: (id) => {
                if (id !== runtimeId) stage();
                setOpenedFor(id);
                state.chooseRuntime(id);
              },
            }}
            newThread={newThread}
            defaults={defaults}
            room={room}
            usageSnapshot={usage.snapshot}
            usageAvailable={usage.available || hasPersonalUsage}
            onBeforeFooterNavigate={close}
            requestClose={close}
            staging={{ model: stagedModel, stage, apply: close, triggerRef }}
            onCommand={() => {
              stage();
              close();
            }}
          />
        ) : undefined
      }
    >
      <IconTooltip position="Top" label={chooseModel} hint={label}>
        {(tooltipRef) => (
          <IconButton
            ref={(element: HTMLButtonElement | null) => {
              triggerRef.current = element;
              tooltipRef(element);
            }}
            type="button"
            id={triggerId}
            variant={failure ? 'Critical' : 'SurfaceVariant'}
            radii="300"
            size="300"
            className={css.Trigger}
            // Named "Choose model" and then the model it stands for, as its tooltip reads.
            aria-label={chooseModel}
            aria-labelledby={label ? `${triggerId} ${triggerLabelId}` : undefined}
            aria-busy={state.pending || undefined}
            aria-haspopup="dialog"
            aria-expanded={open}
            data-effort={bars && bars.count > 0 ? true : undefined}
            onClick={() => (open ? close() : openPicker())}
          >
            {failure ? (
              <IconAlertCircle size={20} aria-hidden />
            ) : state.pending ? (
              <Spinner size="100" variant="Secondary" aria-hidden />
            ) : (
              <ModelIcon
                provider={shownModel?.provider}
                id={shownModel?.id}
                iconUrl={shownModel?.icon_url}
                size={20}
              />
            )}
            {bars && bars.count > 0 && <EffortGlyph count={bars.count} filled={bars.filled} />}
            <span id={triggerLabelId} className={css.VisuallyHidden}>
              {label}
            </span>
          </IconButton>
        )}
      </IconTooltip>
    </PopOut>
  );
}

type ThreadModelPickerProps = {
  room: Room;
  threadId?: string;
  newThread?: boolean;
  conversationHidden?: boolean;
  pauseDiscovery?: boolean;
};

function ScopedModelPicker({
  room,
  threadId,
  conversationHidden,
  pauseDiscovery = false,
}: ThreadModelPickerProps) {
  const state = useModelPicker(room, threadId, pauseDiscovery);
  if (!state.eligible) return null;

  return (
    <>
      <ModelPicker
        state={state}
        room={room}
        newThread={!threadId}
        conversationHidden={conversationHidden || pauseDiscovery}
      />
      <span className={css.TriggerDivider} aria-hidden="true" />
    </>
  );
}

/** An existing thread's model, or a local pick for the next thread the composer starts. */
export function ThreadModelPicker(props: ThreadModelPickerProps) {
  if (!props.threadId && !props.newThread) return null;
  return <ScopedModelPicker key={props.threadId ?? props.room.roomId} {...props} />;
}
