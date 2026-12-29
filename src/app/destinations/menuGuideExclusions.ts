/** Menu labels that do not need guide text, including forwarding and runtime labels. */
export const NO_MENU_GUIDE: Readonly<Record<string, string>> = {
  '/ban': 'Shorthand for Ban on the room profile card.',
  '/ignore': 'Shorthand for Block User on the room profile card.',
  '/invite': 'Shorthand for the room invite flow already documented.',
  '/join': 'Shorthand for the room address flow already documented.',
  '/kick': 'Shorthand for Kick on the room profile card.',
  '/leave': 'Shorthand for the documented Leave room action.',
  '/me': 'Composer autocomplete explains this emote format.',
  '/notice': 'Composer autocomplete explains this notice format.',
  '/plain': 'Composer autocomplete explains this unformatted send.',
  '/startdm': 'Shorthand for the direct-message flow already documented.',
  '/unban': 'Shorthand for Unban on the room profile card.',
  '/unignore': 'Shorthand for Unblock User on the room profile card.',
  'bug-reports/MessageBugReportItem.tsx: phaseKeys[phase]':
    'The bug report guide covers report and download; other branches show progress or failure.',
  'composer.attachAppLogs': 'Developer-only attachment for diagnostics.',
  'composer.emoji': 'Phone overflow button for the same composer emoji picker.',
  'composer.formatting': 'Phone overflow toggle for the formatting toolbar.',
  'composer.midTurn.defaultChoice': 'Adds a default marker to a documented send mode.',
  'composer/ComposerActionsMenu.tsx: voiceAction.label':
    'RoomInput supplies the microphone label covered by the voice guide.',
  'composer/ComposerMenuButton.tsx: label': 'Radio row forwards a picker option from its caller.',
  'composer/ComposerSendButton.tsx: choice.label':
    'Shared MID_TURN_CHOICES labels are covered by the stop-or-steer guide.',
  'featureUi.lobby.hierarchyItemMenu.settings':
    'Opens the same settings as the child room or space.',
  'featureUi.lobby.lobbyHeader.spaceSettings': 'Direct link to settings for the current space.',
  'featureUi.macApp.menu': 'Opens Mac app controls, not a task itself.',
  'featureUi.room.pendingJoinRequests.accessibleLabel':
    'Adds a pending-request count to the member button.',
  'featureUi.subRooms.takeOff':
    'Interpolates the parent name; the space-contents guide describes the removal entry and confirmation.',
  'messages/MessageInspectionActions.tsx: label':
    'MenuDialogItem forwards labels from the two inspected call sites.',
  'messages/agent-run/SteeredSeam.tsx: choice.label':
    'Shared MID_TURN_CHOICES labels are covered by the stop-or-steer guide.',
  'messages/viewers/ImageViewerControls.tsx: label':
    'Iterates preset image zoom choices, not a separate workflow.',
  'messages/viewers/ImageViewerControls.tsx: stepLabel(delta)':
    'Picks the zoom-in or zoom-out label from the zoom step.',
  'mindroomUi.calls.agentCallHeaderButton.callAgent':
    'Voice-call guide explains this label with a runtime agent name.',
  'mindroomUi.messages.messageCopyActions.copyTextLoading':
    'Disabled loading label for the documented Copy Text action.',
  'mindroomUi.messages.messageInspectionActions.viewSource': 'Developer-only event JSON viewer.',
  'mindroomUi.messages.mindroomMessageControls.downloadOriginal':
    'Developer-only raw attachment behind a long message.',
  'mindroomUi.messages.mindroomMessageControls.retryDownloadOriginal':
    'Retry state of the developer download.',
  'mindroomUi.subagents.hide': 'Closes the same sub-agent panel the background-jobs guide opens.',
  'mindroomUi.subagents.withCount': 'Adds a live count to the documented sub-agent toggle.',
  'mindroomUi.threads.mindroomRoomViewHeader.hideCanvas': 'Reverses the documented canvas toggle.',
  'mindroomUi.threads.mindroomRoomViewHeader.hideMembers': 'Closes the members panel.',
  'room/RoomActionsMenu.tsx: label':
    'Plugin-contributed room action label, not known at build time.',
  'room/RoomViewHeader.tsx: label':
    'Plugin labels or forwarded labels from the checked header actions.',
  'room/roomHeaderActions.tsx: label': 'HeaderActionEntry forwards labels from RoomViewHeader.',
  'roomSchedules.openLabel':
    'Counted form of the schedules label used in the scheduled-tasks guide.',
  'roomTriggers.openActiveLabel': 'Counted form of the trigger label in the room-triggers guide.',
  'roomTriggers.openOffLabel': 'Counted form of the trigger label when all triggers are off.',
  'sharedUi.imageViewer.fit': 'Resets image zoom to fit the window.',
  'sharedUi.userChips.copyServer': 'Copies the server name shown on the profile card.',
  'sharedUi.userChips.openInBrowser': 'Opens the website of the server on the profile card.',
  'sharedUi.space.overview': 'Direct link back to the space overview.',
  'shell/HomeAsk.tsx: face.label': 'Picker option reflects a person, agent, or conversation.',
  'sidebar/home/HiddenRailPages.tsx: <MenuEntry {...props} />':
    'HiddenPageEntry spreads a navigation row already backed by destinations.',
  'sidebar/rail/RailVisibilityMenu.tsx: label':
    'Forwards the name of a built-in rail button or a plugin tab.',
  'spaces/lobby/HierarchyItemMenu.tsx: action.label':
    'Forwards the checked hierarchy action objects in this file.',
  'spaces/lobby/LobbyHeader.tsx: action.label':
    'Forwards the checked lobby action objects in this file.',
  'thread.hideDetails': 'Closes the thread details panel.',
  'threadActions.failed': 'Retry label after a copy action fails.',
  'threadActions.open': 'Same as opening the thread by clicking its card.',
  'threadFork.openInOriginalThread':
    'Direct navigation from a fork’s copied context to its original thread.',
  'threads/ThreadActionsMenuContent.tsx: item.label': 'Forwards the checked thread action objects.',
  'threads/all/ComposerDestinationBar.tsx: item.badgeLabel':
    'Room or thread name supplied at runtime.',
  'featureUi.personalStatus.ends': 'Shows the saved status end time; it is not a separate action.',
  'mindroomUi.messages.mindroomRoomPinMenu.jumpToMessageFrom':
    'Accessible name with the sender for opening a pinned message.',
  'mindroomUi.models.modelPicker.levelIsDefault':
    'Accessible text marking the default effort level.',
  'mindroomUi.models.modelPicker.effortFor':
    'Model-specific accessible name for the documented Effort control.',
  'sharedUi.clientRoot.logout': 'Recovery-only sign-out row shown when startup fails.',
  'sharedUi.clientRoot.removeAccount':
    'Recovery-only local account removal shown when startup fails.',
  'recentThreads.openedAt': 'Accessible timestamp for when a recent room or thread was opened.',
  'featureUi.roomOrder.matchSpace': 'Includes the parent’s current sort order in the reset choice.',
  'sidebar/room-nav/RoomSortMenuContent.tsx: item.labelKey':
    'Reads the three SORT_MODES labels listed in sort-room-list.',
  'spaces/SpaceOpeningPageMenu.tsx: LABELS[page]':
    'Reads the three opening-page choices listed in sort-room-list.',
  'sharedUi.kit.clear': 'Clears the selection in a shared picker, with no feature-specific action.',
  'threads/fork/ThreadForksChip.tsx: useThreadTitle(room, fork.threadId, undefined, undefined)':
    'Fork link is labeled with its runtime thread title.',
};
