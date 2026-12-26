import { lazy, Suspense } from 'react';
import { useAtom } from 'jotai';
import type { DesktopBridge, DesktopProfilesBridge } from '../lib/desktopBridge';
import { ScreenSizeProvider, useScreenSize } from '../lib/hooks/useScreenSize';
import { desktopProfilesModalAtom } from './desktopProfilesModal';

const ProfilesDialog = lazy(() => import('./ProfilesDialog'));

export default function ProfilesHost({
  bridge,
  profiles,
}: {
  bridge: DesktopBridge;
  profiles: DesktopProfilesBridge;
}) {
  const screenSize = useScreenSize();
  const [modal, setModal] = useAtom(desktopProfilesModalAtom);
  if (!modal) return null;
  return (
    <ScreenSizeProvider value={screenSize}>
      <Suspense fallback={null}>
        <ProfilesDialog
          bridge={bridge}
          profiles={profiles}
          opener={modal.opener}
          initialId={modal.initialId}
          onClose={() => setModal(null)}
        />
      </Suspense>
    </ScreenSizeProvider>
  );
}
