import { ReactNode, RefObject, createContext, useContext, useId } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { DialogCloseButton } from '../DialogChrome';
import { Page, PageContent, PageHeader } from '../page/Page';
import { PageScroll } from '../page/PageScroll';
import { PhoneBackButton } from '../page/PhoneBackButton';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';

import { SettingScopeLabel } from './SettingScopeLabel';
import {
  GlobalSettingsBody,
  GlobalSettingsContent,
  GlobalSettingsHeader,
  GlobalSettingsPhoneHeader,
  SettingsClose,
  SettingsPageHeading,
  SettingsPageIntro,
} from './frame.css';

/** The root label is present only in global Settings, including its image pack subview. */
export const SettingsBreadcrumbRoot = createContext<{ label: string; id: string } | undefined>(
  undefined
);

type SettingsPageFrameProps = {
  title: string;
  requestClose: () => void;
  children: ReactNode;
  /** Registry id of a setting whose scope applies to the entire global page. */
  scopeId?: string;
  /** The scrolling viewport, for pages with a virtual list. */
  scrollRef?: RefObject<HTMLDivElement | null>;
};

/** What the settings dialog hands each of its pages. */
export type SettingsPageProps = Pick<SettingsPageFrameProps, 'requestClose'>;

type FrameHeaderProps = Pick<SettingsPageFrameProps, 'title' | 'requestClose'> & {
  global: boolean;
  phone: boolean;
  titleId: string;
};

// Keep the compact Room and Space Settings frame aligned to its paired bars and row text.
const COLUMN_WIDTH = '42.5rem';
const COLUMN_PADDING = '1.25rem';
const TEXT_EDGE = `calc(${COLUMN_PADDING} + 1rem)`;
const HEADER_STYLE = {
  height: 'var(--mr-settings-bar-height, 3rem)',
  // The column's start in the pane, at least its padding, then the headings' inset.
  paddingInlineStart: `max(${TEXT_EDGE}, calc((100% - ${COLUMN_WIDTH}) / 2 + ${TEXT_EDGE}))`,
  paddingInlineEnd: '0.75rem',
};
const CLOSE_STYLE = { width: '2rem', height: '2rem' };
// On phones the breadcrumb keeps clear of the back button's focus ring, which shows as the page
// opens.
const PHONE_HEADER_STYLE = { gap: '0.5rem' };
const CONTENT_COLUMN = {
  width: '100%',
  maxWidth: COLUMN_WIDTH,
  marginInline: 'auto',
  paddingTop: '1.5rem',
  paddingInline: COLUMN_PADDING,
};
const TRAIL_STYLE = { minWidth: 0 };
const ROOT_STYLE = { flexShrink: 0 };
const PAGE_NAME_STYLE = { fontWeight: 500 };

/**
 * "Settings / Appearance": the dialog's title, quiet, then the page; pages with a title bar of
 * their own (an emoji pack) show it too.
 */
export function SettingsBreadcrumb({
  title,
  heading = true,
  titleId,
}: {
  title: string;
  heading?: boolean;
  titleId?: string;
}) {
  const root = useContext(SettingsBreadcrumbRoot);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return (
    <Box grow="Yes" alignItems="Center" gap="200" style={TRAIL_STYLE}>
      {root && (
        <>
          <Text
            as="span"
            id={phone ? root.id : undefined}
            data-dialog-title={phone ? '' : undefined}
            size="T300"
            priority="300"
            style={ROOT_STYLE}
          >
            {root.label}
          </Text>
          <Icon size="50" src={Icons.ChevronRight} data-directional aria-hidden />
        </>
      )}
      <Text
        as={root && heading ? 'h1' : 'span'}
        id={titleId}
        data-settings-page-name=""
        size="T300"
        truncate
        style={PAGE_NAME_STYLE}
      >
        {title}
      </Text>
    </Box>
  );
}

/**
 * On phones a page covers the menu, so its title bar leads with the back chevron of the app's
 * other phone pages (the dialog's own close stays on the menu); wider screens show the menu
 * beside the page and close the dialog from the page.
 */
function FrameHeader({ title, requestClose, global, phone, titleId }: FrameHeaderProps) {
  const { t } = useTranslation();

  if (phone) {
    return (
      <PageHeader
        balance
        className={global ? GlobalSettingsPhoneHeader : undefined}
        style={PHONE_HEADER_STYLE}
      >
        <PhoneBackButton onBack={requestClose} />
        <SettingsBreadcrumb title={title} titleId={titleId} />
      </PageHeader>
    );
  }

  return (
    <PageHeader
      className={global ? GlobalSettingsHeader : undefined}
      style={global ? undefined : HEADER_STYLE}
    >
      <SettingsBreadcrumb title={title} heading={false} />
      <DialogCloseButton
        label={t('featureUi.settings.emojisStickers.globalPacks.close')}
        onClick={requestClose}
        iconSize="100"
        className={global ? SettingsClose : undefined}
        style={global ? undefined : CLOSE_STYLE}
      />
    </PageHeader>
  );
}

/** A title bar with the page's place in the dialog over the scrolling settings content. */
export function SettingsPageFrame({
  title,
  requestClose,
  children,
  scrollRef,
  scopeId,
}: SettingsPageFrameProps) {
  const global = !!useContext(SettingsBreadcrumbRoot);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const titleId = useId();
  const scopeLabelId = scopeId && global ? `${titleId}-scope` : undefined;

  return (
    <Page>
      <PageScroll
        scrollRef={scrollRef}
        header={
          <FrameHeader
            title={title}
            requestClose={requestClose}
            global={global}
            phone={phone}
            titleId={titleId}
          />
        }
      >
        <PageContent
          data-settings-page={global ? 'global' : ''}
          className={global ? GlobalSettingsContent : undefined}
          style={global ? undefined : CONTENT_COLUMN}
        >
          <Box
            direction="Column"
            className={global ? GlobalSettingsBody : undefined}
            gap="700"
            role={scopeLabelId ? 'group' : undefined}
            aria-labelledby={scopeLabelId ? titleId : undefined}
            aria-describedby={scopeLabelId}
          >
            {global && (!phone || scopeId) && (
              <Box direction="Column" gap="200" className={SettingsPageIntro}>
                {!phone && (
                  <Text as="h1" id={titleId} className={SettingsPageHeading}>
                    {title}
                  </Text>
                )}
                {scopeId && <SettingScopeLabel id={scopeId} labelId={scopeLabelId} />}
              </Box>
            )}
            {children}
          </Box>
        </PageContent>
      </PageScroll>
    </Page>
  );
}
