import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Box, Icon, Icons, Spinner, Text, color, toRem, type RectCords } from 'folds';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import i18n from '../../src/app/i18n/i18n';
import { LightTheme, THEMES } from '../../src/app/theme/useTheme';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import {
  ScreenSize,
  ScreenSizeProvider,
  useScreenSize,
  useScreenSizeContext,
} from '../../src/app/lib/hooks/useScreenSize';
import { installOverlayFocus } from '../../src/app/lib/overlayFocus';
import { useMobileKeyboardViewportFix } from '../../src/app/native/useMobileKeyboardViewportFix';
import { CreateRoomAccess } from '../../src/app/matrix/createRoomTypes';
import { CreateRoomAccessSelector } from '../../src/app/rooms/create/CreateRoomAccessSelector';
import { ThreadTagPill } from '../../src/app/threads/tags/ThreadTagPill';
import { ActionDialog } from '../../src/app/ui/ActionDialog';
import { ChoiceMenu } from '../../src/app/ui/ChoiceMenu';
import { PopOut } from '../../src/app/ui/directional';
import { Chip, Surface } from '../../src/app/ui/glass/GlassPrimitives';
import { KitButton } from '../../src/app/ui/kit/Button';
import { CriticalSpinner } from '../../src/app/ui/kit/Button.css';
import { Checkbox } from '../../src/app/ui/kit/Checkbox';
import { DateField } from '../../src/app/ui/kit/DateField';
import { DateTimeField } from '../../src/app/ui/kit/DateTimeField';
import { FormSheet } from '../../src/app/ui/kit/FormSheet';
import { InlineEditableText } from '../../src/app/ui/kit/InlineEditableText';
import { MemberPicker } from '../../src/app/ui/kit/MemberPicker';
import { MultiSelect } from '../../src/app/ui/kit/MultiSelect';
import { NativeSelect } from '../../src/app/ui/kit/NativeSelect';
import {
  PropertyList,
  PropertyRow,
  SectionLabel,
  SheetActions,
} from '../../src/app/ui/kit/PropertyList';
import { Select } from '../../src/app/ui/kit/Select';
import { TextAreaField } from '../../src/app/ui/kit/TextAreaField';
import { TextField } from '../../src/app/ui/kit/TextField';

const params = new URLSearchParams(location.search);
const oppositeDir = params.get('dir') === 'rtl' ? 'ltr' : 'rtl';
const defaultTitle = params.get('title');
const longForm = params.has('longForm');
const fieldSizes = params.has('fieldSizes');
const theme = THEMES.find(({ name }) => name === params.get('theme')) ?? LightTheme;
applyThemeToDom(theme);
if (params.get('dir') === 'rtl') {
  const applyRtl = () => {
    document.documentElement.dir = 'rtl';
  };
  applyRtl();
  i18n.on('languageChanged', applyRtl);
}

const TrailPrefix = () => <span dir="auto">@</span>;

const stages = [
  {
    value: 'planned',
    label: 'Planned',
    detail: 'Waiting for the next work cycle and a walk through the orchard',
  },
  {
    value: 'active',
    label: 'In progress',
    detail: 'Marking trees along the trail and checking the route for obstacles',
    badge: (
      <Text size="T200" priority="300">
        Current
      </Text>
    ),
  },
  { value: 'done', label: 'Done', detail: 'Ready to share' },
];
const members = [
  { value: 'rae', label: 'Rae Lane', detail: 'Design' },
  {
    value: 'sam',
    label: 'Sam Orchard',
    detail: 'Documentation',
    avatar: <span aria-hidden>◉</span>,
  },
];
const labels = [
  { value: 'docs', label: 'Documentation' },
  { value: 'research', label: 'Research' },
  { value: 'review', label: 'Review' },
];

