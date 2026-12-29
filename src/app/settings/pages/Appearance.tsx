import { useRef } from 'react';
import { Switch } from '../../ui/kit/Switch';
import { Slider } from '../../ui/kit/Slider';
import { KitButton } from '../../ui/kit/Button';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { SettingTile } from '../../ui/SettingTile';
import { useSetting } from '../../preferences/useSetting';
import {
  GLASS_BLUR_MIN,
  GLASS_BLUR_DEFAULT,
  GLASS_BLUR_MAX,
  GLASS_BLUR_STEP,
  MessageLayout,
  type MessageSpacing,
  PAGE_ZOOM_DEFAULT,
  PAGE_ZOOM_STEPS,
  settingsAtom,
} from '../../preferences/settings';
import {
  ThemeKind,
  availableThemesAtom,
  setUseSystemThemeAtom,
  themeSettingsAtom,
} from '../../theme/useTheme';
import { SettingsPageFrame, type SettingsPageProps } from '../../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { AdvancedFold } from '../../ui/settings/AdvancedFold';
import { ChoiceButton, type Choice } from '../../ui/settings/ChoiceButton';
import { SettingScopeLabel } from '../../ui/settings/SettingScopeLabel';
import { toSupportedLanguageCode } from '../../i18n/i18nLanguages';
import type { ConversationAppearance } from '../../lib/conversationAppearance';
import {
  AppearanceChoice,
  BlurControls,
  BlurPercentage,
  BlurReset,
  BlurTrack,
} from './Appearance.css';

export const LAYOUT_CHOICES = [
  [MessageLayout.Modern, 'options.messageLayout.modern'],
  [MessageLayout.Compact, 'options.messageLayout.compact'],
  [MessageLayout.Bubble, 'options.messageLayout.bubble'],
] as const;

const SPACING_CHOICES = [
  ['0', 'options.messageSpacing.none'],
  ['100', 'options.messageSpacing.ultraSmall'],
  ['200', 'options.messageSpacing.extraSmall'],
  ['300', 'options.messageSpacing.small'],
  ['400', 'options.messageSpacing.normal'],
  ['500', 'options.messageSpacing.large'],
] as const satisfies ReadonlyArray<readonly [MessageSpacing, string]>;

type ThemePick = {
  /** The setting that stores this pick. */
  key: 'themeId' | 'lightThemeId' | 'darkThemeId';
  /** The pick in the settings registry. */
  focusId: string;
  titleKey:
    | 'settings.general.appearance.theme'
    | 'settings.general.appearance.lightTheme'
    | 'settings.general.appearance.darkTheme';
  /** Only themes of this kind are offered; all of them without one. */
  kind?: ThemeKind;
  fallback: string;
};

// With the system theme off, one fixed theme; with it on, a pick for each system mode.
const FIXED_PICKS: ThemePick[] = [
  {
    key: 'themeId',
    focusId: 'theme',
    titleKey: 'settings.general.appearance.theme',
    fallback: 'light-theme',
  },
];
const SYSTEM_PICKS: ThemePick[] = [
  {
    key: 'lightThemeId',
    focusId: 'lightTheme',
    titleKey: 'settings.general.appearance.lightTheme',
    kind: ThemeKind.Light,
    fallback: 'light-theme',
  },
  {
    key: 'darkThemeId',
    focusId: 'darkTheme',
    titleKey: 'settings.general.appearance.darkTheme',
    kind: ThemeKind.Dark,
    fallback: 'dark-theme',
  },
];

function AppearanceChoiceTile<V extends string | number>({
  focusId,
  label,
  description,
  ...choice
}: {
  focusId: string;
  label: string;
  description?: string;
  value: V;
  choices: readonly Choice<V>[];
  onChoose: (value: V) => void;
}) {
  return (
    <SettingTile
      focusId={focusId}
      showScope={false}
      wrapAfter
      title={label}
      description={description}
      after={<ChoiceButton {...choice} className={AppearanceChoice} label={label} />}
    />
  );
}

