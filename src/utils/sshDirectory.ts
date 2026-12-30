import type { HostConfig } from '../types';

const MAX_REPORT_LENGTH = 16 * 1024;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const OSC = /(?:\x1b\]|\x9d)([^\x07\x1b\x9c\r\n]*)(?:\x07|\x1b\\|\x9c)/g;
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

function usableDirectory(path: string): boolean {
  return (
    (path.startsWith('/') || path === '~' || path.startsWith('~/')) &&
    !/^\/(?:\/|[a-z]:[\\/])/i.test(path) &&
    !CONTROL.test(path) &&
    path.length <= MAX_REPORT_LENGTH
  );
}

/** Track live SSH output only. Replayed scrollback must never change the next login. */
export class SshDirectoryTracker {
  private readonly decoder = new TextDecoder();
  private pending = '';
  private reported = false;
  private remoteName?: string;

  constructor(
    private readonly username: string,
    public directory?: string,
  ) {}

  feed(bytes: Uint8Array): void {
    const text = this.pending + this.decoder.decode(bytes, { stream: true });
    let consumed = 0;
    // A shell may split an OSC sequence, its terminator, or a UTF-8 character across packets.
    for (const match of text.matchAll(OSC)) {
      consumed = match.index + match[0].length;
      const data = match[1];
      if (data.startsWith('7;')) {
        const uri = /^7;file:\/\/([^/]*)(\/.*)$/i.exec(data);
        if (!uri || uri[2].length > MAX_REPORT_LENGTH) continue;
        try {
          this.report(decodeURIComponent(uri[2]), uri[1]);
        } catch {
          // Invalid percent encoding cannot identify a directory.
        }
      } else if (data.startsWith('1337;CurrentDir=')) {
        this.report(data.slice('1337;CurrentDir='.length));
      } else if (!this.reported && /^[02];/.test(data)) {
        this.fromPrompt(data.slice(2), true);
      }
    }
    const start = Math.max(consumed, text.lastIndexOf('\r') + 1, text.lastIndexOf('\n') + 1);
    this.pending = text.slice(Math.max(start, text.length - MAX_REPORT_LENGTH));
    if (this.reported) {
      // Only an incomplete escape can matter now. Avoid retaining ordinary command output.
      const escape = Math.max(this.pending.lastIndexOf('\x1b]'), this.pending.lastIndexOf('\x9d'));
      this.pending = escape >= 0
        ? this.pending.slice(escape)
        : this.pending.endsWith('\x1b') ? '\x1b' : '';
    } else if (this.pending.includes('@')) {
      this.fromPrompt(this.pending.replace(CSI, ''), false);
    }
  }

  private report(path: string, name = ''): void {
    if (!usableDirectory(path) || !path.startsWith('/') || !this.acceptHost(name)) return;
    this.reported = true;
    this.directory = path;
  }

  private acceptHost(name: string): boolean {
    // The login address may be an IP or an alias. Pin the first shell hostname per session.
    if (!name || name === 'localhost') return true;
    if (!/^[\w.-]+$/.test(name)) return false;
    const lower = name.toLowerCase();
    const known = this.remoteName;
    // Prompts often use the short name while OSC 7 uses the fully qualified name.
    if (!known || (!known.includes('.') && lower.startsWith(known + '.'))) {
      this.remoteName = lower;
      return true;
    }
    return known === lower || (!lower.includes('.') && known.startsWith(lower + '.'));
  }

  private fromPrompt(line: string, title: boolean): void {
    const match = title
      ? /^([^@\s]+)@([\w.-]+): ?(.+)$/.exec(line)
      : /^(?:\([^)]+\) )?([^@\s]+)@([\w.-]+): ?(.+)[$#%] *$/.exec(line) ??
        /^\[([^@\s]+)@([\w.-]+) (.+)\][$#] *$/.exec(line) ??
        /^([^@\s]+)@([\w.-]+) (.+) [%#] *$/.exec(line);
    if (!match || match[1] !== this.username) return;
    const path = match[3];
    if (usableDirectory(path) && !/[$#%] /.test(path) && this.acceptHost(match[2])) {
      this.directory = path;
    }
  }
}

/** Only the one-off SSH request gets the restore command, never the stored host config. */
export function withLoginDirectory(host: HostConfig, directory: string): HostConfig {
  if (!usableDirectory(directory)) return host;
  const startup = host.startupCommand?.trim();
  if (directory === '~' && !startup) return host;
  // Keep shell metacharacters literal, including quotes and backslashes in file names.
  const quote = (value: string) => "'" + value.replace(/['\\]/g, (ch) => "'\\" + ch + "'") + "'";
  const target =
    directory === '~'
      ? '"$HOME"'
      : directory.startsWith('~/')
        ? '"$HOME"/' + quote(directory.slice(2))
        : quote(directory);
  const change = 'cd -- ' + target + ' 2>/dev/null || :';
  // Read the entire compound command before starting an interactive program (e.g. tmux).
  const startupCommand = startup ? '{\n' + startup + '\n}; ' + change : change;
  if (new TextEncoder().encode(startupCommand).length >= 4096) return host;
  return { ...host, startupCommand };
}
