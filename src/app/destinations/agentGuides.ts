import type { ParseKeys } from 'i18next';
import {
  SHORTCUT_IDS,
  SHORTCUTS,
  type ShortcutGroup,
  type ShortcutId,
} from '../shortcuts/shortcuts';
import { TOUR_STEP_IDS, type TourStepId } from './destinationDefinitions';
import type { DestinationParams } from './destinationUrl';

type Translate = (key: ParseKeys) => string;

const stopReplyJobs = (t: Translate) =>
  `“${t('mindroomUi.messages.stopReply.label')}” can leave jobs running but denies their pending and future approvals.`;

export const agentGuideGroups = (t: Translate) =>
  [
    {
      id: 'navigation',
      title: 'Finding your way',
      summary: `“${t('commandPalette.findAnything')}” finds conversations, settings, and actions; ${t('activity.title')} surfaces mentions, replies, and requests.`,
    },
    {
      id: 'threads',
      title: 'Threads',
      summary: `“${t('thread.resolve')}” marks a thread done for the room; “${t('threadActions.ignore')}” hides it only for you until you reply or are mentioned. “${t('thread.snooze')}” defers only unpinned, unresolved threads. “${t('threadFork.forkThread')}” branches; “${t('threadActions.pinInRoom')}” keeps it atop the room’s list and pins its first message; “${t('threadActions.pinToMySidebar')}” is only for you; “${t('thread.keepOnSide')}” keeps it open beside another.`,
    },
    {
      id: 'messages',
      title: 'Messages',
      summary: `“${t('mindroomUi.messages.messageModerationActions.pinMessage')}” adds to room pins; “${t('featureUi.savedMessages.save')}” bookmarks privately; “${t('featureUi.reminders.create')}” nudges you later; manage it in ${t('activity.title')} → ${t('featureUi.reminders.tab')}.`,
    },
    {
      id: 'rooms-and-spaces',
      title: 'Rooms & spaces',
      summary: `Find “${t('mindroomUi.threads.mindroomRoomViewHeader.moreOptions')}” on a room’s sidebar row, its header, or its card in a space overview. “${t('archivedRooms.archive')}” hides a room without leaving; “${t('mindroomUi.threads.mindroomRoomViewHeader.leaveRoom')}” ends membership. In the room menu, ${t('mindroomUi.threads.mindroomRoomViewHeader.notifications')} → ${t('sharedUi.roomNotificationSwitcher.option3')} silences alerts.`,
    },
    {
      id: 'agent-replies',
      title: 'Agent replies & models',
      summary: `“${t('mindroomUi.models.modelPicker.chooseModel')}” in a thread leaves the room default unchanged. “${t('composer.midTurn.steer')}” redirects a reply; “${t('composer.midTurn.queue')}” sends after it. ${stopReplyJobs(t)}`,
    },
    {
      id: 'automation',
      title: 'Automation & background jobs',
      summary: `“${t('roomSchedules.title')}” run agents at set times; “${t('roomTriggers.title')}” react to events or checks. Message reminders only notify you.`,
    },
    {
      id: 'agent-tools',
      title: 'Agent tools & workspaces',
      summary: `Review tool approvals, open ${t('mindroomUi.canvases.title')}, watch the agent’s computer, or manage Mac access.`,
    },
    {
      id: 'connections',
      title: t('settings.general.connections.sectionTitle'),
      summary:
        'Model accounts: Codex sign-in. Agent Keys: API keys for agent command requests, not model access. Agents & tools: OAuth services for agents. External apps: share agent tools via MCP.',
    },
    {
      id: 'account-and-settings',
      title: 'Account & settings',
      summary: 'Manage Chat sign-ins, status, encryption backups, language, and appearance.',
    },
  ] as const;

type GuideGroupId = ReturnType<typeof agentGuideGroups>[number]['id'];

const link = (destination: string, title: string, params: DestinationParams = {}) => ({
  title,
  destination,
  params,
});
type GuideLink = ReturnType<typeof link>;
type Guide = {
  id: string;
  group: GuideGroupId;
  question: string;
  answer: string;
  keywords: string[];
  links: GuideLink[];
};

