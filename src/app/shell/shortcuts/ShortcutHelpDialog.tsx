import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  IconArrowBarDown,
  IconArrowBarUp,
  IconCircleArrowDown,
  IconCircleArrowUp,
  IconCommand,
  IconCornerDownLeft,
  IconKeyboard,
  IconLayoutColumns,
  IconLayoutSidebar,
  IconListCheck,
  IconListSearch,
  IconSparkles,
  IconUsers,
  IconWaveSine,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Switch, Text, type IconSrc } from 'folds';
import { isComposingKey } from '../../lib/keyboard';
import { isBundledApp } from '../../lib/nativeShell';
import { mobileOrTablet } from '../../lib/user-agent';
import { Line } from '../../ui/glass/GlassPrimitives';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { SheetTitleBar } from '../../ui/DialogChrome.css';
import { TextField } from '../../ui/kit/TextField';
import { Modal500 } from '../../ui/Modal500';
import { settingsAtom } from '../../preferences/settings';
import { useSetting } from '../../preferences/useSetting';
import { useSettingValue } from '../../preferences/useSettingValue';
import { HELP_DIALOG_ATTRIBUTE } from '../../shortcuts/shortcutDom';
import {
  SHORTCUT_IDS,
  SHORTCUTS,
  formatShortcut,
  keyCapsOf,
  shortcutKeyCaps,
  usesCommandKey,
  type ShortcutGroup,
  type ShortcutId,
} from '../../shortcuts/shortcuts';
import * as css from './Shortcuts.css';

const GROUPS: readonly ShortcutGroup[] = ['general', 'rooms', 'composer', 'settings'];

const tablerIcon =
  (Glyph: typeof IconKeyboard): IconSrc =>
  () => <Glyph size="100%" stroke={1.8} />;

const COMMAND_ICONS = {
  palette: tablerIcon(IconCommand),
  messageSearch: tablerIcon(IconListSearch),
  find: Icons.Search,
  findNext: Icons.ChevronBottom,
  findPrevious: Icons.ChevronTop,
  settings: Icons.Setting,
  help: tablerIcon(IconKeyboard),
  roomList: tablerIcon(IconLayoutSidebar),
  callView: Icons.Phone,
  zoomIn: tablerIcon(IconZoomIn),
  zoomOut: tablerIcon(IconZoomOut),
  resetZoom: Icons.Reload,
  previousRoom: Icons.ArrowTop,
  nextRoom: Icons.ArrowBottom,
  previousUnread: tablerIcon(IconCircleArrowUp),
  nextUnread: tablerIcon(IconCircleArrowDown),
  moveRoomUp: tablerIcon(IconArrowBarUp),
  moveRoomDown: tablerIcon(IconArrowBarDown),
  previousThread: Icons.ChevronTop,
  nextThread: Icons.ChevronBottom,
  openThread: Icons.Thread,
  openThreadBeside: tablerIcon(IconLayoutColumns),
  answerRecommendedQuestion: tablerIcon(IconListCheck),
  leaveThread: Icons.ArrowGoLeft,
  members: tablerIcon(IconUsers),
  focusComposer: Icons.Text,
  resolveThread: Icons.Check,
  undoResolve: Icons.ReplyArrow,
  send: Icons.Send,
  newLine: tablerIcon(IconCornerDownLeft),
  editLast: Icons.Pencil,
  voiceRecord: Icons.Mic,
  dictate: tablerIcon(IconWaveSine),
  aiEdit: tablerIcon(IconSparkles),
  bold: Icons.Bold,
  italic: Icons.Italic,
  underline: Icons.Underline,
  strikeThrough: Icons.Strike,
  inlineCode: Icons.Code,
  spoiler: Icons.EyeBlind,
  settingsSearch: Icons.Search,
} satisfies Record<ShortcutId, IconSrc>;

const DIRECTIONAL: ShortcutId[] = ['roomList', 'leaveThread', 'undoResolve', 'send', 'newLine'];

function KeyCaps({ caps }: { caps: readonly string[] }) {
  return (
    <span dir="ltr" className={css.KeyCaps}>
      {caps.map((cap) => (
        <kbd key={cap} className={css.KeyCap}>
          {cap}
        </kbd>
      ))}
    </span>
  );
}

