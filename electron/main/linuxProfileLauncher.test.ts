import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createLinuxProfileLauncher, linuxProfileDesktopName } from './linuxProfileLauncher';

it('keeps the installed launcher ID for Default and gives secondaries separate IDs', () => {
  expect(linuxProfileDesktopName('default')).toBe('mindroom-chat.desktop');
  expect(linuxProfileDesktopName('work')).toBe('mindroom-chat-work.desktop');
  expect(linuxProfileDesktopName('school')).toBe('mindroom-chat-school.desktop');
});

it('publishes a matching desktop entry, safely encodes user values and removes only its own entry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-profile-launcher-'));
  try {
    const launcher = createLinuxProfileLauncher('work', root, root, [
      '/opt/MindRoom $100.AppImage',
      ['--profile=work'],
    ]);
    const image = Buffer.from('icon bytes');
    launcher.update('Work\nExec=unexpected', image);
    const applications = path.join(root, 'applications');
    const ownEntry = path.join(applications, 'mindroom-chat-work.desktop');
    const contents = fs.readFileSync(ownEntry, 'utf8');
    expect(contents).toContain(`\nName=MindRoom Chat (Work\\nExec=unexpected)\n`);
    expect(contents).toContain('\nExec="/opt/MindRoom \\\\$100.AppImage" "--profile=work"\n');
    expect(contents).toContain(`\nIcon=${path.join(root, 'profile-dock.png')}\n`);
    expect(contents).toContain('\nStartupWMClass=mindroom-chat-work\n');
    expect(fs.readFileSync(path.join(root, 'profile-dock.png'))).toEqual(image);
    launcher.update('Operations', image);
    expect(fs.readFileSync(ownEntry, 'utf8')).toContain('\nName=MindRoom Chat (Operations)\n');
    fs.writeFileSync(path.join(applications, 'mindroom-chat.desktop'), 'primary');
    launcher.close();
    expect(fs.readdirSync(applications)).toEqual(['mindroom-chat.desktop']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
