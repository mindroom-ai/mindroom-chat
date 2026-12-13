import type { AgentAction, AgentActionDetail } from './agentAuditTypes';

export const roomId = '!workshop:example.test';
export const userId = '@reader:example.test';

export const action: AgentAction = {
  action_id: 'tool:fixture:1',
  timestamp: '2026-12-01T12:00:00Z',
  agent_name: 'Workshop helper',
  room_id: roomId,
  thread_id: null,
  event_id: null,
  requester_user_id: userId,
  category: 'tool_call',
  tool_name: 'read_checklist',
  status: 'completed',
  summary: 'Read the checklist',
  redacted_args_preview: '<img src="fixture" onerror="alert(1)">',
  source_kind: 'tool',
};

export const detail: AgentActionDetail = {
  ...action,
  redacted_result_preview: '<script>alert(2)</script>',
  redacted_error_preview: '<strong>fixture error</strong>',
  duration_ms: 12,
  metadata: { note: '<iframe src="fixture"></iframe>' },
};

export const page = (items: AgentAction[], cursor: string | null = null) =>
  Response.json({ items, next_cursor: cursor, has_more: cursor !== null });
