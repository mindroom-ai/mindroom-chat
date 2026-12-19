import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { FormEvent, MouseEvent, useState } from 'react';
import dayjs from 'dayjs';
import { FocusTrap } from 'focus-trap-react';
import { Box, Icon, Icons, Text, config, toRem, type RectCords } from 'folds';
import { PopOut } from '../../ui/directional';
import { useTranslation } from 'react-i18next';
import { Header, Menu, IconButton } from '../../ui/glass/GlassPrimitives';
import { PageScroll } from '../../ui/page/PageScroll';
import { SettingTile } from '../../ui/SettingTile';
import { useSetting } from '../../preferences/useSetting';
import { DATE_FORMAT_MAX_LENGTH } from '../../preferences/roamingSettings';
import { settingsAtom } from '../../preferences/settings';
import { stopPropagation } from '../../lib/keyboard';
import { ChoiceButton } from '../../ui/settings/ChoiceButton';

/** Ready-made formats; anything else the user typed counts as custom. */
const PRESET_FORMATS = [
  'D MMM YYYY',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'YYYY-MM-DD',
  'dddd, D MMMM YYYY',
];
const CUSTOM = 'custom';

const HINT_PREFIX = 'settings.general.dateTime.formatHints';

/** dayjs tokens per group, with the key of their explanation. */
const TOKEN_GROUPS = [
  [
    `${HINT_PREFIX}.year`,
    [
      ['YY', `${HINT_PREFIX}.twoDigitYear`],
      ['YYYY', `${HINT_PREFIX}.fourDigitYear`],
    ],
  ],
  [
    `${HINT_PREFIX}.month`,
    [
      ['M', `${HINT_PREFIX}.theMonth`],
      ['MM', `${HINT_PREFIX}.twoDigitMonth`],
      ['MMM', `${HINT_PREFIX}.shortMonthName`],
      ['MMMM', `${HINT_PREFIX}.fullMonthName`],
    ],
  ],
  [
    `${HINT_PREFIX}.dayOfMonth`,
    [
      ['D', `${HINT_PREFIX}.theDayOfMonth`],
      ['DD', `${HINT_PREFIX}.twoDigitDayOfMonth`],
    ],
  ],
  [
    `${HINT_PREFIX}.dayOfWeek`,
    [
      ['d', `${HINT_PREFIX}.theDayOfWeek`],
      ['dd', `${HINT_PREFIX}.twoLetterDayName`],
      ['ddd', `${HINT_PREFIX}.shortDayName`],
      ['dddd', `${HINT_PREFIX}.fullDayName`],
    ],
  ],
] as const;

/** The list of dayjs tokens, under a "Formatting" title bar. */
function FormatHints() {
  const { t } = useTranslation();
  const groups = TOKEN_GROUPS.map(([group, tokens]) => (
    <Box key={group} direction="Column" gap="100">
      <Text size="L400">{t(group)}</Text>
      {tokens.map(([token, key]) => (
        <Box key={token} gap="200" alignItems="Baseline">
          <Text as="code" size="T300" style={{ minWidth: toRem(48) }}>
            {token}
          </Text>
          <Text size="T200" priority="300">
            {t(key)}
          </Text>
        </Box>
      ))}
    </Box>
  ));

  // The tokens scroll beneath the title; the scrollbar is the focus trap's stop.
  return (
    <Menu role="none" style={{ display: 'flex', width: toRem(280), maxHeight: '60vh' }}>
      <PageScroll
        header={
          <Header size="400" variant="Surface" style={{ padding: `0 ${config.space.S300}` }}>
            <Text size="H5">{t(`${HINT_PREFIX}.title`)}</Text>
          </Header>
        }
      >
        <Box direction="Column" gap="300" style={{ padding: config.space.S300 }}>
          {groups}
        </Box>
      </PageScroll>
    </Menu>
  );
}

/** A text field for a dayjs format, a button that explains the tokens, and Save. */
function CustomFormatForm({ initial, onSave }: { initial: string; onSave: (f: string) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [hintsAnchor, setHintsAnchor] = useState<RectCords>();
  const trimmed = draft.trim();

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (trimmed) onSave(trimmed);
  };

  const toggleHints = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setHintsAnchor((open) => (open ? undefined : rect));
  };

  const hints = (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        clickOutsideDeactivates: true,
        escapeDeactivates: stopPropagation,
        onDeactivate: () => setHintsAnchor(undefined),
        // The scrollbar, the only stop inside, stays hidden while the list fits.
        fallbackFocus: '[data-format-hints]',
      }}
    >
      <div data-format-hints tabIndex={-1}>
        <FormatHints />
      </div>
    </FocusTrap>
  );

  return (
    <Box as="form" direction="Column" gap="100" onSubmit={submit}>
      <Box gap="200" alignItems="Center">
        <Box grow="Yes" direction="Column">
          <TextField
            name="customDateFormatInput"
            aria-label={t('settings.general.dateTime.dateFormat')}
            value={draft}
            maxLength={DATE_FORMAT_MAX_LENGTH}
            onChange={(event) => setDraft(event.currentTarget.value)}
            size="sm"
            autoComplete="off"
            spellCheck={false}
            after={
              <IconButton
                type="button"
                size="300"
                radii="300"
                variant="Background"
                aria-pressed={hintsAnchor !== undefined}
                aria-label={t(`${HINT_PREFIX}.title`)}
                onClick={toggleHints}
              >
                <Icon size="100" src={Icons.Info} />
              </IconButton>
            }
          />
        </Box>
        <KitButton
          type="submit"
          tone="primary"
          fill="Soft"
          disabled={!trimmed || trimmed === initial}
        >
          <Text as="span" size="B300">
            {t('settings.general.dateTime.save')}
          </Text>
        </KitButton>
      </Box>
      {trimmed && (
        <Text size="T200" priority="300">
          {dayjs().format(trimmed)}
        </Text>
      )}
      <PopOut anchor={hintsAnchor} position="Bottom" align="End" offset={5} content={hints} />
    </Box>
  );
}

/** The date format of the timeline: a preset, or a custom dayjs format. */
export function DateFormatSetting() {
  const { t } = useTranslation();
  const [format, setFormat] = useSetting(settingsAtom, 'dateFormatString');
  const isPreset = PRESET_FORMATS.includes(format);
  const [customOpen, setCustomOpen] = useState(!isPreset);
  const label = t('settings.general.dateTime.dateFormat');
  const today = dayjs();

  const choices = [
    ...PRESET_FORMATS.map((preset) => ({ value: preset, label: today.format(preset) })),
    { value: CUSTOM, label: t('options.dateFormat.custom') },
  ];

  const choose = (value: string) => {
    if (value === CUSTOM) {
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    setFormat(value);
  };

  return (
    <SettingTile
      focusId="dateFormat"
      title={label}
      after={
        <ChoiceButton
          label={label}
          value={customOpen ? CUSTOM : format}
          choices={choices}
          onChoose={choose}
        />
      }
    >
      {customOpen && <CustomFormatForm initial={isPreset ? '' : format} onSave={setFormat} />}
    </SettingTile>
  );
}