function Inspector({ placement, onClose }: { placement: 'modal' | 'side'; onClose: () => void }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [title, setTitle] = useState('Map the orchard trail');
  const [stage, setStage] = useState('active');
  const [owner, setOwner] = useState('rae');
  const dueMode = params.has('dueTime') ? 'datetime' : 'date';
  const [due, setDue] = useState(dueMode === 'datetime' ? '2030-06-12T10:30' : '2030-06-12');
  const [tags, setTags] = useState(['research']);
  return (
    <FormSheet
      title={defaultTitle ?? 'Trail inspector'}
      placement={placement}
      onClose={onClose}
      closeLabel="Close inspector"
      headerContent={
        defaultTitle === null ? (
          <InlineEditableText label="Trail title" size="title" value={title} onCommit={setTitle} />
        ) : undefined
      }
      footer={
        <SheetActions>
          <KitButton onClick={onClose}>Cancel</KitButton>
          <KitButton tone="primary" onClick={onClose}>
            Save changes
          </KitButton>
        </SheetActions>
      }
    >
      <Box direction="Column" gap="400">
        <SectionLabel>Properties</SectionLabel>
        <PropertyList>
          <PropertyRow label="Stage">
            <Select ariaLabel="Stage" value={stage} onChange={setStage} options={stages} />
          </PropertyRow>
          <PropertyRow label="Owner">
            <MemberPicker
              ariaLabel="Owner"
              value={owner}
              onChange={setOwner}
              members={members}
              clearable
              variant="ghost"
            />
          </PropertyRow>
          <PropertyRow label="Due">
            <DateField
              ariaLabel="Due date"
              mode={dueMode}
              variant="popover"
              value={due}
              onChange={setDue}
              clearable
              presets={
                dueMode === 'datetime'
                  ? undefined
                  : [
                      { label: 'Tomorrow after the trail walk', value: '2030-06-13' },
                      { label: 'End of this work week', value: '2030-06-14' },
                      { label: 'After the Saturday survey', value: '2030-06-15' },
                      { label: 'Monday planning session', value: '2030-06-17' },
                      { label: 'Next equipment check', value: '2030-06-19' },
                      { label: 'End of next work week', value: '2030-06-21' },
                      { label: 'Next volunteer meeting', value: '2030-06-26' },
                      {
                        label: 'Donaudampfschifffahrtsgesellschaftskapitänsmützenbestellung',
                        value: '2030-06-28',
                      },
                      { label: 'End of the current month', value: '2030-06-30' },
                    ]
              }
            />
          </PropertyRow>
          <PropertyRow label="Tags">
            <MultiSelect ariaLabel="Trail tags" value={tags} options={labels} onChange={setTags} />
          </PropertyRow>
        </PropertyList>
        {longForm && (
          // Start Notes below the fold on phones, but keep it visible when the tablet opens.
          <div aria-hidden="true" style={{ blockSize: toRem(phone ? 384 : 224) }} />
        )}
        <TextAreaField
          label="Notes"
          defaultValue="Start beside the old pear trees."
          rows={3}
          hint="Shown on the trail card."
        />
      </Box>
    </FormSheet>
  );
}

const DESCRIPTION_LIMIT = 42;
const routes = Array.from({ length: 35 }, (_, index) => ({
  value: String(index + 1),
  label: `Survey route ${index + 1}`,
}));
const denseText = 'Pear orchard survey, east gate, lower meadow, contour walk and riverside loop. ';

