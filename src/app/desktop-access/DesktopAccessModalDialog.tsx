import { useCallback, useMemo, useState } from 'react';
import classNames from 'classnames';
import { useAtomValue, useSetAtom } from 'jotai';
import { useAuthenticatedAction } from '../account/uia/useAuthenticatedAction';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { Modal500 } from '../ui/Modal500';
import { activeDesktopAccountKey } from './desktopAccessController';
import {
  extractAgentName,
  resolveMemberDisplayName,
  roomDesktopAgentCandidates,
} from './desktopAccessHelpers';
import {
  DesktopAccessModalContent,
  type DesktopAccessModalContentProps,
} from './DesktopAccessModalContent';
import * as css from './desktopAccess.css';

/** Mounts `DesktopAccessModalContent` inside `Modal500` whenever `desktopAccessModalAtom` is set. */
export function DesktopAccessModalDialog() {
  const request = useAtomValue(desktopAccessModalAtom);
  const setRequest = useSetAtom(desktopAccessModalAtom);
  const mx = useMatrixClient();
  const { run: runUia, prompt: uiaPrompt } = useAuthenticatedAction();
  const [limitsKey, setLimitsKey] = useState<string | null>(null);

  const modalKey = request ? JSON.stringify([activeDesktopAccountKey(mx), request]) : '';
  const limitsOpen = limitsKey === modalKey;
  const onLimitsOpenChange = useCallback(
    (open: boolean) => setLimitsKey(open ? modalKey : null),
    [modalKey]
  );

  const candidates = useMemo<Pick<DesktopAccessModalContentProps, 'agent' | 'members'>>(() => {
    if (!request) return {};
    const room = request.roomId ? mx.getRoom(request.roomId) : null;
    if (request.agentUserId) {
      const agentName = request.agentName ?? extractAgentName(request.agentUserId);
      const roomMember =
        room?.getMember?.(request.agentUserId) ??
        room?.getJoinedMembers?.().find((member) => member.userId === request.agentUserId);
      const userDisplayName = mx.getUser?.(request.agentUserId)?.displayName?.trim();
      const displayName =
        (roomMember ? resolveMemberDisplayName(roomMember, agentName) : undefined) ??
        (userDisplayName && userDisplayName !== request.agentUserId
          ? userDisplayName
          : undefined) ??
        agentName;
      return { agent: { userId: request.agentUserId, agentName, displayName } };
    }
    return {
      members: roomDesktopAgentCandidates(
        room?.getJoinedMembers() ?? [],
        mx.getUserId() ?? undefined
      ),
    };
  }, [mx, request]);

  if (!request) return uiaPrompt;

  const close = () => setRequest(null);

  return (
    <>
      <Modal500
        requestClose={close}
        fitContent
        focusDialog
        narrow={!limitsOpen}
        className={classNames(css.ModalDialog, limitsOpen && css.ModalDialogLimits)}
      >
        <DesktopAccessModalContent
          key={modalKey}
          mx={mx}
          {...candidates}
          resumeControllerKey={request.resumeControllerKey}
          runUia={runUia}
          onClose={close}
          onLimitsOpenChange={onLimitsOpenChange}
        />
      </Modal500>
      {uiaPrompt}
    </>
  );
}
