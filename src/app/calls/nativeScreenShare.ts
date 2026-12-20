import { Capacitor, registerPlugin } from '@capacitor/core';

/** Localized strings displayed in the native iOS ReplayKit broadcast picker sheet. */
export type NativeScreenShareSheetStrings = {
  title: string;
  body: string;
  caption: string;
  cancel: string;
  retry?: string;
};

/** Start payload sent to `MindRoomScreenSharePlugin.start` on iOS. */
export type NativeScreenShareStartOptions = {
  url: string;
  token: string;
  identity: string;
  encrypted: boolean;
  keyBase64?: string;
  keyIndex?: number;
  allowedIdentities: string[];
  leaseMs?: number;
  strings?: NativeScreenShareSheetStrings;
};

/** Lifecycle event emitted by `MindRoomScreenSharePlugin`. */
export type NativeScreenShareStateEvent = {
  generation: number;
  state: 'broadcasting' | 'stopped';
  reason?: string;
  detail?: string;
};

/** Plugin `MindRoomScreenShare` (`ios/App/App/MindRoomScreenSharePlugin.swift`). */
export type NativeScreenSharePlugin = {
  start(options: NativeScreenShareStartOptions): Promise<{ generation: number }>;
  setKey(options: { generation: number; keyBase64: string; keyIndex: number }): Promise<void>;
  updateAllowedParticipants(options: { generation: number; identities: string[] }): Promise<void>;
  heartbeat(options: { generation: number }): Promise<void>;
  stop(): Promise<void>;
  addListener(
    event: 'stateChange',
    callback: (event: NativeScreenShareStateEvent) => void
  ): Promise<{ remove: () => void | Promise<void> }>;
};

let plugin: (NativeScreenSharePlugin & AgentPlugin) | undefined;

const getPlugin = () => {
  plugin ??= registerPlugin<NativeScreenSharePlugin & AgentPlugin>('MindRoomScreenShare');
  return plugin;
};

/** Whether the iOS native whole-phone screen-share plugin is available in this runtime. */
export const isNativeScreenShareAvailable = (): boolean =>
  Capacitor.isNativePlatform() &&
  Capacitor.getPlatform() === 'ios' &&
  Capacitor.isPluginAvailable('MindRoomScreenShare');

/** Thin Capacitor bridge for the native publish-only ReplayKit LiveKit room. */
export const nativeScreenShare: NativeScreenSharePlugin = {
  start: (options) => getPlugin().start(options),
  setKey: (options) => getPlugin().setKey(options),
  updateAllowedParticipants: (options) => getPlugin().updateAllowedParticipants(options),
  heartbeat: (options) => getPlugin().heartbeat(options),
  stop: () => getPlugin().stop(),
  addListener: (event, callback) => getPlugin().addListener(event, callback),
};

export type IosScreenSource = 'ios_app' | 'ios_screen';
export type AgentScreenStateEvent = {
  shareId: string;
  state: 'approved' | 'stopped';
  reason?: string;
};

type AgentScreenStart = Pick<
  NativeScreenShareStartOptions,
  'url' | 'token' | 'identity' | 'encrypted' | 'keyBase64' | 'keyIndex' | 'strings'
> & {
  shareId: string;
  source: IosScreenSource;
  parentIdentity: string;
  agentIdentity: string;
};

type AgentGrant = { shareId: string };
type AgentPlugin = {
  startAgent: (options: AgentScreenStart) => Promise<{ trackSid: string }>;
  readyAgent: (options: AgentGrant & { trackSid: string }) => Promise<void>;
  stopAgent: (options: AgentGrant) => Promise<void>;
  heartbeatAgent: (options: AgentGrant) => Promise<void>;
  addListener: (
    event: 'agentStateChange',
    callback: (event: AgentScreenStateEvent) => void
  ) => ReturnType<NativeScreenSharePlugin['addListener']>;
};

/** The private sender uses a grant ID throughout, including Stop before publish resolves. */
export const nativeAgentScreenShare = {
  start: (options: AgentScreenStart) => getPlugin().startAgent(options),
  ready: (options: AgentGrant & { trackSid: string }) => getPlugin().readyAgent(options),
  stop: (options: AgentGrant) => getPlugin().stopAgent(options),
  heartbeat: (options: AgentGrant) => getPlugin().heartbeatAgent(options),
  addListener: (callback: (event: AgentScreenStateEvent) => void) =>
    getPlugin().addListener('agentStateChange', callback),
};
