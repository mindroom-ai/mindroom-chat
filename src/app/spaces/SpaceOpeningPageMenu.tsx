import { useAtom } from 'jotai';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { createSessionId } from '../matrix/session/sessions';
import { getSpaceOpeningPagesAtom, type SpaceOpeningPage } from '../preferences/spaceOpeningPage';
import { CollapsibleMenuChoices, MenuRadioItem } from '../ui/CollapsibleMenuChoices';

const LABELS = {
  resume: 'featureUi.spaceNav.resumeOpeningPage',
  threads: 'home.recent.allThreads',
  overview: 'featureUi.spaceNav.overview',
} as const;
const CHOICES: readonly SpaceOpeningPage[] = ['resume', 'threads', 'overview'];

/** A personal preference, changed in place without navigating. */
export function SpaceOpeningPageMenu({
  spaceId,
  ...disclosure
}: { spaceId: string } & Pick<
  ComponentProps<typeof CollapsibleMenuChoices>,
  'icon' | 'directional' | 'expanded' | 'onExpandedChange'
>) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const [pages, choosePage] = useAtom(
    getSpaceOpeningPagesAtom(createSessionId(client.getHomeserverUrl(), client.getSafeUserId()))
  );
  const current = pages.get(spaceId) ?? 'resume';
  return (
    <CollapsibleMenuChoices
      {...disclosure}
      label={t('featureUi.spaceNav.openingPage')}
      value={t(LABELS[current])}
    >
      {CHOICES.map((page) => (
        <MenuRadioItem
          key={page}
          label={t(LABELS[page])}
          checked={page === current}
          onSelect={() => choosePage(spaceId, page)}
        />
      ))}
    </CollapsibleMenuChoices>
  );
}