export function agentGuides(t: Translate, keys: (id: ShortcutId) => string): Guide[] {
  const roomMenu = `room menu (“${t('mindroomUi.threads.mindroomRoomViewHeader.moreOptions')}”, ⋮)`;
  const messageMenu = `“${t('mindroomUi.messages.mindroomMessage.moreOptions')}” (⋮)`;
  // Dots lie flat on a thread card and stand upright in an open thread.
  const threadMenu = `“${t('threadActions.more')}” (⋯ or ⋮)`;
  const hiddenThreads = `open “${t('home.recent.allThreads')}” in ${t('nav.home')}, or use Compact view in the room (with the filter icon in its header or ${roomMenu} if the filter bar is hidden). Then go to “${t('thread.filters.open')}” → “${t('threadFilter.visibility')}”`;
  const openConnections = `Open “${t('settings.general.connections.sectionTitle')}” from the sidebar or “${t('featureUi.homeNav.options')}” (⋮) in ${t('nav.home')}, or choose “${t('settings.general.connections.open')}” in ${t('settings.title')} → ${t('featureUi.settings.menu.pages.agentsServers')}`;
  const voiceButtonsTitle = t('featureUi.settings.voiceInputButtons.title');
  const voiceButtonsPath = `${t('settings.title')} → ${t('nav.chats')} → “${voiceButtonsTitle}”`;
  const voiceButtonsLink = link('settings/chats', voiceButtonsTitle, {
    setting: 'voiceInputButtons',
  });
  const guide = (
    id: string,
    group: GuideGroupId,
    question: string,
    answer: string,
    keywords: string[],
    ...links: GuideLink[]
  ): Guide => ({ id, group, question, answer, keywords, links });

  const tour: Record<
    TourStepId,
    [id: string, group: GuideGroupId, question: string, answer: string, keywords: string[]]
  > = {
    conversation: [
      'what-is-a-thread',
      'threads',
      'What is a thread?',
      'A thread is a first message and all its replies, kept together inside a room. In Compact view, each card opens one thread.',
      ['conversation type', 'basics', 'organize'],
    ],
    start: [
      'start-thread',
      'threads',
      'How do I start a new thread?',
      `If the composer at the bottom of the room says it will start a new thread, write your first message there and send it. In Compact view that opens the new thread right away. Otherwise, choose “${t('mindroomUi.messages.mindroomMessage.replyInThread')}” in the menu of a room message without a thread, then write your reply and send it.`,
      ['compose', 'create', 'topic'],
    ],
    reply: [
      'reply-in-thread',
      'threads',
      'How do I reply in a thread?',
      `Open the thread and send your reply from its composer, not from the room composer.
In Compact view, use a thread card to open it.
If the keyboard leaves little room on your phone, the thread keeps “${t('thread.back')}” and ${threadMenu} at the top and makes more space for replies.
Dismiss the keyboard to bring the top bars and full title back.`,
      ['respond', 'continue'],
    ],
    title: [
      'thread-titles',
      'threads',
      'How do thread titles work?',
      `A thread uses the start of its first message as the title until it has a summary. To name it yourself, choose “${t('threadActions.editSummary')}” in ${threadMenu} when offered, enter it, and press “${t('threadActions.save')}”. To ask an agent for a new title, choose “${t('threadActions.regenerate')}” in that menu when offered, select an agent, and choose “${t('threadActions.sendRequest')}”. The agent needs the thread summary tool.`,
      ['regenerate title', 'rename', 'heading'],
    ],
    order: [
      'thread-order',
      'threads',
      'Why did a thread move to the top?',
      `When the list is sorted by “${t('mindroomUi.threads.roomThreadOverview.lastReply')}” (newest first), new activity moves a thread up. To stop that, use “Lock sort order” beside the sort button when offered. Pinned threads stay at the top of the list or their section.`,
      ['reorder', 'sort'],
    ],
    states: [
      'thread-states',
      'threads',
      'What do the marks on a thread card mean?',
      'A moving dot means an agent is replying, and a colored edge and time mark an unread thread. A check marks a resolved thread, and a clock can mark a snoozed thread. What stays visible depends on your filters.',
      ['badge', 'indicator', 'finished', 'status'],
    ],
    resolve: [
      'resolve-thread',
      'threads',
      'How do I resolve a thread, and what is the shortcut?',
      `For a thread you can change that isn’t pinned, choose “${t('thread.resolve')}” in ${threadMenu}. With nothing typed in the composer, use ${keys('resolveThread')} in the open thread when resolving is available. To get it back immediately, use “${t('sharedUi.imageTile.undo')}” on the notice.`,
      ['finish', 'close', 'complete', 'done', 'mark'],
    ],
    filters: [
      'filter-threads',
      'threads',
      'How do I filter or sort threads in a room?',
      `The filter bar is there in Compact view, and in Threads view in rooms with agents; Classic view has none. If it is hidden, use the filter icon in the room header or look for “${t('mindroomUi.threads.roomThreadOverview.threadFilters')}” or “${t('mindroomUi.threads.mindroomRoomViewHeader.threadFiltersActive')}” in the ${roomMenu}. Use “${t('threadFilter.time')}” to narrow by recent activity or “${t('thread.filters.open')}” to choose what to show. In the list layout, click the sort button (“${t('mindroomUi.threads.roomThreadOverview.natural')}” or “${t('mindroomUi.threads.roomThreadOverview.lastReply')}”) to change the order. “${t('home.recent.allThreads')}” in ${t('nav.home')} filters threads across your rooms, except archived ones.`,
      ['narrow', 'recent', 'older'],
    ],
    snooze: [
      'snooze-thread',
      'threads',
      'Can I hide a thread until tomorrow morning?',
      `For tomorrow morning, choose “${t('threadSnooze.tomorrow')}” under ${threadMenu} → “${t('thread.snooze')}”. Pinned or resolved threads cannot be snoozed. To lift a snooze early, ${hiddenThreads} and set “${t('threadFilter.schedule')}” to “${t('thread.workflow.later')}”. On the thread’s card, choose ${threadMenu} → “${t('thread.unsnooze')}”.`,
      ['later', 'postpone', 'wake', 'unsnooze'],
    ],
    pinAndTag: [
      'pin-and-tag-thread',
      'threads',
      'How do I pin or tag a thread?',
      `If you can pin for the room, choose “${t('threadActions.pinInRoom')}” in ${threadMenu}, or use the card’s “${t('threadNav.pin')}” button. To undo it, choose “${t('threadActions.unpinInRoom')}” or “${t('threadNav.unpin')}”. To label a thread you can edit, open “${t('threadActions.tags')}” or use the tag controls in that menu, then select a tag. When tags are read-only, look for “${t('thread.stats.tags')}”.`,
      ['label', 'categorize', 'prioritize', 'unpin'],
    ],
    views: [
      'compact-view',
      'threads',
      'What does the Compact view switch do?',
      `Use “${t('mindroomUi.threads.mindroomRoomViewHeader.compactView')}” in the room header or the ${roomMenu} when offered; it isn’t shown inside an open thread. Compact displays cards you can open, while the other view shows the room’s messages. When a thread fills the room, use “${t('thread.back')}” in its header to leave it, or swipe back from inside the thread on a phone, iPad, or Android tablet. Choose “${t('mindroomUi.threads.mindroomRoomViewHeader.useRoomDefault')}” in the menu when offered to clear your personal choice.`,
      ['layout', 'toggle', 'timeline'],
    ],
    activity: [
      'activity',
      'navigation',
      'What does Activity show?',
      t('tour.steps.activity.text'),
      ['notifications', 'updates', 'inbox', 'completed'],
    ],
  };
  const tourGuides = TOUR_STEP_IDS.map((step) => {
    const [id, group, question, answer, keywords] = tour[step];
    return guide(
      id,
      group,
      question,
      answer,
      keywords,
      link('dialog/tour', t('tour.help.showHow'), { level: 'full', step })
    );
  });
  // Only words no everyday guide needs: "call" or "hide" here would outrank the guide that explains it.
  const shortcutWords: Partial<Record<ShortcutGroup, string[]>> = {
    general: ['zoom'],
    composer: [
      'bold',
      'italic',
      'underline',
      'strikethrough',
      'spoiler',
      'formatting',
      'newline',
      'dictate',
    ],
  };
  const shortcutGuideGroups: Record<ShortcutGroup, GuideGroupId> = {
    general: 'navigation',
    rooms: 'rooms-and-spaces',
    composer: 'messages',
    settings: 'account-and-settings',
  };
  const shortcutGuides = [...new Set(SHORTCUT_IDS.map((id) => SHORTCUTS[id].group))].map((group) =>
    guide(
      `shortcuts-${group}`,
      shortcutGuideGroups[group],
      `What are the keyboard shortcuts for ${t(`shortcuts.groups.${group}`)}?`,
      `${SHORTCUT_IDS.filter((id) => SHORTCUTS[id].group === group)
        .map(
          (id) =>
            `${t(SHORTCUTS[id].labelKey)}: ${keys(id)}${SHORTCUTS[id].browserKey ? ' (native app only)' : ''}`
        )
        .join(
          '; '
        )}.${group === 'composer' ? ' On phones and tablets, or if your Enter setting differs, check the shortcuts dialog for the keys to send or insert a new line.' : ''}`,
      ['keybind', 'hotkey', 'keypress', ...(shortcutWords[group] ?? [])],
      link('dialog/shortcuts', t('shortcuts.help.title'))
    )
  );

  return [
    ...tourGuides,
    ...shortcutGuides,
    guide(
      'reopen-thread',
      'threads',
      'I resolved a thread by accident. How do I get it back?',
      `Click “${t('sharedUi.imageTile.undo')}” while the notice is still up. Otherwise, ${hiddenThreads} and set “${t('threadFilter.status')}” to “${t('thread.workflow.done')}” or “${t('threadFilter.all')}”. On the thread’s card, choose ${threadMenu} → “${t('threadActions.reopen')}”.`,
      ['undo', 'restore', 'disappeared', 'bring back'],
      link('dialog/tour', t('tour.help.showHow'), { level: 'full', step: 'filters' })
    ),
    guide(
      'leave-room',
      'rooms-and-spaces',
      'How do I leave a room or a space?',
      `Choose “${t('mindroomUi.threads.mindroomRoomViewHeader.leaveRoom')}” in the ${roomMenu} and confirm with “${t('sharedUi.leaveRoomPrompt.leave')}” (or “${t('sharedUi.leaveRoomPrompt.leaveAndForget')}” if you turned on forgetting). For a space, choose “${t('sharedUi.space.leaveSpace')}” in its menu, or “${t('featureUi.lobby.lobbyHeader.leaveSpace')}” in the header menu of its overview, then confirm with “${t('sharedUi.leaveSpacePrompt.leave')}”. You can also leave a joined room from its card menu in the space overview. If you just want to hide the room without leaving it, use “${t('archivedRooms.archive')}” instead.`,
      ['quit', 'exit', 'member', 'membership']
    ),
    guide(
      'log-out',
      'account-and-settings',
      'How do I log out of Chat?',
      `Open your account menu by clicking your avatar in the sidebar or tapping it in the phone’s top bar. Choose “${t('featureUi.accountMenu.logOut')}” and confirm with “${t('sharedUi.logoutDialog.logout')}”. You can also choose “${t('settings.logout')}” at the bottom of ${t('settings.title')} and confirm.`,
      ['sign out', 'session', 'disconnect']
    ),
    guide(
      'drag-scrollbar-on-phone',
      'navigation',
      'Can I drag the scrollbar on my phone?',
      'Scroll a little to reveal the scrollbar at the edge of a room, thread, or page. Then press and drag the visible thumb up or down before it fades.',
      ['scroll bar', 'thumb', 'touch', 'iOS', 'Compact']
    ),
    guide(
      'share-link',
      'navigation',
      'How do I share a link to a room, thread, message, or person?',
      `For a room, choose “${t('mindroomUi.threads.mindroomRoomViewHeader.copyLink')}” in the ${roomMenu}. For a thread, use “${t('threadActions.copy')}” in ${threadMenu}; for a sent message, choose “${t('mindroomUi.messages.messageCopyActions.copyLink')}” in its ${messageMenu} menu. For a space, use “${t('sharedUi.space.copyLink')}” in the space’s menu. For a person, open their profile card (then “${t('sharedUi.agentCard.more')}” if it’s an agent), press “${t('sharedUi.userChips.share')}”, and choose “${t('sharedUi.userChips.copyUserLink')}”; “${t('sharedUi.userChips.copyUserId')}” copies their Matrix ID instead. Paste the copied link where you want to share it. To connect threads without copying messages, use “${t('threadLinks.choose')}” in the thread menu when offered and pick a different thread or paste its link, then choose “${t('threadLinks.link')}”.`,
      ['permalink', 'clipboard', 'url']
    ),
    guide(
      'website-icons',
      'messages',
      'How do I show website icons beside links?',
      `Go to ${t('settings.title')} → ${t('nav.chats')} → ${t('settings.general.messages.sectionTitle')} and turn “${t('settings.general.messages.urlPreview')}” on and “${t('settings.general.messages.disableMediaAutoLoad')}” off. ` +
        'If your Chat administrator hasn’t turned them off, icons appear automatically beside visible links eligible for previews in unencrypted rooms when your homeserver can supply a supported icon.',
      ['favicon', 'site icon', 'link icon', 'link preview'],
      link('settings/chats', t('settings.general.messages.urlPreview'), { setting: 'urlPreview' })
    ),
    guide(
      'mark-as-read',
      'navigation',
      'How do I mark one room or all rooms as read?',
      `For one room and its threads, choose “${t('mindroomUi.notifications.mindroomMarkRoomReadMenuItem.markAsRead')}” in the ${roomMenu}. To mark the rooms listed across Home as read, choose “${t('mindroomUi.notifications.mindroomMarkRoomsReadMenuItem.markAsRead')}” in Home’s “${t('featureUi.homeNav.options')}” (⋮), or right-click or hold the “${t('nav.home')}” rail button to open the same menu. Chat also marks an open conversation as read when you are at its latest messages and the app is in focus.`,
      ['unread', 'clear badge']
    ),
    guide(
      'direct-message',
      'rooms-and-spaces',
      'How do I start a direct message with a person or an agent?',
      `In “${t('nav.home')}”, open the “${t('featureUi.homeNav.dmsTab')}” tab and choose “${t('featureUi.homeNav.newDirectMessage')}”. Select the person or agent from suggestions in the “${t('featureUi.createChat.userId')}” field, or enter their full Matrix ID, then choose “${t('featureUi.createChat.create')}”. You can also open or start a chat by selecting an agent from the “${t('featureUi.homeNav.agents')}” tab in “${t('nav.home')}”.`,
      ['dm', 'directly', 'private chat', 'one to one'],
      link('page/direct-create', t('featureUi.homeNav.newDirectMessage'))
    ),
    guide(
      'create-or-configure-agent',
      'agent-replies',
      'Can I create or configure an agent in Chat?',
      `If you have invite permission, use “${t('mindroomUi.threads.mindroomRoomViewHeader.invite')}” in the ${roomMenu}, find the agent, and press “${t('featureUi.room.membersDrawer.invite')}” beside it to add an existing agent. If you can edit room settings, use that same menu’s “${t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')}” → “${t('featureUi.roomSettings.navigation.mindroom')}” to change room-wide agent instructions (press “${t('featureUi.roomSettings.mindroom.save')}” after editing them), the default model, and reply behavior. Create agents and change their underlying configuration in MindRoom itself, not in those room settings.`,
      ['bot', 'persona', 'system prompt', 'new', 'make'],
      link('room/settings/mindroom', t('featureUi.roomSettings.navigation.mindroom'))
    ),
    guide(
      'fork-thread',
      'threads',
      'How do I fork a thread or branch from an earlier message?',
      `Choose “${t('threadFork.forkThread')}” in ${threadMenu} on a list row, card, or open thread to branch from the latest eligible message. A list hides the fork actions if it can’t verify the latest messages. To branch from an earlier sent message, choose “${t('threadFork.forkFromHere')}” in its ${messageMenu} menu. To branch into another room, choose “${t('threadFork.forkToRoom')}” when offered and select a room you can post threads in; encrypted threads can only go to encrypted rooms. Write the draft’s first message and press “${t('composer.sendMessage')}” to create the fork without changing the original.`,
      ['split', 'alternate', 'copy', 'direction']
    ),
    guide(
      'archive-room',
      'rooms-and-spaces',
      'How do I hide a room without leaving and bring it back?',
      `Choose “${t('archivedRooms.archive')}” in the ${roomMenu}. Go to ${t('settings.title')} → ${t('archivedRooms.title')} and choose “${t('archivedRooms.restore')}” beside the room to bring it back.`,
      ['unarchive', 'remove', 'undo'],
      link('settings/archived-rooms', t('archivedRooms.title'))
    ),
    guide(
      'jump-to-date',
      'navigation',
      'How do I jump to messages on a certain date?',
      `Open the ${roomMenu}, select “${t('featureUi.room.jumpToTime.jumpToTime')}”, choose the date and time, and press “${t('featureUi.room.jumpToTime.openTimeline')}”.`,
      ['calendar', 'history', 'older'],
      link('room/dialog/jump-to-time', t('featureUi.room.jumpToTime.jumpToTime'))
    ),
    guide(
      'rename-room',
      'rooms-and-spaces',
      'How do I rename a room or change its topic or picture?',
      `Open the ${roomMenu} and choose ${t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')} → ${t('featureUi.roomSettings.navigation.general')}. Press “${t('featureUi.commonSettings.general.roomProfile.edit')}” to change the name or topic, then “${t('featureUi.commonSettings.general.roomProfile.save')}”; use “${t('featureUi.commonSettings.general.roomProfile.upload')}” for the picture. These buttons only appear if you are allowed to change them.`,
      ['name', 'title', 'description', 'avatar', 'icon', 'edit'],
      link('room/settings/general', t('featureUi.roomSettings.navigation.general'))
    ),
    guide(
      'room-encryption',
      'rooms-and-spaces',
      'How do I turn on encryption in a room, and can I turn it off again?',
      `Open the ${roomMenu} and choose ${t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')} → ${t('featureUi.roomSettings.navigation.general')}. Beside “${t('featureUi.commonSettings.general.roomEncryption.roomEncryption')}”, press “${t('featureUi.commonSettings.general.roomEncryption.enable')}” and confirm with “${t('featureUi.commonSettings.general.roomEncryption.enableE2eEncryption')}”; this needs permission in the room. Encryption can never be turned off again in that room.`,
      ['encrypted', 'e2ee', 'secure', 'private', 'disable'],
      link('room/settings/general', t('featureUi.roomSettings.navigation.general'))
    ),
    guide(
      'answer-when-mentioned',
      'agent-replies',
      'How do I make agents answer only when mentioned instead of replying automatically?',
      `Open the ${roomMenu} and choose ${t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')} → ${t('featureUi.roomSettings.navigation.mindroom')}. Set “${t('featureUi.roomSettings.mindroom.replyMode.label')}” to “${t('featureUi.roomSettings.mindroom.replyMode.mentions')}”, or to “${t('featureUi.roomSettings.mindroom.replyMode.auto')}” to turn automatic answers back on, if you can edit room settings. Agents can still answer follow-ups in a thread they already replied in.`,
      ['auto', 'respond', 'every message', 'quiet'],
      link('room/settings/mindroom', t('featureUi.roomSettings.mindroom.replyMode.label'), {
        setting: 'reply_mode',
      })
    ),
    guide(
      'thread-model',
      'agent-replies',
      'How do I use another model in just one thread instead of changing the room default?',
      `In an agent thread that offers model selection, open “${t('mindroomUi.models.modelPicker.chooseModel')}”, the provider icon next to the composer, and pick a model there. If a model offers “${t('mindroomUi.models.modelPicker.effort')}”, open it to choose an effort level; the usual level is marked “${t('mindroomUi.models.modelPicker.defaultLevel')}”. To change the room default instead, use “${t('mindroomUi.threads.mindroomRoomViewHeader.mindroomSettings')}” in the ${roomMenu} when present, or ${t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')} → ${t('featureUi.roomSettings.navigation.mindroom')}, then ${t('featureUi.roomSettings.mindroom.model.label')} if you can edit room settings.`,
      ['switch', 'override', 'reasoning'],
      link('room/settings/mindroom', t('featureUi.roomSettings.navigation.mindroom'), {
        setting: 'model',
      })
    ),
    guide(
      'reply-cost',
      'agent-replies',
      'Where can I see what a reply cost, its model, and its tokens?',
      `Open “${t('mindroomUi.messages.mindroomMessageControls.replyDetails')}” in the reply’s toolbar or its ${messageMenu} menu. This appears when the reply has run details; costs and token counts are only shown when available.`,
      ['price', 'spend', 'usage', 'billing', 'answered']
    ),
    guide(
      'fix-mermaid-diagram',
      'agent-replies',
      'How do I fix a broken Mermaid diagram?',
      `If you can reply and the agent’s finished diagram has a syntax error, choose “${t('messageCodeBlock.askToFix')}” beside “${t('messageCodeBlock.diagramUnavailable')}”. This sends the agent the original source and parser details; choose “${t('mindroomUi.canvas.undo')}” before it sends to cancel. If the action isn’t available, open “${t('messageCodeBlock.diagramUnavailable')}” to see the source and any “${t('mindroomUi.messages.runError.technicalDetails')}”, or select “${t('messageCodeBlock.copy')}” there to fix the source yourself.`,
      ['mermaid', 'broken diagram', 'syntax error', 'ask to fix']
    ),
    guide(
      'ai-spending',
      'agent-replies',
      'How much have I spent on AI this week or month, and what is left of my plan?',
      `Open “${t('nav.usage')}” in the sidebar; if it isn’t there, use “${t('featureUi.homeNav.options')}” (⋮) in “${t('nav.home')}”. Activity and spending there cover the last 7 days, so there is no monthly total. “${t('mindroomUi.personalCodex.title')}” shows the activity and quota of your own Codex connections; the rest is for everyone using that MindRoom, with “${t('mindroomUi.usage.kpiSpend7d')}” and, for plans with limits, “${t('mindroomUi.usage.subscriptionQuotas')}”. Each part appears only when a connected MindRoom reports it, and amounts are estimates, not bills.`,
      [
        'cost',
        'money',
        'budget',
        'bill',
        'usage',
        'limits',
        'quota',
        'tokens',
        'codex',
        'subscription',
      ],
      link('page/usage', t('nav.usage'))
    ),
    guide(
      'show-tool-calls',
      'agent-replies',
      'How do I show or hide tool calls in one thread, one room, or everywhere?',
      `In a room with a MindRoom agent, toggle “${t('mindroomUi.messages.showToolCalls')}” in the ${roomMenu} for that room or in the open thread’s “${t('threadActions.more')}” (⋮) for just that thread. Set the app-wide default in ${t('settings.title')} → ${t('featureUi.settings.menu.pages.agentsServers')} → “${t('mindroomUi.messages.showToolCalls')}”; a thread choice overrides the room, and a room choice overrides that default.`,
      ['logs', 'verbose', 'activity'],
      link('settings/mindroom', t('mindroomUi.messages.showToolCalls'), {
        setting: 'showToolCalls',
      })
    ),
    guide(
      'stop-or-steer-reply',
      'agent-replies',
      'How do I stop a reply, and what happens if I send while the agent is replying?',
      `Press “${t('mindroomUi.messages.stopReply.label')}” when it appears on the reply. With a draft ready while an agent is replying in the thread, hold “${t('composer.sendMessage')}” to choose “${t('composer.midTurn.steer')}” (interrupt and continue with this message), “${t('composer.midTurn.queue')}” (send after the reply), or “${t('composer.midTurn.auto')}” (let the agent decide). To choose which happens by default when you press “${t('composer.sendMessage')}” during a reply, go to ${t('settings.title')} → ${t('featureUi.settings.menu.pages.agentsServers')} → “${t('composer.midTurn.settingTitle')}”.`,
      ['abort', 'cancel', 'interrupt', 'response', 'follow-up', 'queue'],
      link('settings/mindroom', t('composer.midTurn.settingTitle'), { setting: 'midTurnSend' })
    ),
    guide(
      'tool-approvals',
      'agent-tools',
      'How do I approve a tool call, auto-approve for a time, or stop auto-approval?',
      `Open the request in the thread or in ${t('activity.title')} to review the call and choose “${t('mindroomUi.messages.approvalDecisionControls.approve')}” (some requests say “${t('mindroomUi.messages.approvalDecisionControls.approveOnce')}” or “${t('mindroomUi.messages.approvalDecisionControls.approveExactCall')}” instead) or “${t('mindroomUi.messages.approvalDecisionControls.deny')}”. In the thread, “${t('mindroomUi.messages.approvalDecisionControls.deny')}” asks for an optional reason before you confirm; in ${t('activity.title')} it denies right away. If “${t('mindroomUi.messages.threadApprovalControls.autoApproveFor')}” is offered, choose a duration. To end it early, open “1 active permission” (or more) at the top of the thread and choose “${t('mindroomUi.messages.approvalGrantStatus.stopAutoApproval')}”. An “${t('mindroomUi.autoApprove.label')}” label there is a separate permission you started with a command; send “/auto_approve off” in the thread to end that one.`,
      ['permission', 'consent', 'revoke'],
      link('page/activity', t('activity.title'))
    ),
    guide(
      'save-or-remind-message',
      'messages',
      'How do I save a message for later or set a reminder?',
      `On a sent message, open ${messageMenu} and choose “${t('featureUi.savedMessages.save')}”, which saves it right away. If reminders are available, choose “${t('featureUi.reminders.create')}” instead, pick a time, and press “${t('featureUi.reminders.save')}”. Use “${t('featureUi.savedMessages.unsave')}” on a saved message to remove it from the list. Find them in ${t('activity.title')} under ${t('featureUi.savedMessages.tab')} or ${t('featureUi.reminders.tab')}.`,
      ['bookmark', 'nudge', 'remember'],
      link('page/activity', t('featureUi.savedMessages.tab'), { tab: 'saved' }),
      link('page/activity', t('featureUi.reminders.tab'), { tab: 'reminders' })
    ),
    guide(
      'sort-later',
      'threads',
      'How do I sort the Later section?',
      `Open Compact view in a room with a MindRoom agent, or open “${t('home.recent.allThreads')}” globally or in a Space with an agent room. ` +
        `If the room filter bar is hidden, use the filter icon in the room header or look for “${t('mindroomUi.threads.roomThreadOverview.threadFilters')}” or “${t('mindroomUi.threads.mindroomRoomViewHeader.threadFiltersActive')}” in the ${roomMenu}. ` +
        `Select “${t('threadNav.group')}” from the layout picker in the filter bar, then expand “${t('thread.workflow.later')}”. ` +
        `Open “${t('mindroomUi.threads.compactRoomView.sortLater')}” (the current sort next to the section name), then choose “${t('mindroomUi.threads.compactRoomView.laterLastReply')}” for newest replies first or “${t('mindroomUi.threads.compactRoomView.laterNextUp')}” for soonest snooze end or scheduled run first.`,
      ['order', 'grouped', 'scheduled', 'snoozed']
    ),
    guide(
      'scheduled-tasks',
      'automation',
      'Can I schedule a message to send automatically tomorrow at 9?',
      `Chat cannot send your own draft later. Ask an agent to schedule a task for that time instead; an agent runs it, not your Chat composer. In a room with a MindRoom agent, look for “${t('roomSchedules.title')}” and its count in the room header or ${roomMenu} to see scheduled tasks. Click the schedule in a thread’s header to find its tasks directly.`,
      ['send later', 'recurring', 'reminder', 'delay'],
      link('room/dialog/schedules', t('roomSchedules.title'))
    ),
    guide(
      'room-triggers',
      'automation',
      'How do I see or switch off triggers for an agent?',
      `In a room that has triggers, look for “${t('roomTriggers.title')}” and its count in the room header or ${roomMenu}. Triggers that are off are under “${t('roomTriggers.stateOff')}” or “${t('roomTriggers.filterAll')}”. Expand a trigger to see what it runs; if you can manage it, use “${t('roomTriggers.disable')}” or “${t('roomTriggers.enable')}” when offered.`,
      ['automation', 'event', 'webhook'],
      link('room/dialog/triggers', t('roomTriggers.title'))
    ),
    guide(
      'quiet-agent-replies',
      'automation',
      'How do I see what an agent did when there was nothing to report?',
      `Press the “${t('mindroomUi.messages.silentRun.nothingToReport')}” disclosure in the room or thread to see the original reply, its tools, and any paired automated prompt. In a thread, press the PR updates disclosure to see the original trigger messages and any grouped workflows.`,
      ['quiet check', 'no reply', 'tool work']
    ),
    guide(
      'edit-delete-message',
      'messages',
      'How do I edit or delete a message?',
      `Open the message’s ${messageMenu} and choose “${t('mindroomUi.messages.mindroomMessage.editMessage')}” on your own editable message, change the text, and press “${t('featureUi.room.message.messageEditor.save')}”. Choose “${t('mindroomUi.messages.messageModerationActions.delete')}” when you are allowed to remove the message, and confirm. For someone else’s sent message, choose “${t('mindroomUi.messages.messageModerationActions.reportMessage')}” and confirm to send a report to your server, which may notify people who can act on it.`,
      ['correct', 'typo', 'redact', 'report message', 'moderators']
    ),
    guide(
      'pin-message',
      'messages',
      'What is the difference between pinning a message and pinning a thread?',
      `If you have permission, choose “${t('mindroomUi.messages.messageModerationActions.pinMessage')}” in the message’s ${messageMenu} to add it to “${t('mindroomUi.threads.mindroomRoomViewHeader.pinnedMessages')}” in the room header or ${roomMenu}. To remove the pin, choose “${t('mindroomUi.messages.messageModerationActions.unpinMessage')}” in the message menu. “${t('threadActions.pinInRoom')}” in ${threadMenu} keeps the thread at the top of its room list or section and pins its first message. A personal sidebar pin doesn’t add anything to the room’s pinned messages.`,
      ['stick', 'bookmark', 'highlight', 'unpin'],
      link('room/dialog/pins', t('mindroomUi.messages.mindroomRoomPinMenu.pinnedMessages'))
    ),
    guide(
      'message-search',
      'navigation',
      'How do I search messages? Does it work in encrypted rooms?',
      `Press ${keys('messageSearch')} to search messages in all your rooms, or choose “${t('nav.messageSearch')}” in the ${roomMenu} for one room. The server cannot search encrypted rooms, so “${t('nav.messageSearch')}” is not available there. To find encrypted messages saved and readable on this device, go to ${t('settings.title')} → ${t('featureUi.settings.menu.pages.storage')} → “${t('recall.title')}” and choose “${t('recall.keywords')}”, then use the shortcut or “${t('commandPalette.findAnything')}”.`,
      ['find', 'look', 'lookup', 'history', 'private'],
      link('dialog/command-palette', t('commandPalette.findAnything'), { mode: 'messages' }),
      link('page/search', t('nav.messageSearch')),
      link('settings/storage', t('recall.title'), { setting: 'recall' })
    ),
    guide(
      'command-palette',
      'navigation',
      'How do I open the command palette and what can it find?',
      `Press ${keys('palette')} or select the “${t('commandPalette.findAnything')}” search field. ` +
        'Type a room or thread name, message text, a setting, or an action. ' +
        `If offered, choose “${t('commandPalette.messageSearch.showMore')}” in “${t('commandPalette.all')}” to open the “${t('commandPalette.sections.messages')}” tab, then select a result. ` +
        `Choose “${t('commandPalette.messageSearch.seeAll')}” if available for a filtered server search.`,
      ['launcher', 'global', 'jump'],
      link('dialog/command-palette', t('commandPalette.inputAria'))
    ),
    guide(
      'invite-to-room',
      'rooms-and-spaces',
      'How do I invite a person or an agent to a room?',
      `If you have permission to invite, choose “${t('mindroomUi.threads.mindroomRoomViewHeader.invite')}” in the ${roomMenu}. Search by name or Matrix ID, use ${t('sharedUi.inviteUserPrompt.filterPeople')} or ${t('sharedUi.inviteUserPrompt.filterAgents')} to narrow the list, and choose “${t('featureUi.room.membersDrawer.invite')}” beside the result. For a space, choose “${t('sharedUi.space.invite')}” in its menu; in a space overview, the header menu has “${t('featureUi.lobby.lobbyHeader.invite')}” and a joined room’s card menu has the same room “${t('mindroomUi.threads.mindroomRoomViewHeader.invite')}” action if you can invite there. Find the room’s member list with “${t('mindroomUi.threads.mindroomRoomViewHeader.showMembers')}” in its header or room menu.`,
      ['add', 'coworker', 'bot', 'member'],
      link('room/dialog/invite', t('mindroomUi.threads.mindroomRoomViewHeader.invite'))
    ),
    guide(
      'room-notifications',
      'rooms-and-spaces',
      'How do I mute a room or change notifications and keywords?',
      `Open the ${roomMenu}, choose ${t('mindroomUi.threads.mindroomRoomViewHeader.notifications')}, and pick “${t('sharedUi.roomNotificationSwitcher.option3')}” or another mode. To get notifications for specific words, go to ${t('settings.title')} → ${t('settings.nav.notifications')} → “${t('featureUi.settings.notifications.keywordMessages.keywordMessages')}”, type a word that should notify you, and press “${t('featureUi.settings.notifications.keywordMessages.save')}”. To notify everyone, type “@room” in the composer and pick the suggestion labeled “${t('sharedUi.userMentionAutocomplete.notifyRoom')}” if you have permission, then send your message.`,
      ['silence', 'bell', 'alerts', 'push', 'disable'],
      link('settings/notifications', t('settings.nav.notifications'), { setting: 'notifyKeywords' })
    ),
    guide(
      'ignore-thread',
      'threads',
      'How do I stop following a thread or make it show up again?',
      `Choose “${t('threadActions.ignore')}” in ${threadMenu} to hide the thread from your lists until you are mentioned or reply to it. To bring it back, use “${t('sharedUi.imageTile.undo')}” while the notice is still up. Otherwise, ${hiddenThreads} and set “${t('threadFilters.ignored')}” to “${t('threadFilters.show')}”. On the thread’s card, choose ${threadMenu} → “${t('threadActions.unignore')}”.`,
      ['silence', 'mute', 'follow', 'unfollow', 'unhide', 'unignore', 'notifications'],
      link('dialog/tour', t('tour.help.showHow'), { level: 'full', step: 'filters' })
    ),
    guide(
      'voice-input-buttons',
      'messages',
      'How do I choose which voice input buttons appear?',
      `Go to ${voiceButtonsPath}. Open the menu and choose which buttons to show. This changes the buttons shown for your account.`,
      ['microphone', 'dictation', 'record', 'hide voice buttons'],
      voiceButtonsLink
    ),
    guide(
      'voice-message',
      'messages',
      'How do I record a voice message?',
      `In a room or thread, use the microphone labeled “${t('composer.recordVoice')}”, or look for it under the composer’s plus menu (“${t('composer.moreActions')}”). ` +
        `If you’ve hidden it, go to ${voiceButtonsPath} and choose an option that shows voice messages. ` +
        `Allow microphone access if prompted, then use “${t('composer.sendMessage')}” to send the recording.`,
      ['audio', 'mic', 'clip', 'spoken'],
      voiceButtonsLink
    ),
    guide(
      'voice-call',
      'rooms-and-spaces',
      'How do I start a voice call?',
      `Use the phone icon in the room header, shown when calls are available. If it says “${t('featureUi.calls.header.startCall')}” or “Join the call”, it opens the call panel; press “${t('featureUi.call.prescreenControls.join')}” there to enter. During a call it says “${t('featureUi.calls.header.showCall')}” or “${t('featureUi.calls.header.hideCall')}”, and “${t('featureUi.call.callControls.end')}” in the panel leaves the call. If the call view could not load, choose “${t('sharedUi.partUnavailable.retry')}” to try again or “${t('featureUi.calls.panel.dismiss')}” to close the view without leaving. In a room with agents that can take voice calls, the icon can instead say “Call” with an agent’s name, which calls that agent, or “${t('mindroomUi.calls.agentCallHeaderButton.call')}”, which lets you choose one. Separately, on a supported Mac in an eligible unencrypted room, the ${roomMenu} can offer “${t('featureUi.calls.meeting.start')}”; in the Mac prompt, pick the meeting app, microphone, and conversation, then press “Transcribe”. In a regular call, use “${t('featureUi.call.controls.startScreenshare')}” to share your screen when offered, or the gear (“${t('featureUi.call.callControls.settings')}”) to choose a microphone or camera when available.` +
        ` On desktop, if an agent call offers “${t('featureUi.call.controls.startCamera')}”, choose it and confirm with “${t('featureUi.calls.visual.confirm')}”. The floating call’s transcript can stay open during camera sharing. Use “${t('featureUi.call.controls.stopCamera')}” to stop sharing without ending the call.`,
      ['talk', 'ring', 'join', 'meeting', 'phone', 'agent']
    ),
    guide(
      'attach-files',
      'messages',
      'How do I attach files to a message?',
      `Choose “${t('composer.attach')}” from the plus menu (“${t('composer.moreActions')}”) by the composer, or press the plus directly if it is labeled “${t('composer.attach')}”. You can also drop files onto the conversation or paste them into the composer before sending.`,
      ['add', 'upload', 'image', 'photo', 'picture', 'pdf', 'document', 'attachment']
    ),
    guide(
      'fit-image',
      'messages',
      'How do I swipe to another photo after zooming in?',
      'Open a photo in a conversation and pinch to zoom. ' +
        `To swipe between photos again, tap “${t('sharedUi.imageViewer.fit')}” at the top of the viewer, or double-tap the zoomed photo. ` +
        'If the controls are hidden, tap the photo once to show them. ' +
        'Then swipe left or right to see another photo.',
      ['viewer', 'picture', 'gallery', 'pan', 'pinch', 'double tap', 'reset zoom']
    ),
    guide(
      'connect-service',
      'connections',
      'How do I connect a service such as GitHub or Google to an agent?',
      `${openConnections}. Under “Agents & tools”, choose “By agent” if needed, expand the agent, and press “Connect” or “Reconnect” beside the service. If a review of who can use the account appears, press “Continue”. Then choose “Continue in browser”, sign in, and approve the access. If Chat doesn’t finish by itself, paste the code from the browser into “Return code” there and press “Submit code”; never paste it into a conversation. Some services can only be connected by a credential manager. You see only the services your server offers. To remove a connection you manage, press “Disconnect” beside the service and confirm.`,
      ['link', 'login', 'sign in', 'oauth', 'integration', 'tool', 'outside', 'account'],
      link('connections/agents', 'Agents & tools')
    ),
    guide(
      'connect-model-account',
      'connections',
      'How do I connect a model account such as Codex?',
      `${openConnections}. Under “Model accounts”, press “Connect Codex” (or “Reconnect”). Copy the code it shows, choose “Open OpenAI sign-in”, and enter the code there to finish. Models that use this sign-in then run on your own ChatGPT account and its Codex limits. Codex is the only model account you can sign in to there; for another provider, such as Claude, ask your server’s admin. If the section is missing, your server doesn’t offer it.`,
      [
        'ai',
        'add',
        'link',
        'login',
        'provider',
        'openai',
        'chatgpt',
        'gpt',
        'sign in',
        'subscription',
      ],
      link('connections/models', 'Model accounts')
    ),
    guide(
      'add-api-key',
      'connections',
      'How do I add or replace an API key?',
      `${openConnections}. Under “Agent Keys”, if your server offers it, expand an agent whose keys you can manage. For a service in its list, choose “Set key”, or open its “More actions” menu (⋯) for “Replace key” or “Use an API key instead” (“Use an API key instead of the account” if an account is connected); paste the key and press “Save”. For a new service, choose “Add service” and pick a preset or fill in the details. Choose “Paste a token instead” if the form offers it, enter the key, and press “Save service”. If the form shows accounts instead of a key field, choose “The account your tools use”, save the service, and add the key from its row as above. Services with a separate account or a GitHub App don’t take keys. MindRoom adds each key to matching requests the agent’s commands make; it doesn’t change which model the agent uses. If you ask the agent in chat to change a rule, read the destination and how the key is sent before choosing “${t('mindroomUi.messages.approvalDecisionControls.approve')}” or “${t('mindroomUi.messages.approvalDecisionControls.deny')}”.`,
      ['connect', 'credential', 'provider', 'token', 'secret', 'openai'],
      link('connections/keys', 'Agent Keys')
    ),
    guide(
      'connect-external-app',
      'connections',
      'How do I let an external app such as Claude Code use my agents’ tools?',
      `${openConnections}. Open “External apps” if your server offers it. If access isn’t enabled for your account, an administrator has to enable it. Otherwise, expand an agent under “Tool access” and tick the tools to share. Then run the command shown for your app in a terminal and sign in, with “/mcp” in Claude Code or “codex mcp login mindroom” in Codex. The tools you tick are available to every app you connect this way.`,
      ['connect', 'mcp', 'gateway', 'integration'],
      link('connections/apps', 'External apps')
    ),
    guide(
      'open-canvas',
      'agent-tools',
      'Where can I find the canvases an agent made?',
      `When canvases are enabled and you have one to view, open “${t('mindroomUi.canvases.title')}” in the sidebar or, if it isn’t there, in “${t('featureUi.homeNav.options')}” (⋮) in “${t('nav.home')}”. In a conversation with a canvas, use “${t('mindroomUi.threads.mindroomRoomViewHeader.showCanvas')}” or the ${t('mindroomUi.threads.mindroomRoomViewHeader.canvases')} chooser in the header or the ${roomMenu}.`,
      ['artifact', 'interactive', 'preview'],
      link('page/canvases', t('mindroomUi.canvases.title'))
    ),
    guide(
      'computer-panel',
      'agent-tools',
      'Where can I watch an agent use its computer?',
      `In a room with a computer-enabled agent, choose “${t('mindroomUi.threads.mindroomRoomViewHeader.showComputer')}” in the ${roomMenu}, or use the monitor button in the header if it is already there. Choose “${t('mindroomUi.threads.mindroomRoomViewHeader.hideComputer')}” to close it.`,
      ['screen', 'desktop', 'remote'],
      link('room/panel/computer', t('mindroomUi.threads.mindroomRoomViewHeader.showComputer'))
    ),
    guide(
      'background-jobs',
      'automation',
      'Where are sub-agents and background jobs, and how do I stop them?',
      `Use “${t('mindroomUi.subagents.show')}” in the header or ${roomMenu} when sub-agent runs are present. If you can stop a running job, use its square stop button in the job bar or list (“${t('mindroomUi.backgroundJobs.stopTask')}”), or “${t('mindroomUi.backgroundJobs.stopAll')}” in the bar when offered. If a sub-agent job says “${t('mindroomUi.subagents.failed')}”, press the arrow beside its name in the job bar or press its name in the list to see why it failed. ${stopReplyJobs(t)}`,
      ['worker', 'delegate', 'cancel'],
      link('room/panel/subagents', t('mindroomUi.subagents.show'))
    ),
    guide(
      'give-mac-access',
      'agent-tools',
      'How do I give an agent access to my Mac?',
      `With a supported Mac and an eligible agent, use “${t('featureUi.desktopAccess.roomHeader.giveAccess')}” in the room header or ${roomMenu}, or “${t('featureUi.desktopAccess.roomHeader.manageAccess')}” if access is already active. In the native app, “/desktop” by itself also opens the dialog when access is available. In the Mac app, choose the agent, then “${t('featureUi.desktopAccess.actions.allowFullAccess')}” to allow everything, or “${t('featureUi.desktopAccess.actions.chooseLimits')}” to set limits and confirm with “${t('featureUi.desktopAccess.limits.save')}”. Screen control and shell approval are set per agent, but the allowed apps, folders, and shell switch are shared by all agents paired with your account. If this agent already has access, choose “${t('featureUi.desktopAccess.actions.editLimits')}” and “${t('featureUi.desktopAccess.limits.saveChanges')}” to change it, or “${t('featureUi.desktopAccess.actions.disconnect')}” (beside this Mac if several computers are listed) to end it. Screen control also needs macOS Accessibility and Screen Recording permission for MindRoom.`,
      ['pair', 'control', 'permissions', 'local computer'],
      link('dialog/desktop-access', t('featureUi.desktopAccess.roomHeader.giveAccess'))
    ),
    guide(
      'create-room-or-space',
      'rooms-and-spaces',
      'How do I create a room, a sub-room, or a space?',
      `Open the command palette with ${keys('palette')} or “${t('commandPalette.findAnything')}”, then choose “${t('commandPalette.actions.createRoom')}” or “${t('commandPalette.actions.createSpace')}” if offered, enter a name, and press “${t('featureUi.createRoom.create')}”. On Home, the plus by “${t('featureUi.homeNav.outsideSpaces')}” can also offer “${t('featureUi.createSpace.createSpaceModal.newSpace')}”. In a room that supports sub-rooms, open the ${roomMenu} and choose “${t('featureUi.subRooms.newSubRoom')}” if you have permission, enter a name, and press “${t('featureUi.createRoom.create')}”.`,
      ['add', 'make', 'start', 'new chat', 'group', 'organization', 'nested'],
      link('dialog/create-room', t('nav.createRoom')),
      link('dialog/create-space', t('nav.createSpace')),
      link('room/dialog/new-sub-room', t('featureUi.subRooms.newSubRoom'))
    ),
    guide(
      'sidebar-buttons',
      'navigation',
      'How do I choose which buttons show in the sidebar?',
      `Open ${t('settings.title')} → ${t('featureUi.settings.sidebar.title')} and toggle the buttons you want to see. On desktop you can also open a sidebar button’s context menu and use the switches under “${t('mindroomUi.sidebar.visibilityMenu.showInSidebar')}” or choose “${t('mindroomUi.sidebar.visibilityMenu.sidebarSettings')}”. In a space menu, choose “${t('featureUi.lobby.hierarchyItemMenu.pinToSidebar')}” or “${t('featureUi.lobby.hierarchyItemMenu.unpinFromSidebar')}”. For a thread that qualifies for “${t('threadNav.live.title')}”, choose “${t('threadActions.pinToMySidebar')}” in ${threadMenu} when offered. It doesn’t need room pin permission; choose “${t('threadActions.unpinFromMySidebar')}” to remove only your pin.`,
      ['rail', 'customize', 'layout', 'navigation', 'pin'],
      link('settings/sidebar', t('featureUi.settings.sidebar.title'))
    ),
    guide(
      'change-password',
      'account-and-settings',
      'How do I change or reset my password?',
      `${t('settings.title')} has no option for changing the password you log in with. The login page offers “${t('sharedUi.passwordLoginForm.forgotPassword')}” where password login is available: enter your account’s email and a new password twice, choose “${t('sharedUi.passwordResetForm.resetPassword')}”, open the link in the email you get, then return to that page and choose “${t('sharedUi.emailStage.continue')}”. That sets the new password and logs out your other sessions. It only works if your server sends these emails, so ask its admin before you log out to try it. If you log in through a provider such as Google, change the password there. The password for your encrypted messages is separate: when offered, choose “${t('sharedUi.recoveryPassword.change')}” or “${t('sharedUi.recoveryPassword.setRecoveryPassword')}” under ${t('settings.title')} → ${t('featureUi.settings.menu.pages.privacy')} → “${t('sharedUi.recoveryPassword.title')}”. Enter the current password or key, press “${t('sharedUi.deviceVerificationSetup.continue')}”, enter a new recovery password of at least 12 characters, not counting spaces, twice, and press “${t('sharedUi.recoveryPassword.change')}”. Save it somewhere safe, then tick “${t('sharedUi.recoveryPassword.savedCheckbox')}” and press “${t('sharedUi.recoveryPassword.done')}”.`,
      ['forgot', 'login', 'recovery password'],
      link('settings/privacy', t('sharedUi.recoveryPassword.title'), {
        setting: 'recoveryPassword',
      })
    ),
    guide(
      'back-up-encryption-keys',
      'account-and-settings',
      'How do I back up my encryption keys?',
      `Go to ${t('settings.title')} → ${t('featureUi.settings.menu.pages.privacy')} → ${t('sharedUi.backupRestore.encryptionBackup')} to check the server backup. If your verified session offers “${t('sharedUi.recoveryPassword.turnOnBackup')}”, choose it, enter your recovery password or key, and press “${t('sharedUi.recoveryPassword.turnOnBackup')}” again. For a password-protected file, open “${t('featureUi.settings.advanced')}” on that same page and choose “${t('featureUi.settings.devices.localBackup.expand')}” beside “${t('featureUi.settings.devices.localBackup.exportMessagesData')}”. Enter a new password of at least 12 characters, not counting spaces, twice and press “${t('featureUi.settings.devices.localBackup.export')}”.`,
      ['recovery', 'restore', 'device', 'encrypted history'],
      link('settings/privacy', t('sharedUi.backupRestore.encryptionBackup'), {
        setting: 'keyBackup',
      }),
      link('settings/privacy', t('featureUi.settings.devices.localBackup.exportMessagesData'), {
        setting: 'exportKeys',
      })
    ),
    guide(
      'report-a-bug',
      'messages',
      'How do I report a problem with a message or a reply?',
      `In the message’s ${messageMenu}, choose “${t('mindroomUi.messages.bugReport.report')}” if your server accepts bug reports, then press “${t('mindroomUi.messages.bugReport.send')}”. In an encrypted room the text is left out unless you tick “${t('mindroomUi.messages.bugReport.includeText')}”. Otherwise, when developer tools are on, “${t('mindroomUi.messages.bugReport.download')}” saves a local file instead, which can contain message text.`,
      ['broken', 'feedback', 'error', 'diagnostics', 'issue', 'wrong answer']
    ),
    guide(
      'create-poll',
      'messages',
      'How do I create a poll?',
      `In the room or thread where people should vote, open the plus menu (“${t('composer.moreActions')}”) next to the composer and choose “${t('featureUi.polls.createTitle')}”. If available, the command palette also offers “${t('featureUi.polls.createTitle')}”, or enter “/poll” in the composer and submit it to open the editor. Enter a question and at least two answers, choose single or multiple selections and whether to show results before the poll closes, then press “${t('featureUi.polls.createTitle')}”. Poll creation is not offered in a fork draft or a thread whose first message hasn’t been confirmed by the server yet.`,
      ['ballot', 'questionnaire', 'survey', 'vote']
    ),
    guide(
      'reply-to-message',
      'messages',
      'How do I reply to one specific message?',
      `Open the sent message’s ${messageMenu} menu and choose “${t('mindroomUi.messages.mindroomMessage.reply')}”; the composer shows the message you’re replying to. On a room message that offers “${t('mindroomUi.messages.mindroomMessage.replyInThread')}”, choose that instead to continue in a thread.`,
      ['answer', 'quote']
    ),
    guide(
      'message-reactions',
      'messages',
      'How do I react to a message or see who reacted?',
      `In the message’s ${messageMenu} menu, pick a quick emoji or use “${t('mindroomUi.messages.mindroomMessage.addReaction')}” for the emoji picker. Select your own reaction again to remove it. When the message has reactions, choose “${t('mindroomUi.messages.messageReactionActions.viewReactions')}” in the same menu to see who sent each one.`,
      ['emoji reaction', 'reacted', 'thumbs up']
    ),
    guide(
      'message-read-receipts',
      'messages',
      'How do I see who read a message?',
      `Open the sent message’s ${messageMenu} menu and choose “${t('sharedUi.eventReaders.readBy')}” when it is offered. It lists people whose shared read receipt has reached that message; it can’t tell you who read it without sharing a receipt.`,
      ['read receipt', 'seen by']
    ),
    guide(
      'copy-or-forward-message',
      'messages',
      'How do I copy a message without its link or forward it?',
      `Open the message’s ${messageMenu} menu and choose “${t('mindroomUi.messages.messageCopyActions.copyText')}” to copy the text, not a link. This is for text messages, not pictures or file attachments. For replies with tool calls, “${t('mindroomUi.messages.messageCopyActions.copyTextWithToolCalls')}” may be a terminal icon beside it instead of a separate row. To forward a message that offers “${t('featureUi.forwardMessage.action')}”, choose that, pick a destination, tick “${t('featureUi.forwardMessage.allowAgentTrigger')}” if it appears (you can’t send there without it), and press “${t('featureUi.forwardMessage.send')}”. Text from an encrypted room can’t be forwarded, and its attachments can only go to another encrypted room.`,
      ['copy contents', 'forwarded']
    ),
    guide(
      'join-room-or-space',
      'rooms-and-spaces',
      'How do I join a public space or a room someone sent me?',
      `On the “${t('nav.rooms')}” tab in ${t('nav.home')}, choose “${t('sharedUi.joinAddressPrompt.joinARoom')}” directly if Home is empty, or from the plus menu by “${t('featureUi.homeNav.outsideSpaces')}” otherwise. Search or paste a Matrix address or link, then press “${t('sharedUi.roomCard.join')}” beside the result. If it says “${t('sharedUi.roomCard.requestToJoin')}”, choose that, add a message if you want, and press “${t('sharedUi.roomAccessControl.sendRequest')}”; once it is approved, accept the invite you get. To browse public rooms and spaces, choose “${t('sharedUi.joinAddressPrompt.browseExplore')}” there, or “${t('nav.exploreCommunity')}” in the sidebar or “${t('featureUi.homeNav.options')}” (⋮). For an invite, press “${t('activity.actions.join')}” on it in ${t('activity.title')}, or “${t('sharedUi.invites.accept')}” in the list of invites.`,
      ['room address', 'space invite'],
      link('page/join-room', t('sharedUi.joinAddressPrompt.joinARoom')),
      link('page/explore', t('nav.exploreCommunity')),
      link('page/activity/invites', t('activity.title'))
    ),
    guide(
      'space-contents',
      'rooms-and-spaces',
      'How do I add an existing room or create a subspace inside a space?',
      `If you can manage what’s in the space, open its menu and expand “${t('featureUi.spaceNav.addToSpaceMenu')}”, or choose “${t('sharedUi.space.overview')}” in the space menu and use the “${t('featureUi.spaceNav.add')}” chip by an editable subspace. Choose “${t('featureUi.spaceNav.addExistingRoom')}” or “${t('featureUi.spaceNav.addExistingSubspace')}” to link one you already have: tick it and press “${t('featureUi.addExisting.applyChanges')}”. Choose “${t('featureUi.spaceNav.newRoom')}” or “${t('featureUi.spaceNav.newSubspace')}” to make one there, enter a name, and press “${t('featureUi.createRoom.create')}”. If you can edit the space, choose the removal entry that names the space in the card’s menu to unlink the listing without leaving the room. To take a sub-room off its parent room, open the sub-room’s ${roomMenu}, select the removal entry that names the parent, when offered, then confirm with “${t('featureUi.subRooms.removeListing')}”; this removes the listing without deleting the room. If you can edit the space, use “${t('featureUi.lobby.hierarchyItemMenu.setSuggested')}” in a room’s overview row menu to show a “${t('featureUi.lobby.roomItem.suggested')}” badge, or “${t('featureUi.lobby.hierarchyItemMenu.unsetSuggested')}” to take it off.`,
      ['space hierarchy', 'nest subspace', 'put', 'move', 'remove']
    ),
    guide(
      'reorder-subspaces',
      'rooms-and-spaces',
      'How do I reorder subspaces in a Space sidebar?',
      `Drag a subspace by its name or avatar onto another section under the same parent. On touch, hold the name and then move your finger. With the name focused, use ${keys('moveRoomUp')} or ${keys('moveRoomDown')}. This changes only your order in the focused Space sidebar; it does not move anything to a different space.`,
      ['subspace order', 'reorder sidebar', 'sort subspaces']
    ),
    guide(
      'thread-beside',
      'threads',
      'How do I open a thread beside another thread?',
      `On a wide screen, open a thread card’s ${threadMenu} menu and choose “${t('threadActions.openBeside')}” when offered, or use ${keys('openThreadBeside')} on the focused card. If a thread is filling the room, use “${t('thread.showBeside')}” in the open thread’s menu when there’s room for a column, or “${t('thread.showFull')}” to fill the room again. To keep an open thread in the side column while you open another, choose “${t('thread.keepOnSide')}” in its menu when offered; “${t('thread.swapSides')}” trades the two columns and “${t('thread.expandSide')}” gives the side thread the main view.`,
      ['second column', 'split view', 'side by side', 'two threads']
    ),
    guide(
      'block-or-remove-person',
      'rooms-and-spaces',
      'How do I block someone or remove them from a room?',
      `Click or tap the person in the room’s member list to open their profile card, then choose “${t('sharedUi.userChips.blockUser')}” or “${t('sharedUi.userChips.unblockUser')}” (under “${t('sharedUi.agentCard.more')}” on an agent’s card). You can also unblock people in ${t('settings.title')} → ${t('featureUi.settings.menu.pages.privacy')} → “${t('featureUi.settings.account.ignoredUserList.blockedUsers')}”. If you have permission, choose “${t('sharedUi.userModeration.kick')}” or “${t('sharedUi.userModeration.ban')}” on the same profile card, add a reason if you want, and press the same button again. To lift a ban, switch the member list from “${t('sharedUi.memberFilters.joined')}” to “${t('sharedUi.memberFilters.banned')}”, open the person, and choose “${t('sharedUi.userModeration.unban')}”.`,
      ['unblock', 'kick', 'ban', 'unban', 'ignore', 'unignore', 'mute', 'harass'],
      link('settings/privacy', t('featureUi.settings.account.ignoredUserList.blockedUsers'), {
        setting: 'blockedUsers',
      })
    ),
    guide(
      'switch-accounts',
      'account-and-settings',
      'How do I add or switch accounts?',
      `Open the account menu from your avatar in the sidebar or the phone’s top bar and choose “${t('accountsRail.addAccount')}” to sign into another account. Choose a listed account to switch to it. To take the account you’re using off this device, choose “${t('featureUi.accountMenu.logOut')}” in that menu. For another account, choose “${t('accountsRail.manageAccounts')}” there, then “${t('accountSwitcher.removeFromDevice')}” beside it. Confirm either with “${t('sharedUi.logoutDialog.logout')}”.`,
      ['account switcher', 'multiple accounts', 'two', 'second', 'logged in']
    ),
    guide(
      'personal-status',
      'account-and-settings',
      'How do I set or clear my personal status?',
      `If your connected MindRoom supports personal status, choose “${t('featureUi.personalStatus.set')}” at the top of the account menu, or choose your current status there. Enter your status, set when it ends under “${t('featureUi.personalStatus.until')}”, and choose “${t('featureUi.personalStatus.save')}”. To remove it early, open the current status and choose “${t('featureUi.personalStatus.clear')}”.`,
      ['status expiry', 'away', 'busy']
    ),
    guide(
      'sort-room-list',
      'rooms-and-spaces',
      'How do I sort the room list or choose where a space opens?',
      `On Home’s “${t('nav.rooms')}” tab, use the menu by “${t('featureUi.homeNav.outsideSpaces')}” to sort those rooms when offered, or open “${t('featureUi.roomOrder.sortHeading')}” in a space’s menu; choose “${t('featureUi.roomOrder.recentActivity')}”, “${t('featureUi.roomOrder.aToZ')}”, or “${t('featureUi.roomOrder.customOrder')}”. Toggle “${t('featureUi.roomOrder.showActivityTimes')}” in the Home header or rail menu, or the space’s menu, to show or hide timestamps. In the space’s menu, “${t('featureUi.spaceNav.openingPage')}” lets you choose “${t('featureUi.spaceNav.resumeOpeningPage')}”, “${t('home.recent.allThreads')}”, or “${t('featureUi.spaceNav.overview')}” for the next time you open it.`,
      ['sort rooms', 'activity times', 'space opening page', 'active', 'alphabetical']
    ),
    guide(
      'app-language',
      'account-and-settings',
      'How do I change the app language? Does that translate messages?',
      `Go to ${t('settings.title')} → ${t('featureUi.settings.menu.pages.language')} → ${t('settings.general.language.appLanguage')}. ${t('settings.general.language.appLanguageDescription')}`,
      ['locale', 'international', 'localized'],
      link('settings/language', t('settings.general.language.appLanguage'), { setting: 'language' })
    ),
    guide(
      'glass-blur',
      'account-and-settings',
      'How do I adjust the blur in menus and other glass surfaces?',
      `Go to ${t('settings.title')} → ${t('settings.general.appearance.sectionTitle')} → ${t('featureUi.settings.sections.display')} and drag the “${t('featureUi.settings.appearance.glassBlur')}” slider toward a lower percentage for less blur or a higher one for more. The change takes effect immediately on this device. Use 0% for no blur, 100% for the default, or 200% for the most blur. Choose “${t('featureUi.settings.appearance.resetGlassBlur')}” to return to 100%.`,
      ['frosted glass', 'backdrop', 'menus', 'translucency'],
      link('settings/appearance', t('featureUi.settings.appearance.glassBlur'), {
        setting: 'glassBlur',
      })
    ),
  ];
}