/** Searchable shortcut reference and the switches for shortcut hints and the voice key. */
export function ShortcutHelpDialog({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const resultsId = useId();
  const switchId = useId();
  const apple = usesCommandKey();
  const native = isBundledApp();
  const [hintsOn, setHintsOn] = useSetting(settingsAtom, 'shortcutHints');
  const voiceSwitchId = useId();
  const [voiceKeyOn, setVoiceKeyOn] = useSetting(settingsAtom, 'voiceHoldShortcut');
  // With Enter for new lines, ⌘ or Ctrl and Enter sends.
  const enterAddsNewline = useSettingValue(settingsAtom, 'enterForNewline') || mobileOrTablet();
  const capsOf = (id: ShortcutId): string[] => {
    if (enterAddsNewline && id === 'send') return keyCapsOf('mod+enter', apple);
    if (enterAddsNewline && id === 'newLine') return keyCapsOf('enter', apple);
    return shortcutKeyCaps(id, apple);
  };

  // Let Modal500's focus trap capture the opener before focusing the input.
  useEffect(() => {
    if (!mobileOrTablet()) searchRef.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [query]);

  const normalize = (text: string) =>
    text.normalize('NFKC').toLocaleLowerCase(i18n.resolvedLanguage).trim();
  const needle = normalize(query);
  const groups = GROUPS.flatMap((group) => {
    const heading = t(`shortcuts.groups.${group}`);
    const groupMatches = normalize(heading).includes(needle);
    const rows = SHORTCUT_IDS.flatMap((id) => {
      const shortcut = SHORTCUTS[id];
      if (shortcut.group !== group || (!native && shortcut.browserKey)) return [];
      const label = t(shortcut.labelKey);
      return groupMatches || normalize(label).includes(needle) ? [{ id, label }] : [];
    });
    return rows.length ? [{ group, heading, rows }] : [];
  });

  const searchLabel = t('shortcuts.help.search');
  return (
    <Modal500 requestClose={onClose} narrow fitVisualViewport>
      <Box
        direction="Column"
        grow="Yes"
        style={{ minBlockSize: 0, minInlineSize: 0, overflowY: 'auto' }}
        {...{ [HELP_DIALOG_ATTRIBUTE]: '' }}
      >
        <Box alignItems="Center" className={SheetTitleBar}>
          <Text as="h2" size="H4" className={css.HelpTitle}>
            {t('shortcuts.help.title')}
          </Text>
          <DialogCloseButton label={t('shortcuts.help.close')} onClick={onClose} />
        </Box>
        <div className={css.HelpSearch}>
          <TextField
            ref={searchRef}
            type="search"
            dir={query ? 'auto' : undefined}
            ariaLabel={searchLabel}
            placeholder={searchLabel}
            aria-controls={resultsId}
            before={<Icon src={Icons.Search} size="100" className={css.HelpIcon} aria-hidden />}
            clear={
              query
                ? { label: t('commandPalette.clearSearch'), onClear: () => setQuery('') }
                : undefined
            }
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query !== '' && !isComposingKey(event)) {
                event.preventDefault();
                setQuery('');
              }
            }}
          />
        </div>
        <SheetScrollArea
          id={resultsId}
          scrollRef={scrollRef}
          tabIndex={0}
          className={css.HelpResults}
          chainOverscroll
        >
          <Box direction="Column" gap="300" className={css.HelpBody}>
            <div>
              <div role="status">
                {groups.length === 0 && (
                  <Text size="T300" priority="300">
                    {t('commandPalette.noResults')}
                  </Text>
                )}
              </div>
              <Box direction="Column" gap="300">
                {groups.map(({ group, heading, rows }) => (
                  <section key={group}>
                    <Text as="h3" size="L400" className={css.HelpHeading}>
                      {heading}
                    </Text>
                    {rows.map(({ id, label }) => (
                      <div key={id} className={css.HelpRow} data-shortcut-row={id}>
                        <Icon
                          size="100"
                          src={COMMAND_ICONS[id]}
                          className={css.HelpRowIcon}
                          data-directional={DIRECTIONAL.includes(id) || undefined}
                          aria-hidden
                        />
                        <div className={css.HelpBinding}>
                          <Text size="T300" className={css.HelpLabel}>
                            {label}
                          </Text>
                          <span className={css.HelpKeys}>
                            <KeyCaps caps={capsOf(id)} />
                          </span>
                        </div>
                      </div>
                    ))}
                  </section>
                ))}
              </Box>
            </div>
            <Line variant="Surface" size="300" />
            <Box alignItems="Center" justifyContent="SpaceBetween" gap="300">
              <Text as="label" htmlFor={switchId} size="T300">
                {t('shortcuts.help.hintsSwitch', { key: apple ? '⌘' : 'Ctrl' })}
              </Text>
              <Switch id={switchId} variant="Primary" value={hintsOn} onChange={setHintsOn} />
            </Box>
            <Box alignItems="Center" justifyContent="SpaceBetween" gap="300">
              <Text as="label" htmlFor={voiceSwitchId} size="T300">
                {t('shortcuts.voiceKey.label', { voiceKey: formatShortcut('voiceRecord', apple) })}
              </Text>
              <Switch
                id={voiceSwitchId}
                variant="Primary"
                value={voiceKeyOn}
                onChange={setVoiceKeyOn}
              />
            </Box>
          </Box>
        </SheetScrollArea>
      </Box>
    </Modal500>
  );
}
