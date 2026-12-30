import { describe, expect, it } from 'vitest';
import { SshDirectoryTracker, withLoginDirectory } from '../utils/sshDirectory';
import type { HostConfig } from '../types';

const encoder = new TextEncoder();
const host: HostConfig = {
  id: 'demo',
  username: 'dev',
  host: 'node.example',
  port: 22,
  name: 'Demo',
  group: '',
  auth: { type: 'privateKey' },
  updatedAt: 0,
};

describe('SSH working directory', () => {
  it('uses standard directory reports over abbreviated titles and prompts, even across byte boundaries', () => {
    const tracker = new SshDirectoryTracker('dev');
    const bytes = encoder.encode(
      '\x1b]0;dev@node: ~/app\x07\x1b]7;file://node.example/srv/中文%20app\x1b\\dev@node:~/app$ ',
    );
    for (const byte of bytes) tracker.feed(Uint8Array.of(byte));
    expect(tracker.directory).toBe('/srv/中文 app');
    tracker.feed(encoder.encode('\r\n\x1b]1337;CurrentDir=/opt/bin\x07'));
    expect(tracker.directory).toBe('/opt/bin');
  });

  it('only uses full paths in familiar login prompts or shell titles', () => {
    const tracker = new SshDirectoryTracker('dev');
    tracker.feed(encoder.encode('cd /wrong\r\n/srv/printed\r\n[dev@node abbreviated]$ '));
    expect(tracker.directory).toBeUndefined();
    tracker.feed(encoder.encode('\r\n\x1b]2;dev@node: /var/www\x07'));
    expect(tracker.directory).toBe('/var/www');
    tracker.feed(encoder.encode('\r\n(dev) dev@node:~/projects$ '));
    tracker.feed(encoder.encode('cd /missing\r\ncd: no such directory\r\n'));
    tracker.feed(encoder.encode('root@node:/root# \r\ndev@nested:/elsewhere$ '));
    expect(tracker.directory).toBe('~/projects');
  });

  it.each([
    ['[dev@node /srv/service]$ ', '/srv/service'],
    ['dev@node ~/projects % ', '~/projects'],
    ['dev@node:/usr/src#', '/usr/src'],
  ])('reads the path in %s', (line, expected) => {
    const tracker = new SshDirectoryTracker('dev');
    tracker.feed(encoder.encode(line));
    expect(tracker.directory).toBe(expected);
  });

  it('ignores malformed URLs, control characters, and other remote hosts', () => {
    const tracker = new SshDirectoryTracker('dev');
    tracker.feed(encoder.encode('\x1b]7;file://one/safe\x07'));
    for (const value of [
      'file://two/other',
      'file://one/invalid%ZX',
      'file:///bad%0Aline',
      'https://one/path',
    ]) {
      tracker.feed(encoder.encode('\x1b]7;' + value + '\x07'));
    }
    expect(tracker.directory).toBe('/safe');
  });

  it('keeps directory names literal and preserves the original login command', () => {
    const config = { ...host, startupCommand: 'cd /default && echo ready' };
    const request = withLoginDirectory(config, "/srv/project's $(echo literal); test");
    expect(request.startupCommand).toContain("cd -- '/srv/project'\\''s $(echo literal); test'");
    expect(request.startupCommand).toMatch(/cd \/default && echo ready[\s\S]+cd --/);
    expect(config.startupCommand).toBe('cd /default && echo ready');
    for (const invalid of [
      'relative',
      '~other/user',
      '/dir\nnext',
      '/dir\x1b',
      '/C:/data',
      '//server/share',
      '/' + 'a'.repeat(5000),
    ]) {
      expect(withLoginDirectory(config, invalid)).toBe(config);
    }
  });
});
