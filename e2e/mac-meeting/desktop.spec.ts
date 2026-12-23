import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { lobbyEvents, type AgentStack } from '../helpers/agentStack';
import { loginWithPassword } from '../helpers/auth';

type Turn = { sender: string; speaker?: 'others'; text?: string };
// On the hosted base.en model the synthesized "penguin" sometimes splits as "pen when".
// Require the entire distinctive sentence in both live and saved lanes either way.
const micSentence = /the purple (?:penguin|pen when) carries a velvet suitcase/i;
const appSentence = /the golden otter juggles (?:seven|7) silver spoons/i;

test('native meeting lanes become live and saved named turns', async () => {
  const runner = process.env.RUNNER_TEMP;
  if (!runner) throw new Error('Missing RUNNER_TEMP');
  const work = path.join(runner, 'mac-meeting');
  const evidence = path.join(work, 'evidence', 'desktop');
  mkdirSync(evidence, { recursive: true });
  const stack = JSON.parse(readFileSync(path.join(work, 'stack', 'slot-0', 'state.json'), 'utf8')) as AgentStack;
  const ready = path.join(work, 'desktop-meeting.pid');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'MINDROOM_DESKTOP_TEST' && key !== 'ELECTRON_RUN_AS_NODE')
      env[key] = value;
  }
  env.MINDROOM_DESKTOP_USER_DATA = mkdtempSync(path.join(work, 'desktop-profile-'));
  execFileSync('open', ['-n', path.join(work, 'Test Meeting.app'), '--args', ready], { timeout: 10_000 });
  await expect.poll(() => existsSync(ready)).toBe(true);
  const pid = readFileSync(ready, 'utf8').trim();
  const app = await electron.launch({ args: [process.cwd()], env, timeout: 30_000 });
  const page = await app.firstWindow();
  let checkpoint = 'sign in';
  try {
    const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
    await page.addLocatorHandler(setup, () => setup.getByRole('button', { name: 'Not now' }).click());
    await loginWithPassword(page, {
      homeserver: stack.homeserver,
      username: stack.tester.username,
      password: stack.tester.password,
      baseUrl: 'capacitor://localhost',
      showToolCalls: false,
    });
    await page.goto(`capacitor://localhost/home/${encodeURIComponent(stack.rooms.lobby)}`);
    const menu = page.locator('[data-room-more-options]');
    await expect(menu).toBeVisible();
    await page.screenshot({ path: path.join(evidence, '01-room.png') });
    console.log('::notice title=Stage B desktop::Signed in and opened the real agent-stack lobby');
    await page.exposeFunction('probeNativeEvent', (event: unknown) => {
      appendFileSync(path.join(evidence, 'native-events.jsonl'), `${JSON.stringify(event)}\n`);
    });
    await page.evaluate(() => {
      const send = (window as Window & { probeNativeEvent: (event: unknown) => Promise<void> }).probeNativeEvent;
      window.mindroomDesktop?.meetingCapture?.subscribe((event) => {
        if (event.type === 'status') return;
        if (event.type === 'session-ended') document.documentElement.dataset.probeSessionEnded = event.reason;
        // Observe real preload events without changing them or logging audio payloads.
        const summary = event.type === 'audio-stretch'
          ? { type: event.type, source: event.source, durationMs: event.durationMs }
          : event;
        void send(summary).catch(() => undefined);
      });
    });
    checkpoint = 'native consent';
    await menu.click();
    await page.getByRole('menuitem', { name: 'Transcribe a meeting' }).click();
    const parent = String(app.process().pid);
    const findHelper = () => {
      try {
        return execFileSync('pgrep', ['-P', parent, '-f', 'mindroom-meeting-helper'], {
          encoding: 'utf8', timeout: 3000,
        }).trim();
      } catch {
        return '';
      }
    };
    await expect.poll(findHelper).toMatch(/^\d+$/);
    const click = spawnSync(path.join(work, 'click'), [
      findHelper(), 'Transcribe', 'Select an app', `Test Meeting (${pid})`,
      'Choose who can read them', 'Shared · Lobby',
    ], { encoding: 'utf8', timeout: 55_000 });
    const ax = (click.stdout ?? '') + (click.stderr ?? '');
    writeFileSync(path.join(evidence, 'ax.txt'), ax);
    console.log(`::notice title=Stage B native consent::${ax.split('Prompt AX dump:', 1)[0]?.trim().replaceAll('\n', ' | ').slice(0, 3500)}`);
    if (click.status !== 0) {
      console.log(ax);
      throw new Error(`Native consent automation failed (${click.status}): ${click.error?.message ?? 'see ax.txt'}`);
    }
    checkpoint = 'live transcript';
    const strip = page.locator('[data-meeting-capture]');
    await expect(strip.getByRole('status')).toHaveText('Recording');
    // The external capture's onReady opens this panel itself in the selected room.
    const live = page.getByTestId('live-transcript-panel').getByRole('log');
    const liveNames = page.locator('[data-live-transcript-name]');
    const otherLive = liveNames.filter({ hasText: /^Others$/ });
    await expect(live.locator('li').filter({ has: liveNames, hasNot: otherLive, hasText: micSentence }).first())
      .toBeVisible({ timeout: 90_000 });
    await expect(live.locator('li').filter({ has: otherLive, hasText: appSentence }).first())
      .toBeVisible({ timeout: 60_000 });
    await page.screenshot({ path: path.join(evidence, '02-live.png') });
    console.log('::notice title=Stage B live::Both fixture sentences appeared under their respective speaker labels');
    checkpoint = 'Stop and delivery';
    await strip.getByRole('button', { name: 'Stop transcription' }).click();
    try {
      await page.waitForFunction(() => document.documentElement.dataset.probeSessionEnded, undefined, { timeout: 10_000 });
    } catch {
      const helper = findHelper();
      if (helper) {
        const sample = spawnSync('sample', [helper, '3', '-file', path.join(evidence, 'stop-sample.txt')],
          { encoding: 'utf8', timeout: 20_000 });
        writeFileSync(path.join(evidence, 'stop-sample.log'), (sample.stdout ?? '') + (sample.stderr ?? ''));
      }
      console.log('::warning title=Stage B Stop::No session-ended within 10 seconds');
    }
    await expect(strip.getByRole('status')).toHaveText(/^Transcript saved(?: with gaps)?$/, { timeout: 90_000 });
    await strip.getByRole('button', { name: 'Open transcript' }).click();

    checkpoint = 'Matrix API';
    const events = await lobbyEvents(stack);
    const message = events.find((event) => event.content['io.mindroom.call_transcript']);
    if (!message) throw new Error('Matrix API has no finished transcript event');
    const { turns } = message.content['io.mindroom.call_transcript'] as { turns: Turn[] };
    const self = turns.filter((turn) => turn.speaker !== 'others' && turn.sender === stack.tester.userId);
    const others = turns.filter((turn) => turn.speaker === 'others' && turn.sender === stack.tester.userId);
    const words = (lane: Turn[]) => lane.flatMap((turn) => turn.text ?? []).join(' ');
    expect(words(self)).toMatch(micSentence);
    expect(words(self)).not.toMatch(appSentence);
    expect(words(others)).toMatch(appSentence);
    expect(words(others)).not.toMatch(micSentence);
    writeFileSync(path.join(evidence, 'matrix-transcript.json'), JSON.stringify({
      eventId: message.event_id, recorder: stack.tester.userId, turns,
    }, null, 2));
    console.log('::notice title=Stage B Matrix API::Recorder has the mic sentence; Others has the app sentence');

    checkpoint = 'reload and reopen';
    const card = page.locator(`[data-message-id="${message.event_id}"] [data-call-transcript]`);
    await expect(card).toBeVisible();
    await page.reload();
    const reopen = page.getByRole('button', { name: 'Notes and transcript', exact: true });
    await reopen.click();
    await expect(card).toBeVisible();
    const names = card.locator('[data-call-transcript-name]');
    if (!(await names.first().isVisible())) await card.getByRole('button', { name: /Transcript/ }).click();
    await expect(card).toContainText(micSentence);
    await expect(card).toContainText(appSentence);
    const othersName = page.locator('[data-call-transcript-name]').filter({ hasText: /^Others$/ });
    const groups = card.locator('[data-call-transcript-group]');
    await expect(groups.filter({ has: othersName, hasText: appSentence }).first()).toBeVisible();
    await expect(groups.filter({ hasNot: othersName, hasText: micSentence }).first()).toBeVisible();
    await page.screenshot({ path: path.join(evidence, '03-saved-after-reload.png') });
    console.log('::notice title=Stage B saved::Reopened the finished transcript after reloading Electron');
  } catch (error) {
    writeFileSync(path.join(evidence, 'failed-stage.txt'), `${checkpoint}\n`);
    console.log(`::notice title=Stage B failure checkpoint::${checkpoint}`);
    await page.screenshot({ path: path.join(evidence, 'failure.png'), timeout: 5000 }).catch(() => undefined);
    throw error;
  } finally {
    // A blocked native helper used to hold teardown until CI killed the reporter.
    const child = app.process();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      app.close().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); }),
    ]);
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    try { process.kill(Number(pid), 'SIGTERM'); } catch { /* Already closed. */ }
  }
});
