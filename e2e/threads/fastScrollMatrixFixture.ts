import { expect, type Page } from '@playwright/test';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';

const ROOM = '!sample-field-notes:localhost';
const USER = '@sample_reader:localhost';
// A joined, same-homeserver mindroom_ identity is trusted by useThreadTurnFolds.
const AGENT = '@mindroom_sample_scout:localhost';
const ROOT = '$sample_root';
const TAIL = 'End of the sample field notebook.';
const TURNS = 24;

const FIELD_NOTE =
  'The gravel path bends around a shallow pool. Several reeds lean toward the boardwalk. ' +
  'The next marker stands beside a low stone wall. The blue flag is easy to see from the gate.';

const htmlNote = (body: string, formatted_body: string) => ({
  body,
  format: 'org.matrix.custom.html',
  formatted_body,
});

function variety(turn: number, note: number) {
  const title = `Field note ${turn + 1}.${note + 1}`;
  switch (note) {
    case 0:
      return { body: `${title}: the gate is open.` };
    case 1:
      return { body: `${title}\n\n${`${FIELD_NOTE} `.repeat(2).trim()}` };
    case 2: {
      const paragraphs = Array.from({ length: 5 + (turn % 3) }, () => FIELD_NOTE);
      return htmlNote(
        [title, ...paragraphs].join('\n\n'),
        `<p>${title}</p>${paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join('')}`
      );
    }
    case 3: {
      const items = Array.from(
        { length: 5 + (turn % 4) },
        (_, i) => `Marker ${i + 1}: a painted stake stands beside the edge of the boardwalk.`
      );
      return htmlNote(
        `${title}\n${items.map((item) => `- ${item}`).join('\n')}`,
        `<p>${title}</p><ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`
      );
    }
    case 4: {
      const lines = Array.from(
        { length: turn % 4 < 2 ? 23 : 8 },
        (_, i) => `marker_${i + 1} = "sample-stake"`
      ).join('\n');
      return htmlNote(`${title}\n\n${lines}`, `<p>${title}</p><pre><code>${lines}</code></pre>`);
    }
    case 5: {
      const labels = Array.from(
        { length: turn % 8 === 3 ? 52 : 4 + (turn % 7) },
        (_, i) => `Stake ${i + 1}`
      );
      return htmlNote(
        `${title}\n${labels.join('\n')}`,
        `<p>${title}</p><table><thead><tr><th>Marker</th><th>Sample condition</th></tr></thead><tbody>${labels
          .map((label) => `<tr><td>${label}</td><td>Clear at noon</td></tr>`)
          .join('')}</tbody></table>`
      );
    }
    default:
      return { body: `${title}: please summarize the markers on this leg.` };
  }
}

function threadFixture() {
  const events: MatrixEventJson[] = [];
  const rowlessIds: string[] = [];
  let previous = ROOT;
  const add = (
    event_id: string,
    sender: string,
    content: MatrixEventJson['content'],
    type = 'm.room.message'
  ) => {
    events.push({
      event_id,
      sender,
      type,
      content,
      room_id: ROOM,
      origin_server_ts: Date.UTC(2026, 5, 1, 12) + events.length * 1_000,
    });
  };
  const note = (id: string, sender: string, content: MatrixEventJson['content']) => {
    add(id, sender, {
      msgtype: 'm.text',
      ...content,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: ROOT,
        is_falling_back: true,
        'm.in_reply_to': { event_id: previous },
      },
    });
    previous = id;
  };
  add(ROOT, USER, { msgtype: 'm.text', body: 'Sample field notebook' });
  for (let turn = 0; turn < TURNS; turn += 1) {
    // Pair the rich rows with a reader's prompt: trusted agent rows are not cropped to
    // the outer long-message fold. Never put three replies before the next prompt here.
    for (const i of [0, 1, 2, 3, 4, 5, 6]) {
      const richAgentReply = i === 2 || i === 5 || i === (turn % 2 ? 4 : 3);
      note(`$sample_note_${turn}_${i}`, richAgentReply ? AGENT : USER, variety(turn, i));
    }
    for (let step = 0; step < 3 + (turn % 4); step += 1) {
      note(`$sample_work_${turn}_${step}`, AGENT, { body: `Checking sample marker ${step + 1}.` });
    }
    const answerId = `$sample_answer_${turn}`;
    note(answerId, AGENT, { body: 'The markers on this leg are in the notebook.' });
    // Consecutive replacements are an already completed streaming chain. Reactions annotate
    // the original message, not its latest replacement.
    const edits = 8 + (turn % 13);
    for (let revision = 1; revision <= edits; revision += 1) {
      const editId = `$sample_edit_${turn}_${revision}`;
      const body = `Notebook summary: ${FIELD_NOTE} Sample revision ${revision}.`;
      rowlessIds.push(editId);
      add(editId, AGENT, {
        msgtype: 'm.text',
        body: `* ${body}`,
        'm.new_content': { msgtype: 'm.text', body },
        'm.relates_to': { rel_type: 'm.replace', event_id: answerId },
      });
      if (revision % 5 === 0) {
        const reactionId = `$sample_reaction_${turn}_${revision}`;
        rowlessIds.push(reactionId);
        add(
          reactionId,
          USER,
          {
            'm.relates_to': {
              rel_type: 'm.annotation',
              event_id: answerId,
              key: ['✓', '○', '△', '☆'][revision / 5 - 1],
            },
          },
          'm.reaction'
        );
      }
    }
  }
  note('$sample_tail', USER, { body: TAIL });
  return { events, rowlessIds };
}

export async function startFastScrollFixture() {
  const { events, rowlessIds } = threadFixture();
  const mock = await startMockMatrixServer(events, {
    roomId: ROOM,
    roomName: 'Sample Field Notes',
    userId: USER,
    otherUserId: AGENT,
    otherDisplayName: 'Sample Scout',
    handleRequest: (_req, res, url, cors) => {
      // Simulate the server's recursive relations page; the untyped root lookup includes the
      // edits and reactions on replies, not just direct m.thread relations.
      if (!decodeURIComponent(url.pathname).endsWith(`/relations/${ROOT}`)) return false;
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chunk: events.slice(1).reverse(), recursion_depth: 2 }));
      return true;
    },
  });
  const open = async (page: Page) => {
    const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
    await page.addLocatorHandler(setup, () =>
      setup.getByRole('button', { name: 'Not now' }).click()
    );
    await page.addLocatorHandler(page.locator('[data-tour-offer-action="dismiss"]'), (button) =>
      button.click()
    );
    const sessionId = `${mock.baseUrl}|${USER}`;
    const session = {
      sessionId,
      baseUrl: mock.baseUrl,
      userId: USER,
      deviceId: 'E2EDEVICE',
      accessToken: 'fake-sample-token',
      lastUsedAt: Date.now(),
    };
    await page.addInitScript(
      (store) => localStorage.setItem('mindroom_multi_account_store', store),
      JSON.stringify({ version: 1, activeSessionId: sessionId, sessions: [session] })
    );
    await page.goto(`/home/${encodeURIComponent(ROOM)}?threadId=${encodeURIComponent(ROOT)}`);
    await expect(page.getByText(TAIL, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  };
  return { rowlessIds, open, close: mock.close };
}
