export const ACTION_CATEGORIES = [
  'tool_call',
  'approval',
  'delegation',
  'schedule',
  'external_write',
] as const;
export const ACTION_STATUSES = [
  'completed',
  'approved',
  'denied',
  'expired',
  'failed',
  'running',
] as const;

export type AgentActionCategory = (typeof ACTION_CATEGORIES)[number];
export type AgentActionStatus = (typeof ACTION_STATUSES)[number];

export const isActionCategory = (value: unknown): value is AgentActionCategory =>
  ACTION_CATEGORIES.some((category) => category === value);
export const isActionStatus = (value: unknown): value is AgentActionStatus =>
  ACTION_STATUSES.some((status) => status === value);

export type AgentAction = {
  action_id: string;
  timestamp: string;
  agent_name: string;
  room_id: string | null;
  thread_id: string | null;
  event_id: string | null;
  requester_user_id: string | null;
  category: AgentActionCategory;
  tool_name: string | null;
  status: AgentActionStatus;
  summary: string;
  redacted_args_preview: string | null;
  source_kind: string;
};

export const isRedactedAction = (action: AgentAction) => action.summary === '[redacted]';

export const visibleActionRoomId = (action: AgentAction) =>
  isRedactedAction(action) ? undefined : action.room_id;

export const isPendingApprovalAction = (action: AgentAction) =>
  action.category === 'approval' && action.status === 'running';

export type AgentActionDetail = AgentAction & {
  redacted_result_preview: string | null;
  redacted_error_preview: string | null;
  duration_ms: number | null;
  metadata: Record<string, unknown>;
};

export type AgentActionListResponse = {
  items: AgentAction[];
  next_cursor: string | null;
  has_more: boolean;
};

export type AgentActionFilters = {
  room_id?: string;
  agent_name?: string;
  category?: AgentActionCategory;
  status?: AgentActionStatus;
  since?: string;
  until?: string;
  q?: string;
  limit?: number;
};