const CREATE_ROOM =
  'Name a new chat room and choose who can join, with encryption options where available.';

export const destinationDescriptions = (t: Translate): Readonly<Record<string, string>> => ({
  'connections/agents': 'See the agents and tools available from a connected server.',
  'connections/apps': 'Control access to your agents’ tools from external apps.',
  'connections/contacts':
    'Review contact requests and decide what contacts can ask your agents to do.',
  'connections/keys': 'Manage your API keys and their restrictions.',
  'connections/models': 'Manage personal model sign-ins and see their usage.',
  'connections/overview': t('mindroomUi.connectionsNav.description'),
  'dialog/command-palette': 'Find rooms, threads, messages, settings, and actions in one place.',
  'dialog/create-room': CREATE_ROOM,
  'dialog/create-space':
    'Create a space to organize related rooms, with its own name and access rules.',
  'dialog/desktop-access':
    'Pair a Mac with an eligible agent and manage what the agent can access.',
  'dialog/shortcuts': 'Look up the app’s keyboard shortcuts and see which keys do what.',
  'dialog/tour':
    'Practice starting, organizing, and finding threads in a sample room, without changing your chats.',
  'menu/help': 'Open the interface tour, individual walkthroughs, or the keyboard shortcuts.',
  'page/activity':
    'See mentions, thread replies, finished agent runs, and requests that need your attention.',
  'page/activity/invites': 'Review and answer pending room invites.',
  'page/audit': t('commandPalette.actions.goAgentActionsDescription'),
  'page/canvases': 'Browse and reopen interactive pages agents made for you.',
  'page/create-room': CREATE_ROOM,
  'page/direct': 'Browse your one-to-one conversations with people and agents.',
  'page/direct-create': 'Find someone and open a direct conversation with them.',
  'page/explore': 'Browse public rooms and spaces you can join.',
  'page/explore/featured': 'See the public rooms and spaces featured by your server.',
  'page/home': 'Browse joined rooms, direct messages, and agents, and start a conversation.',
  'page/join-room': 'Join a room by its address.',
  'page/plugin/{pluginId}': 'Open a static page contributed by an enabled client plugin.',
  'page/search':
    'Search message text on the server, across rooms or in one room; it cannot search encrypted rooms.',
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
  settings: 'Find account, appearance, notifications, privacy, and agent preferences for Chat.',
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