function Gallery() {
  const size = useScreenSize();
  const [placement, setPlacement] = useState<'modal' | 'side'>();
  const [prompt, setPrompt] = useState<'archive' | 'acknowledge'>();
  const [route, setRoute] = useState('1');
  const [access, setAccess] = useState<CreateRoomAccess>(CreateRoomAccess.Private);
  const [hasLabel, setHasLabel] = useState(true);
  const [order, setOrder] = useState(0);
  const [orderAnchor, setOrderAnchor] = useState<RectCords>();
  const [name, setName] = useState('Orchard trail');
  const [distance, setDistance] = useState('12');
  const [description, setDescription] = useState(
    'Bring a pencil, a notebook and a spare water bottle.'
  );
  const [date, setDate] = useState('2030-06-12T10:30');
  const [followUp, setFollowUp] = useState('2030-06-12T10:30');
  const descriptionOverLimit = description.length > DESCRIPTION_LIMIT;
  const choices = [{ name: 'Latest changes' }, { name: 'Oldest changes', detail: 'First to last' }];
  useEffect(() => installOverlayFocus(), []);
  useMobileKeyboardViewportFix();

  return (
    <ScreenSizeProvider value={size}>
      <main
        style={{
          overflowY: 'auto',
          flex: 1,
          minBlockSize: 0,
          padding: 'clamp(0.75rem, 4vi, 2.5rem)',
          background: `radial-gradient(ellipse at 25% 0%, color-mix(in srgb, ${color.Primary.Main} 7%, transparent), transparent 70%) ${color.Background.Container}`,
          color: color.Background.OnContainer,
        }}
      >
        {params.has('denseBackdrop') && (
          <div
            aria-hidden
            style={{
              position: 'fixed',
              inset: 0,
              pointerEvents: 'none',
              overflow: 'hidden',
              fontWeight: 600,
            }}
          >
            {denseText.repeat(120)}
          </div>
        )}
        <Box
          direction="Column"
          gap="400"
          style={{ position: 'relative', maxInlineSize: '44rem', marginInline: 'auto' }}
        >
          <Text as="h1" size="H2">
            Quiet Glass pattern kit
          </Text>
          <Text
            size="T300"
            style={{
              color: `color-mix(in srgb, ${color.Background.OnContainer} 66%, transparent)`,
            }}
          >
            An example trail board for comparing fields, menus and sheets across themes.
          </Text>
          <Box gap="200" wrap="Wrap" alignItems="Center">
            <KitButton tone="primary" onClick={() => setPlacement('modal')}>
              Open modal inspector
            </KitButton>
            <KitButton onClick={() => setPlacement('side')}>Open side inspector</KitButton>
            <KitButton tone="critical" onClick={() => setPrompt('archive')}>
              Archive trail
            </KitButton>
            <PopOut
              anchor={orderAnchor}
              position="Bottom"
              align="Start"
              offset={4}
              content={
                <ChoiceMenu
                  label="Sort order"
                  choices={choices}
                  current={order}
                  onChoose={(next) => {
                    setOrder(next);
                    setOrderAnchor(undefined);
                  }}
                  onDismiss={() => setOrderAnchor(undefined)}
                />
              }
            >
              <KitButton
                aria-haspopup="menu"
                aria-expanded={!!orderAnchor}
                after={<Icon src={Icons.ChevronBottom} size="50" aria-hidden />}
                onClick={(event) => setOrderAnchor(event.currentTarget.getBoundingClientRect())}
              >
                {choices[order]?.name}
              </KitButton>
            </PopOut>
            <KitButton onClick={() => setPrompt('acknowledge')}>Preview acknowledgment</KitButton>
          </Box>
          <Surface level="panel" style={{ padding: toRem(20), borderRadius: toRem(18) }}>
            <Box direction="Column" gap="300">
              <SectionLabel>Field samples</SectionLabel>
              <TextField
                label="Board name"
                size={fieldSizes ? 'lg' : undefined}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                clear={name ? { label: 'Clear board name', onClear: () => setName('') } : undefined}
              />
              <TextAreaField
                label="Description"
                rows={fieldSizes ? 2 : 3}
                hint="Shown on the trail card."
                value={description}
                onChange={(event) => setDescription(event.currentTarget.value)}
                count={{
                  text: `${description.length} / ${DESCRIPTION_LIMIT}`,
                  overLimit: descriptionOverLimit,
                }}
                error={
                  descriptionOverLimit ? (
                    <>
                      Keep the description at most <strong>{DESCRIPTION_LIMIT} characters</strong>.
                    </>
                  ) : undefined
                }
              />
              {params.has('localizedCount') && (
                <TextAreaField
                  label="Arabic summary"
                  defaultValue="Orchard path"
                  count={{ text: '\u206812\u2069 / \u2068200\u2069 حرفًا' }}
                />
              )}
              <NativeSelect label="Reminder" defaultValue="1">
                <option value="0">None</option>
                <option value="1">One hour before</option>
                <option value="2">One day before</option>
              </NativeSelect>
              <DateField
                ariaLabel="Meet at"
                label="Meet at"
                mode="datetime"
                value={date}
                onChange={setDate}
              />
              <DateTimeField
                label="Follow up at"
                ariaLabel="Follow up at"
                value={followUp}
                onChange={setFollowUp}
                clearable
              />
              <Select
                ariaLabel="Survey route"
                options={routes}
                value={route}
                onChange={setRoute}
                searchable
              />
              <TextField label="Trail name" defaultValue="Old orchard" />
              <TextField appearance="quiet" label="Quiet trail name" defaultValue="Old orchard" />
              <TextField
                appearance="quiet"
                label="Quiet trail code"
                before="@"
                after=".net"
                dir={oppositeDir}
                defaultValue="ORC"
              />
              <TextField label="Trail handle" before="@" defaultValue="orchard" />
              <TextField
                label="Trail alias"
                before={<TrailPrefix />}
                after={<>.net</>}
                defaultValue="orchard"
              />
              <TextField
                label="Trail code"
                dir={oppositeDir}
                defaultValue="ORC"
                clear={{ label: 'Clear trail code', onClear: () => {} }}
              />
              <TextField
                label="Trail marker"
                before={<bdi dir={oppositeDir}>A</bdi>}
                after={<bdi dir={oppositeDir}>B</bdi>}
                defaultValue="12"
              />
              <TextField
                label="Distance"
                before={<span aria-hidden>≈</span>}
                after="km"
                value={distance}
                onChange={(event) => setDistance(event.currentTarget.value)}
                clear={
                  distance ? { label: 'Clear distance', onClear: () => setDistance('') } : undefined
                }
              />
            </Box>
          </Surface>
          <Surface level="panel" style={{ padding: toRem(20), borderRadius: toRem(18) }}>
            <Box direction="Column" gap="300">
              <SectionLabel>Choice samples</SectionLabel>
              <Text as="label" size="T300">
                <Checkbox defaultChecked /> Share the trail map
              </Text>
              <CreateRoomAccessSelector value={access} onSelect={setAccess} canRestrict />
              <SectionLabel>Chip samples</SectionLabel>
              <Box gap="200" wrap="Wrap" alignItems="Center">
                {hasLabel && (
                  <ThreadTagPill name="Field notes" onRemove={() => setHasLabel(false)} />
                )}
                <Chip type="button">Trail filter</Chip>
                <Chip type="button" size="500">
                  Large filter
                </Chip>
                <Chip
                  type="button"
                  size="500"
                  variant="Primary"
                  radii="300"
                  before={<Icon src={Icons.Download} size="50" aria-hidden />}
                >
                  <Text as="span" size="B300">
                    Export GPX
                  </Text>
                </Chip>
              </Box>
            </Box>
          </Surface>
          <SheetActions>
            <KitButton size="sm">Preview trail</KitButton>
          </SheetActions>
        </Box>
      </main>
      {placement && <Inspector placement={placement} onClose={() => setPlacement(undefined)} />}
      {prompt === 'archive' && (
        <ActionDialog label="Archive this trail?" busy={false} onClose={() => setPrompt(undefined)}>
          <Text size="T300">The trail can be restored later.</Text>
          {params.has('wrappedActions') ? (
            <div style={{ inlineSize: toRem(112) }}>
              <SheetActions>
                <KitButton size="sm">Archive</KitButton>
                <KitButton size="sm">Cancel</KitButton>
              </SheetActions>
            </div>
          ) : (
            <SheetActions layout="stacked">
              <KitButton
                tone="critical"
                fill="Solid"
                before={
                  params.has('showSpinner') ? (
                    <Spinner
                      variant="Critical"
                      fill="Solid"
                      size="100"
                      className={CriticalSpinner}
                    />
                  ) : undefined
                }
                onClick={() => setPrompt(undefined)}
              >
                Archive
              </KitButton>
              <KitButton onClick={() => setPrompt(undefined)}>Cancel</KitButton>
            </SheetActions>
          )}
        </ActionDialog>
      )}
      {prompt === 'acknowledge' && (
        <ActionDialog label="Trail report ready" busy={false} onClose={() => setPrompt(undefined)}>
          <Text size="T300">You can now read the report on the trail board.</Text>
          <SheetActions layout="stacked">
            <KitButton tone="primary" onClick={() => setPrompt(undefined)}>
              OK
            </KitButton>
          </SheetActions>
        </ActionDialog>
      )}
    </ScreenSizeProvider>
  );
}

