import type { ParseKeys } from 'i18next';
import { SHORTCUT_IDS, SHORTCUTS, type ShortcutId } from '../shortcuts/shortcuts';
import { TOUR_STEP_IDS, type TourStepId } from './destinationDefinitions';
import type { DestinationParams } from './destinationUrl';

type Translate = (key: ParseKeys) => string;

const link = (destination: string, title: string, params: DestinationParams = {}) => ({
  title,
  destination,
  params,
});
type GuideLink = ReturnType<typeof link>;
type Guide = {
  id: string;
  question: string;
  answer: string;
  keywords: string[];
  links: GuideLink[];
};

export function agentGuides(t: Translate, keys: (id: ShortcutId) => string): Guide[] {
  const roomMenu = `room menu (${t('mindroomUi.threads.mindroomRoomViewHeader.moreOptions')}, ⋯)`;
  const guide = (
    id: string,
    question: string,
    answer: string,
    keywords: string[],
    ...links: GuideLink[]
  ): Guide => ({ id, question, answer, keywords, links });

  const tour: Record<
    TourStepId,
    [id: string, question: string, keywords: string[], extra?: string]
  > = {
    conversation: [
      'what-is-a-thread',
      'What is a thread?',
      ['conversation type', 'basics', 'organize'],
    ],
    start: ['start-thread', 'How do I start a new thread?', ['compose', 'create', 'topic']],
    reply: ['reply-in-thread', 'How do I reply in a thread?', ['respond', 'continue']],
    title: ['thread-titles', 'How do thread titles work?', ['rename', 'heading']],
    order: ['thread-order', 'Why did a thread move to the top?', ['reorder', 'sort']],
    states: ['thread-states', 'What do the marks on a thread card mean?', ['badge', 'indicator']],
    resolve: [
      'resolve-thread',
      'How do I resolve a thread, and what is the shortcut?',
      ['finish', 'close', 'complete'],
      `With nothing typed in the composer, use ${keys('resolveThread')} in the open thread when resolving is available.`,
    ],
    filters: [
      'reopen-thread',
      'How do I find a resolved thread and get it back?',
      ['accident', 'restore', 'disappeared'],
      `Click ${t('sharedUi.imageTile.undo')} while the notice is up, or use ${t('threadActions.more')} (⋯) → ${t('threadActions.reopen')} on the resolved card.`,
    ],
    snooze: [
      'snooze-thread',
      'Can I hide a thread until tomorrow morning?',
      ['later', 'postpone', 'wake'],
      `On a thread you can change that is neither pinned nor resolved, choose ${t('threadSnooze.tomorrow')}.`,
    ],
    pinAndTag: [
      'pin-and-tag-thread',
      'How do I pin or tag a thread?',
      ['label', 'categorize', 'prioritize'],
    ],
    views: [
      'compact-view',
      'What does the Compact view switch do?',
      ['layout', 'toggle', 'timeline'],
    ],
    activity: ['activity', 'What does Activity show?', ['notifications', 'updates', 'inbox']],
  };
  const tourGuides = TOUR_STEP_IDS.map((step) => {
    const [id, question, keywords, extra] = tour[step];
    const text =
      step === 'states'
        ? (['streaming', 'unread', 'resolved', 'snoozed'] as const)
            .map((state) => `${t(`thread.status.${state}`)}: ${t(`tour.steps.states.${state}`)}`)
            .join(' ')
        : t(`tour.steps.${step}.text`);
    return guide(
      id,
      question,
      extra ? `${text} ${extra}` : text,
      keywords,
      link('dialog/tour', t('tour.help.showHow'), { level: 'full', step })
    );
  });
  const shortcutGuides = [...new Set(SHORTCUT_IDS.map((id) => SHORTCUTS[id].group))].map((group) =>
    guide(
      `shortcuts-${group}`,
      `What are the keyboard shortcuts for ${t(`shortcuts.groups.${group}`)}?`,
      `${SHORTCUT_IDS.filter((id) => SHORTCUTS[id].group === group)
        .map(
          (id) =>
            `${t(SHORTCUTS[id].labelKey)}: ${keys(id)}${SHORTCUTS[id].browserKey ? ' (native app only)' : ''}`
        )
        .join('; ')}.`,
      ['keybind', 'hotkey', 'keypress'],
      link('dialog/shortcuts', t('shortcuts.help.title'))
    )
  );

  return [
    ...tourGuides,
    ...shortcutGuides,
    guide(
      'fork-thread',
      'How do I branch a thread from an earlier message?',
      `In an open thread use ${t('threadActions.more')} (⋯) → ${t('threadFork.forkThread')} to branch from the latest message, or use ${t('mindroomUi.messages.mindroomMessage.moreOptions')} (⋯) → ${t('threadFork.forkFromHere')} on a sent message in that thread. If offered, either option opens a draft; send the first message to create a separate thread without changing the original.`,
      ['split', 'alternate', 'copy', 'direction']
    ),
    guide(
      'archive-room',
      'How do I hide a room without leaving and bring it back?',
      `Choose ${t('archivedRooms.archive')} in the ${roomMenu}. Go to ${t('settings.title')} → ${t('archivedRooms.title')} and choose ${t('archivedRooms.restore')} beside the room to bring it back.`,
      ['unarchive', 'remove', 'undo'],
      link('settings/archived-rooms', t('archivedRooms.title'))
    ),
    guide(
      'jump-to-date',
      'How do I jump to messages on a certain date?',
      `Open the ${roomMenu}, select ${t('featureUi.room.jumpToTime.jumpToTime')}, choose the date and time, and press ${t('featureUi.room.jumpToTime.openTimeline')}.`,
      ['calendar', 'history', 'older'],
      link('room/dialog/jump-to-time', t('featureUi.room.jumpToTime.jumpToTime'))
    ),
    guide(
      'thread-model',
      'How do I use another model in just one thread instead of changing the room default?',
      `In an agent thread that offers model selection, open ${t('mindroomUi.models.modelPicker.chooseModel')}, the provider icon next to the composer, and pick a model there. To change the room default instead, use ${t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')} → ${t('featureUi.roomSettings.navigation.mindroom')} → ${t('featureUi.roomSettings.mindroom.model.label')} if you can edit room settings.`,
      ['switch', 'override', 'reasoning'],
      link('room/settings/mindroom', t('featureUi.roomSettings.navigation.mindroom'), {
        setting: 'model',
      })
    ),
    guide(
      'reply-cost',
      'Where can I see what a reply cost, its model, and its tokens?',
      `Open ${t('mindroomUi.messages.mindroomMessageControls.replyDetails')} in the reply’s toolbar or its ${t('mindroomUi.messages.mindroomMessage.moreOptions')} (⋯) menu. This appears when the reply has run details; costs and token counts are only shown when available.`,
      ['price', 'spend', 'usage', 'billing']
    ),
    guide(
      'show-tool-calls',
      'How do I show or hide tool calls in one thread, one room, or everywhere?',
      `In a room with a MindRoom agent, toggle ${t('mindroomUi.messages.showToolCalls')} in the ${roomMenu} for that room or in the open thread’s ${t('threadActions.more')} (⋯) for just that thread. Set the app-wide default in ${t('settings.title')} → ${t('featureUi.settings.menu.pages.agentsServers')} → ${t('mindroomUi.messages.showToolCalls')}; a thread choice overrides the room, and a room choice overrides that default.`,
      ['logs', 'verbose', 'activity'],
      link('settings/mindroom', t('mindroomUi.messages.showToolCalls'), {
        setting: 'showToolCalls',
      })
    ),
    guide(
      'stop-or-steer-reply',
      'How do I stop a reply, and what happens if I send while the agent is replying?',
      `Press ${t('mindroomUi.messages.stopReply.label')} when it appears on the reply. While an agent is replying in a thread, hold ${t('composer.sendMessage')} to choose ${t('composer.midTurn.steer')} (interrupt and continue with this message), ${t('composer.midTurn.queue')} (wait for the reply), or ${t('composer.midTurn.auto')} (let the agent decide). A normal send uses ${t('composer.midTurn.settingTitle')} in ${t('settings.title')} → ${t('featureUi.settings.menu.pages.agentsServers')}.`,
      ['abort', 'cancel', 'follow-up'],
      link('settings/mindroom', t('composer.midTurn.settingTitle'), { setting: 'midTurnSend' })
    ),
    guide(
      'tool-approvals',
      'How do I approve a tool call, auto-approve for a time, or stop auto-approval?',
      `Open the request in the thread or in ${t('activity.title')} to review the call and choose ${t('mindroomUi.messages.approvalDecisionControls.approve')} (or ${t('mindroomUi.messages.approvalDecisionControls.approveOnce')} if shown) or ${t('mindroomUi.messages.approvalDecisionControls.deny')}. If ${t('mindroomUi.messages.threadApprovalControls.autoApproveFor')} is offered, choose a duration; use ${t('mindroomUi.messages.approvalGrantStatus.stopAutoApproval')} on your active approval to end it early.`,
      ['permission', 'consent', 'revoke'],
      link('page/activity', t('activity.title'))
    ),
    guide(
      'save-or-remind-message',
      'How do I save a message for later or set a reminder?',
      `On a sent message, open ${t('mindroomUi.messages.mindroomMessage.moreOptions')} (⋯) and choose ${t('featureUi.savedMessages.save')} or, if reminders are available, ${t('featureUi.reminders.create')} and pick a time. Find them in ${t('activity.title')} under ${t('featureUi.savedMessages.tab')} or ${t('featureUi.reminders.tab')}.`,
      ['bookmark', 'nudge', 'remember'],
      link('page/activity', t('featureUi.savedMessages.tab'), { tab: 'saved' }),
      link('page/activity', t('featureUi.reminders.tab'), { tab: 'reminders' })
    ),
    guide(
      'scheduled-tasks',
      'Can I schedule a message to send automatically tomorrow at 9?',
      `Chat cannot send your own draft later. Ask an agent to schedule a task for that time instead; an agent runs it, not your Chat composer. In a room with a MindRoom agent, open ${t('roomSchedules.title')} from the room header or ${roomMenu} to see scheduled tasks.`,
      ['send later', 'recurring', 'reminder', 'delay'],
      link('room/dialog/schedules', t('roomSchedules.title'))
    ),
    guide(
      'room-triggers',
      'How do I see or switch off triggers for an agent?',
      `In a room that has triggers, open ${t('roomTriggers.title')} from the room header or ${roomMenu}. Expand a trigger to see what it runs; if you can manage it, use ${t('roomTriggers.disable')} or ${t('roomTriggers.enable')}.`,
      ['automation', 'event', 'webhook'],
      link('room/dialog/triggers', t('roomTriggers.title'))
    ),
    guide(
      'edit-delete-message',
      'How do I edit or delete a message?',
      `Open the message’s ${t('mindroomUi.messages.mindroomMessage.moreOptions')} (⋯) and choose ${t('mindroomUi.messages.mindroomMessage.editMessage')} on your own editable message. Choose ${t('mindroomUi.messages.messageModerationActions.delete')} when you are allowed to remove the message, and confirm.`,
      ['correct', 'typo', 'redact']
    ),
    guide(
      'pin-message',
      'What is the difference between pinning a message and pinning a thread?',
      `If you have permission, choose ${t('mindroomUi.messages.messageModerationActions.pinMessage')} in the message’s ${t('mindroomUi.messages.mindroomMessage.moreOptions')} (⋯) to add it to ${t('mindroomUi.messages.mindroomRoomPinMenu.pinnedMessages')} in the room header or ${roomMenu}. ${t('threadNav.pin')} in ${t('threadActions.more')} (⋯) instead keeps the whole thread at the top.`,
      ['stick', 'bookmark', 'highlight'],
      link('room/dialog/pins', t('mindroomUi.messages.mindroomRoomPinMenu.pinnedMessages'))
    ),
    guide(
      'message-search',
      'How do I search messages? Does it work in encrypted rooms?',
      `Choose ${t('nav.messageSearch')} in the ${roomMenu}, or press ${keys('messageSearch')} to search across rooms. Message search skips encrypted rooms.`,
      ['find', 'lookup', 'history', 'private'],
      link('page/search', t('nav.messageSearch'))
    ),
    guide(
      'command-palette',
      'How do I open the command palette and what can it find?',
      `Press ${keys('palette')} or select the ${t('commandPalette.findAnything')} search field. Type a room or thread name, message text, a setting, or an action.`,
      ['launcher', 'global', 'jump'],
      link('dialog/command-palette', t('commandPalette.inputAria'))
    ),
    guide(
      'invite-to-room',
      'How do I invite a person or an agent to a room?',
      `If you have permission to invite, choose ${t('mindroomUi.threads.mindroomRoomViewHeader.invite')} in the ${roomMenu}. Search by name or Matrix ID, use ${t('sharedUi.inviteUserPrompt.filterPeople')} or ${t('sharedUi.inviteUserPrompt.filterAgents')} to narrow the list, and choose ${t('featureUi.room.membersDrawer.invite')} beside the result.`,
      ['add', 'coworker', 'bot', 'member'],
      link('room/dialog/invite', t('mindroomUi.threads.mindroomRoomViewHeader.invite'))
    ),
    guide(
      'room-notifications',
      'How do I mute a room or change notifications and keywords?',
      `Open the ${roomMenu}, choose ${t('mindroomUi.threads.mindroomRoomViewHeader.notifications')}, and pick ${t('sharedUi.roomNotificationSwitcher.option3')} or another mode. To get notifications for specific words, go to ${t('settings.title')} → ${t('settings.nav.notifications')} → ${t('featureUi.settings.notifications.keywordMessages.keywordMessages')} to add words that should notify you.`,
      ['silence', 'bell', 'alerts', 'push'],
      link('settings/notifications', t('settings.nav.notifications'), { setting: 'notifyKeywords' })
    ),
    guide(
      'ignore-thread',
      'How do I stop following a thread or make it show up again?',
      `Choose ${t('threadActions.ignore')} in ${t('threadActions.more')} (⋯) to hide the thread from your lists until you are mentioned or reply to it. To bring it back manually, open the thread and choose ${t('threadActions.unignore')}.`,
      ['silence', 'mute', 'follow', 'unfollow', 'unhide']
    ),
    guide(
      'voice-message',
      'How do I record a voice message?',
      `In a room or thread, use the microphone labeled ${t('composer.recordVoice')}, or look for it under the composer’s plus menu (${t('composer.moreActions')}). Allow microphone access if prompted, then use ${t('composer.sendMessage')} to send the recording.`,
      ['audio', 'mic', 'clip', 'spoken']
    ),
    guide(
      'voice-call',
      'How do I start a voice call?',
      `Use the phone icon in the room header when calling is supported: ${t('featureUi.calls.header.startCall')} starts a room call. With a voice-capable agent, the header instead offers to call the agent; use ${t('mindroomUi.calls.agentCallHeaderButton.chooseAgent')} if there are several to choose from.`,
      ['talk', 'ring', 'meeting']
    ),
    guide(
      'attach-files',
      'How do I attach files to a message?',
      `Choose ${t('composer.attach')} from the plus menu (${t('composer.moreActions')}) by the composer, or press the plus directly if it is labeled ${t('composer.attach')}. You can also drop files onto the conversation or paste them into the composer before sending.`,
      ['upload', 'image', 'document', 'attachment']
    ),
    guide(
      'connect-model-key-app',
      'How do I connect a model account, an API key, or an external app?',
      `Open ${t('settings.general.connections.sectionTitle')} from the sidebar, or use ${t('settings.general.connections.open')} in ${t('settings.title')} → ${t('featureUi.settings.menu.pages.agentsServers')}. On an available server, use the model-account section for sign-ins, the keys section for API keys, or the external-apps section for tool access.`,
      ['provider', 'credential', 'oauth', 'integration'],
      link('connections/overview', t('settings.general.connections.sectionTitle'))
    ),
    guide(
      'open-canvas',
      'Where can I find the canvases an agent made?',
      `When canvases are enabled and you have one to view, look for ${t('mindroomUi.canvases.title')} in the sidebar. In a conversation with a canvas, use ${t('mindroomUi.threads.mindroomRoomViewHeader.showCanvas')} or the ${t('mindroomUi.threads.mindroomRoomViewHeader.canvases')} chooser in the header or the ${roomMenu}.`,
      ['artifact', 'interactive', 'preview'],
      link('page/canvases', t('mindroomUi.canvases.title'))
    ),
    guide(
      'computer-panel',
      'Where can I watch an agent use its computer?',
      `In a room with a computer-enabled agent, choose ${t('mindroomUi.threads.mindroomRoomViewHeader.showComputer')} in the ${roomMenu}, or use the monitor button in the header if it is already there.`,
      ['screen', 'desktop', 'remote'],
      link('room/panel/computer', t('mindroomUi.threads.mindroomRoomViewHeader.showComputer'))
    ),
    guide(
      'background-jobs',
      'Where are sub-agents and background jobs, and how do I stop them?',
      `Use ${t('mindroomUi.subagents.show')} in the header or ${roomMenu} when sub-agent runs are present. If you can stop a running job, use its square stop button in the job bar or list (${t('mindroomUi.backgroundJobs.stopTask')}), or ${t('mindroomUi.backgroundJobs.stopAll')} in the bar when offered; stopping a reply does not stop its separate jobs.`,
      ['worker', 'delegate', 'cancel'],
      link('room/panel/subagents', t('mindroomUi.subagents.show'))
    ),
    guide(
      'give-mac-access',
      'How do I give an agent access to my Mac?',
      `With a supported Mac and an eligible agent, use ${t('featureUi.desktopAccess.roomHeader.giveAccess')} in the room header or ${roomMenu}, or ${t('featureUi.desktopAccess.roomHeader.manageAccess')} if access is already active. In the Mac app, choose the agent, then ${t('featureUi.desktopAccess.actions.chooseLimits')} to set limits or ${t('featureUi.desktopAccess.actions.allowFullAccess')} to allow full access.`,
      ['pair', 'control', 'permissions', 'local computer'],
      link('dialog/desktop-access', t('featureUi.desktopAccess.roomHeader.giveAccess'))
    ),
    guide(
      'create-room-or-space',
      'How do I create a room, a sub-room, or a space?',
      `Open the command palette with ${keys('palette')} and choose ${t('commandPalette.actions.createRoom')} or ${t('commandPalette.actions.createSpace')} if offered. In a room that supports sub-rooms, open its menu (⋯) and choose ${t('featureUi.subRooms.newSubRoom')} if you have permission.`,
      ['new chat', 'group', 'organization', 'nested'],
      link('dialog/create-room', t('nav.createRoom')),
      link('dialog/create-space', t('nav.createSpace')),
      link('room/dialog/new-sub-room', t('featureUi.subRooms.newSubRoom'))
    ),
    guide(
      'sidebar-buttons',
      'How do I choose which buttons show in the sidebar?',
      `Open ${t('settings.title')} → ${t('featureUi.settings.sidebar.title')} and toggle the buttons you want to see. On desktop you can also open a sidebar button’s context menu and use ${t('mindroomUi.sidebar.visibilityMenu.showInSidebar')}.`,
      ['rail', 'customize', 'layout', 'navigation'],
      link('settings/sidebar', t('featureUi.settings.sidebar.title'))
    ),
    guide(
      'back-up-encryption-keys',
      'How do I back up my encryption keys?',
      `Go to ${t('settings.title')} → ${t('featureUi.settings.menu.pages.privacy')} → ${t('sharedUi.backupRestore.encryptionBackup')} to check the server backup; select ${t('sharedUi.recoveryPassword.turnOnBackup')} if offered on your verified session. For a password-protected file, use ${t('featureUi.settings.devices.localBackup.exportMessagesData')} on that same page.`,
      ['recovery', 'restore', 'device', 'encrypted history'],
      link('settings/privacy', t('sharedUi.backupRestore.encryptionBackup'), {
        setting: 'keyBackup',
      })
    ),
    guide(
      'report-a-bug',
      'How do I report a problem with a message or a reply?',
      `In the message’s ${t('mindroomUi.messages.mindroomMessage.moreOptions')} (⋯), choose ${t('mindroomUi.messages.bugReport.report')} if your server accepts bug reports. Otherwise, when developer tools are on, ${t('mindroomUi.messages.bugReport.download')} saves a local report instead.`,
      ['broken', 'feedback', 'error', 'diagnostics']
    ),
    guide(
      'app-language',
      'How do I change the app language or turn on automatic translation of messages?',
      `Go to ${t('settings.title')} → ${t('featureUi.settings.menu.pages.language')} → ${t('settings.general.language.appLanguage')}. ${t('settings.general.language.appLanguageDescription')}`,
      ['locale', 'international', 'localized'],
      link('settings/language', t('settings.general.language.appLanguage'), { setting: 'language' })
    ),
  ];
}