/** One theme picker tile; the fixed theme explains when it applies. */
function ThemePickTile({ pick }: { pick: ThemePick }) {
  const { t } = useTranslation();
  const store = useStore();
  // What applies, the deployment's default theme included (`effectiveThemeSettings`).
  const picked = useAtomValue(themeSettingsAtom)[pick.key];
  // A fixed pick turns the system theme off too: the stored switch may still be on while the
  // deployment's default theme showed as the fixed one.
  const setPicked = (themeId: string) =>
    store.set(settingsAtom, {
      ...store.get(settingsAtom),
      [pick.key]: themeId,
      ...(pick.kind === undefined ? { useSystemTheme: false } : {}),
    });
  const title = t(pick.titleKey);
  const offered = useAtomValue(availableThemesAtom).filter(
    (theme) => pick.kind === undefined || theme.kind === pick.kind
  );

  return (
    <AppearanceChoiceTile
      focusId={pick.focusId}
      label={title}
      description={
        pick.kind === undefined ? t('settings.general.appearance.themeDescription') : undefined
      }
      value={picked ?? pick.fallback}
      choices={offered.map((theme) => ({
        value: theme.id,
        label: theme.label ?? t(`options.themeName.${theme.name}`),
      }))}
      onChoose={setPicked}
    />
  );
}

function ThemeSection() {
  const { t } = useTranslation();
  const followSystem = useAtomValue(themeSettingsAtom).useSystemTheme;
  const setFollowSystem = useSetAtom(setUseSystemThemeAtom);
  const systemTitle = t('settings.general.appearance.systemTheme');

  return (
    <SettingsSection title={t('featureUi.settings.appearance.workspaceTheme')}>
      <SettingTile
        focusId="systemTheme"
        showScope={false}
        title={systemTitle}
        description={t('settings.general.appearance.systemThemeDescription')}
        after={
          <Switch aria-label={systemTitle} checked={followSystem} onChange={setFollowSystem} />
        }
      />
      {(followSystem ? SYSTEM_PICKS : FIXED_PICKS).map((pick) => (
        <ThemePickTile key={pick.key} pick={pick} />
      ))}
    </SettingsSection>
  );
}

const CONVERSATION_CHOICES = [
  ['system', 'featureUi.settings.menu.groups.system'],
  ['light', 'options.themeName.light'],
  ['dark', 'options.themeName.dark'],
] as const satisfies ReadonlyArray<readonly [ConversationAppearance, string]>;

function ConversationSection() {
  const { t } = useTranslation();
  const { applyThemeToConversations: themed, conversationAppearance: appearance } =
    useAtomValue(themeSettingsAtom);
  const [, setThemed] = useSetting(settingsAtom, 'applyThemeToConversations');
  const [, setAppearance] = useSetting(settingsAtom, 'conversationAppearance');
  const label = t('featureUi.settings.appearance.applyThemeToConversations');
  return (
    <SettingsSection title={t('featureUi.settings.appearance.conversations')}>
      <SettingTile
        focusId="applyThemeToConversations"
        showScope={false}
        title={label}
        description={t('featureUi.settings.appearance.applyThemeDescription')}
        after={<Switch aria-label={label} checked={themed} onChange={setThemed} />}
      />
      {!themed && (
        <AppearanceChoiceTile
          focusId="conversationAppearance"
          label={t('featureUi.settings.appearance.conversationAppearance')}
          value={appearance}
          choices={CONVERSATION_CHOICES.map(([value, key]) => ({ value, label: t(key) }))}
          onChoose={setAppearance}
        />
      )}
    </SettingsSection>
  );
}