function ButtonRollout({
  Button: SdkButton,
}: {
  Button: typeof import('@mindroom/client-sdk/ui').Button;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <Box
      as="main"
      aria-label="Button rollout"
      direction="Column"
      alignItems="Start"
      gap="300"
      style={{ margin: '1rem', maxInlineSize: '24rem' }}
    >
      <SdkButton size="lg" tone="warning" pill fullWidth before={<span aria-hidden>!</span>}>
        <span>Review warning</span>
      </SdkButton>
      <SdkButton
        size="xl"
        tone="success"
        fill="Solid"
        disabled={confirmed}
        onClick={() => setConfirmed(true)}
        after={<span aria-hidden>✓</span>}
      >
        <span>Confirm changes</span>
      </SdkButton>
    </Box>
  );
}

const root = createRoot(document.getElementById('root')!);
if (params.has('buttonRollout')) {
  void import('@mindroom/client-sdk/ui').then(({ Button }) =>
    root.render(<ButtonRollout Button={Button} />)
  );
} else if (params.has('configRecovery')) {
  void import('../../src/app/shell/ConfigConfig').then(({ ConfigConfigError }) =>
    root.render(
      <ConfigConfigError
        error={new Error('Example configuration is unavailable.')}
        retry={() => {}}
        authenticate={() => {}}
      />
    )
  );
} else if (params.has('pendingModeration')) {
  void import('./quiet-glass-touch').then(({ PendingModeration }) =>
    root.render(<PendingModeration />)
  );
} else if (params.get('actionEdges') === 'settings') {
  void import('./quiet-glass-action-edges').then(({ SettingsActionEdges }) =>
    root.render(<SettingsActionEdges />)
  );
} else if (params.has('roomAddresses')) {
  void import('./quiet-glass-consumer-layout').then(({ RoomAddressesLayout }) =>
    root.render(<RoomAddressesLayout />)
  );
} else if (params.has('consumerLayout')) {
  void import('./quiet-glass-consumer-layout').then(({ ConsumerLayout }) =>
    root.render(<ConsumerLayout />)
  );
} else if (params.has('settingsActions')) {
  void import('./quiet-glass-settings-actions').then(({ SettingsActions }) =>
    root.render(<SettingsActions page={params.get('settingsActions')} />)
  );
} else if (params.has('shortcutZoom')) {
  void import('./quiet-glass-shortcut-sample').then(({ ShortcutSample }) =>
    root.render(<ShortcutSample />)
  );
} else if (params.has('choiceSample')) {
  void import('./quiet-glass-choice-sample').then(({ ChoiceSample }) =>
    root.render(<ChoiceSample legacySwitch={params.has('legacySwitch')} />)
  );
} else if (params.has('touchFamilies')) {
  void import('./quiet-glass-touch').then(({ TouchFamilies }) =>
    root.render(<TouchFamilies selection={params.has('selection')} />)
  );
} else if (params.has('peekAndProfile')) {
  void import('./quiet-glass-touch').then(({ PeekAndProfileTouch }) =>
    root.render(<PeekAndProfileTouch />)
  );
} else if (params.has('forkRooms')) {
  void import('./quiet-glass-touch').then(({ ForkRoomTouch }) => root.render(<ForkRoomTouch />));
} else {
  root.render(<Gallery />);
}