export const destinationDescriptions = (t: Translate): Readonly<Record<string, string>> => ({
  'connections/agents': 'See the agents and tools available from a connected server.',
  'connections/apps': 'Control access to your agents’ tools from external apps.',
  'connections/contacts':
    'Review contact requests and decide what contacts can ask your agents to do.',
  'connections/keys': 'Manage your API keys and their restrictions.',
  'connections/models': 'Manage personal model sign-ins and see their usage.',
  'connections/overview': t('mindroomUi.connectionsNav.description'),
  'dialog/command-palette': 'Find rooms, threads, messages, settings, and actions in one place.',
  'dialog/create-room': t('commandPalette.actions.createRoomDescription'),
  'dialog/create-space': t('commandPalette.actions.createSpaceDescription'),
  'dialog/desktop-access':
    'Pair a Mac with an eligible agent and manage what the agent can access.',
  'dialog/shortcuts': 'Look up the app’s keyboard shortcuts and see which keys do what.',
  'dialog/tour': t('tour.entries.settingsDescription'),
  'menu/help': 'Open the interface tour, individual walkthroughs, or the keyboard shortcuts.',
  'page/activity': t('commandPalette.actions.goActivityDescription'),
  'page/activity/invites': 'Review and answer pending room invites.',
  'page/audit': t('commandPalette.actions.goAgentActionsDescription'),
  'page/canvases': 'Browse and reopen interactive pages agents made for you.',
  'page/create-room': t('commandPalette.actions.createRoomDescription'),
  'page/direct': t('commandPalette.actions.goDirectDescription'),
  'page/direct-create': 'Find someone and open a direct conversation with them.',
  'page/explore': 'Browse public rooms and spaces you can join.',
  'page/explore/featured': 'See the public rooms and spaces featured by your server.',
  'page/home': t('commandPalette.actions.goHomeDescription'),
  'page/join-room': 'Join a room by its address.',
  'page/plugin/{pluginId}': 'Open a static page contributed by an enabled client plugin.',
  'page/search':
    'Search message text across rooms or in one room; encrypted rooms are not searchable.',
  'page/threads': 'Find and open threads from across your rooms.',
  'page/usage': 'See model token usage and costs when reported.',
  'room/dialog/invite': 'Find and invite people or agents to this room.',
  'room/dialog/jump-to-time': 'Go to a date and time in this room or thread.',
  'room/dialog/new-sub-room': 'Create a room linked beneath this room.',
  'room/dialog/pins': 'Read the messages pinned in this room and jump to them.',
  'room/dialog/schedules': 'See the tasks agents have scheduled for this room and when they run.',
  'room/dialog/triggers':
    'See which events launch agent tasks in this room and manage existing triggers.',
  'room/panel/canvas': 'View and interact with a canvas from this conversation.',
  'room/panel/computer': 'See the agent’s computer and interact with its screen where available.',
  'room/panel/members': 'See who is in the room and invite more members if allowed.',
  'room/panel/plugin/{pluginId}/{panelId}':
    'Open a side panel contributed by an enabled client plugin in a room.',
  'room/panel/subagents': 'See the sub-agents started in this conversation and follow their work.',
  'room/panel/workflow': 'See the steps of a workflow and inspect their progress and results.',
  'room/settings': 'Find this room’s details, members, permissions, and agent settings.',
  'room/settings/developer-tools': 'Inspect this room’s Matrix state and events.',
  'room/settings/emojis-stickers': 'Manage this room’s custom emoji and sticker packs.',
  'room/settings/general': 'Change the room’s name, picture, topic, and access rules.',
  'room/settings/members': 'See room members and manage invites or membership if permitted.',
  'room/settings/mindroom':
    'Set room-wide agent instructions, models, reply behavior, and thread titles.',
  'room/settings/permissions': 'Manage the roles and permissions of people in this room.',
  settings: t('commandPalette.actions.openSettingsDescription'),
  'settings/about': 'See version, update, support, and license information.',
  'settings/account': 'Manage your profile and account details.',
  'settings/appearance': 'Change the theme, colors, and interface appearance.',
  'settings/apple-watch': t('featureUi.watch.description'),
  'settings/archived-rooms': t('archivedRooms.description'),
  'settings/chats':
    'Change typing, sending, and media preferences and manage custom emoji and stickers.',
  'settings/developer-tools': 'Turn on developer tools and find diagnostic options.',
  'settings/language':
    'Choose the interface language and time format; message content is not translated.',
  'settings/mindroom':
    'Set defaults for agent replies and tool calls, and find Connections and computer settings.',
  'settings/mindroom.local-mindroom': 'Set up and manage MindRoom running on this computer.',
  'settings/notifications':
    'Choose which messages and keywords notify you and how this device alerts you.',
  'settings/plugins': t('featureUi.settings.plugins.description'),
  'settings/privacy':
    'Manage device verification, encryption key backups, and privacy preferences.',
  'settings/server-accounts': 'Manage accounts on a server where you have admin access.',
  'settings/sidebar': 'Choose which navigation buttons appear in your sidebar.',
  'settings/storage': 'See and manage the data Chat keeps on this device for offline use.',
  'settings/thisMac': 'Manage access agents have to this Mac and its browser.',
});