function PageZoomTile() {
  const { t } = useTranslation();
  const [pageZoom, setPageZoom] = useSetting(settingsAtom, 'pageZoom');
  // A pinch on a phone can store a value between the steps; it stays selectable.
  const steps = PAGE_ZOOM_STEPS.includes(pageZoom)
    ? PAGE_ZOOM_STEPS
    : [...PAGE_ZOOM_STEPS, pageZoom].sort((a, b) => a - b);

  return (
    <AppearanceChoiceTile
      focusId="pageZoom"
      label={t('settings.general.appearance.pageZoom')}
      value={pageZoom ?? PAGE_ZOOM_DEFAULT}
      choices={steps.map((step) => ({ value: step, label: `${step}%` }))}
      onChoose={setPageZoom}
    />
  );
}

function GlassBlurTile() {
  const { t, i18n } = useTranslation();
  const [glassBlur, setGlassBlur] = useSetting(settingsAtom, 'glassBlur');
  const slider = useRef<HTMLInputElement>(null);
  const label = t('featureUi.settings.appearance.glassBlur');
  const percent = new Intl.NumberFormat(toSupportedLanguageCode(i18n?.language), {
    style: 'percent',
  }).format(glassBlur / GLASS_BLUR_DEFAULT);
  return (
    <SettingTile
      focusId="glassBlur"
      showScope={false}
      wrapAfter
      title={label}
      after={
        <div className={BlurControls}>
          <div className={BlurTrack}>
            <Slider
              ref={slider}
              min={GLASS_BLUR_MIN}
              max={GLASS_BLUR_MAX}
              step={GLASS_BLUR_STEP}
              detent={GLASS_BLUR_DEFAULT}
              value={glassBlur}
              onValueChange={setGlassBlur}
              aria-label={label}
              aria-valuetext={percent}
            />
            <bdi className={BlurPercentage} aria-hidden="true">
              {percent}
            </bdi>
          </div>
          <KitButton
            className={BlurReset}
            size="sm"
            fill="None"
            disabled={glassBlur === GLASS_BLUR_DEFAULT}
            aria-description={label}
            onClick={() => {
              slider.current?.focus();
              setGlassBlur(GLASS_BLUR_DEFAULT);
            }}
          >
            {t('featureUi.settings.appearance.resetGlassBlur')}
          </KitButton>
        </div>
      }
    />
  );
}

function MessageLayoutTile() {
  const { t } = useTranslation();
  const [layout, setLayout] = useSetting(settingsAtom, 'messageLayout');

  return (
    <AppearanceChoiceTile
      focusId="messageLayout"
      label={t('settings.general.messages.messageLayout')}
      value={layout}
      choices={LAYOUT_CHOICES.map(([value, key]) => ({ value, label: t(key) }))}
      onChoose={setLayout}
    />
  );
}

function MessageSpacingTile() {
  const { t } = useTranslation();
  const [spacing, setSpacing] = useSetting(settingsAtom, 'messageSpacing');

  return (
    <AppearanceChoiceTile
      focusId="messageSpacing"
      label={t('settings.general.messages.messageSpacing')}
      value={spacing}
      choices={SPACING_CHOICES.map(([value, key]) => ({ value, label: t(key) }))}
      onChoose={setSpacing}
    />
  );
}

/** Theme, display and how the timeline lays out messages, all stored on this device. */
export function Appearance({ requestClose }: SettingsPageProps) {
  const { t } = useTranslation();

  return (
    <SettingsPageFrame
      title={t('settings.general.appearance.sectionTitle')}
      requestClose={requestClose}
      summary={<SettingScopeLabel id="systemTheme" />}
    >
      <ThemeSection />
      <ConversationSection />
      <SettingsSection title={t('featureUi.settings.sections.display')}>
        <PageZoomTile />
        <GlassBlurTile />
        <MessageLayoutTile />
      </SettingsSection>
      <AdvancedFold>
        <SettingsSection>
          <MessageSpacingTile />
        </SettingsSection>
      </AdvancedFold>
    </SettingsPageFrame>
  );
}
