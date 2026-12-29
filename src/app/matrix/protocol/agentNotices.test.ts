import { expect, it } from 'vitest';
import { readAgentNotice } from './agentNotices';
import { readTriggerWake } from './triggerWake';

const body = '  @mindroom_helper:example.org Check the weather\n\n```json\n{"rain":true}\n```\n';
const scheduled = {
  msgtype: 'm.text',
  'com.mindroom.source_kind': 'scheduled',
  'io.mindroom.scheduled_task_id': 'task-weather',
  'm.relates_to': { rel_type: 'm.thread', event_id: '$forecast' },
  body,
};

it('classifies a scheduled thread wake without parsing it as a trigger', () => {
  expect(readAgentNotice(scheduled, 42)).toMatchObject({ kind: 'scheduled-wake' });
  expect(readTriggerWake(scheduled)).toBeNull();
});

it.each([
  { msgtype: 'm.notice' },
  {
    msgtype: 'm.file',
    url: 'mxc://example.org/prompt',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  },
  { 'com.mindroom.source_kind': undefined, body: 'Scheduled task: Check the weather' },
  { 'com.mindroom.source_kind': 'silent_scheduled' },
  { 'io.mindroom.scheduled_task_id': undefined },
  { 'io.mindroom.scheduled_task_id': ' \t' },
  { 'm.relates_to': undefined },
  { 'm.relates_to': { rel_type: 'm.reference', event_id: '$forecast' } },
  { 'm.relates_to': { rel_type: 'm.thread', event_id: ' ' } },
  { body: ' \n' },
  { 'io.mindroom.stream_status': 'streaming' },
  { 'io.mindroom.ai_run': { version: 1, status: 'failed' } },
])('leaves a non-wake unclassified: %j', (override) => {
  expect(readAgentNotice({ ...scheduled, ...override }, 42)).toBeNull();
});
