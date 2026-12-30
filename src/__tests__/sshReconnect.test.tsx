import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shellService, useShellStore } from '../core/shellService';
import { pluginKernel } from '../kernel/PluginKernel';
import { layoutService } from '../layout/layoutStore';
import { WorkspaceCanvas } from '../layout/WorkspaceCanvas';
import { resetLightermKernelForTesting, terminalPlugin } from '../plugins';
import { registerLanguagePacks } from '../plugins/languages';
import type { SessionInfo } from '../types';

const prompt = 'Disconnected. Press Enter to reconnect.';
const enter = { key: 'Enter', code: 'Enter', keyCode: 13 };
const output = (sessionId: string, text: string) =>
  emit('terminal:output', { sessionId, dataBase64: btoa(text) });

function visibleLines(container: HTMLElement) {
  return Array.from(container.querySelectorAll('.xterm-rows > div'))
    .map((row) => row.textContent?.trimEnd())
    .filter(Boolean);
}

function sshSession(id: string): SessionInfo {
  return {
    id,
    kind: 'ssh',
    title: 'dev@example.test',
    cols: 100,
    rows: 30,
    status: 'connected',
    createdAt: Date.now(),
  };
}

beforeEach(async () => {
  window.localStorage.clear();
  resetLightermKernelForTesting();
  pluginKernel.provideCoreService('core:shell', shellService);
  pluginKernel.provideCoreService('core:layout', layoutService);
  registerLanguagePacks();
  pluginKernel.register(terminalPlugin);
  await pluginKernel.start();
});

it('updates the disconnect notice when the preferred language changes without replacing the terminal', async () => {
  const languages = vi.spyOn(navigator, 'languages', 'get');
  const language = vi.spyOn(navigator, 'language', 'get');
  const prefer = (...tags: string[]) => {
    languages.mockReturnValue(tags);
    language.mockReturnValue(tags[0]);
    fireEvent(window, new Event('languagechange'));
  };
  try {
    await shellService.quickConnectSsh('dev@example.test');
    const { container } = render(<WorkspaceCanvas />);
    prefer('zh-CN');
    const input = container.querySelector('.xterm textarea')!;
    await act(() => shellService.sendTextToActiveSession('exit', true));
    const notice = screen.getByRole('status');
    expect(notice.textContent).toBe('连接已断开，按 Enter 重新连接');
    for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant-CN']) {
      prefer(tag);
      expect(notice.lang).toBe('zh-Hant');
      expect(notice.textContent).toBe('連線已中斷，按 Enter 重新連線');
    }
    for (const tag of ['zh', 'zh-SG', 'zh-Hans-HK']) {
      prefer(tag);
      expect(notice.lang).toBe('zh-Hans');
      expect(notice.textContent).toBe('连接已断开，按 Enter 重新连接');
    }
    for (const tag of ['en-GB', 'fr-FR', 'invalid locale']) {
      prefer(tag, 'zh-CN');
      expect(notice.lang).toBe('en');
      expect(notice.textContent).toBe(prompt);
    }
    expect(container.querySelector('.xterm textarea')).toBe(input);
    fireEvent.keyDown(input, enter);
    expect(screen.queryByRole('status')).toBeNull();
  } finally {
    languages.mockRestore();
    language.mockRestore();
  }
});

it('supports exit and Ctrl+D in the SSH preview', async () => {
  await shellService.quickConnectSsh('dev@example.test');
  const { container } = render(<WorkspaceCanvas />);
  await act(() => shellService.sendTextToActiveSession('exit', true));
  expect(screen.queryByText(prompt)).toBeTruthy();
  fireEvent.keyDown(container.querySelector('.xterm textarea')!, enter);
  await waitFor(() => expect(screen.queryByText(prompt)).toBeNull());
  await act(() => shellService.sendTextToActiveSession('\x04'));
  expect(screen.queryByText(prompt)).toBeTruthy();
});

it('keeps the working directory through a preview SSH reconnect', async () => {
  await shellService.quickConnectSsh('dev@example.test');
  const { container } = render(<WorkspaceCanvas />);
  await act(() => shellService.sendTextToActiveSession('cd /srv/logs', true));
  await act(() => shellService.sendTextToActiveSession('\x04'));
  fireEvent.keyDown(container.querySelector('.xterm textarea')!, enter);
  await waitFor(() => expect(screen.queryByText(prompt)).toBeNull());
  await act(() => shellService.sendTextToActiveSession('pwd', true));
  await waitFor(() => expect(visibleLines(container)).toContain('/srv/logs'));
});

describe('SSH terminal reconnection', () => {
  const connect = vi.fn();
  const write = vi.fn();
  const close = vi.fn();

  beforeEach(async () => {
    connect.mockReset().mockReturnValueOnce(sshSession('ssh-1'));
    write.mockReset();
    close.mockReset();
    mockIPC(
      (cmd, args) => {
        if (cmd === 'terminal_create_ssh') return connect(args);
        if (cmd === 'terminal_create_local') return { ...sshSession('local'), kind: 'local' };
        if (cmd === 'terminal_write') return write(args);
        if (cmd === 'terminal_close') return close(args);
      },
      { shouldMockEvents: true },
    );
    await shellService.quickConnectSsh('dev@example.test:2222');
  });

  afterEach(() => {
    clearMocks();
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  });

  it('does not show the SSH prompt for a local shell exit', async () => {
    await shellService.createLocalSession();
    render(<WorkspaceCanvas />);
    await act(() => emit('terminal:exit', { sessionId: 'local' }));
    expect(screen.queryByText(prompt)).toBeNull();
  });

  it('shows a temporary SSH disconnect prompt and pauses the focused cursor until reconnect', async () => {
    connect.mockReturnValueOnce(sshSession('ssh-2'));
    const { container } = render(<WorkspaceCanvas />);
    const input = container.querySelector<HTMLTextAreaElement>('.xterm textarea')!;
    input.focus();
    const cursor = () => container.querySelector('.xterm-cursor');
    await waitFor(() => expect(cursor()?.classList.contains('xterm-cursor-blink')).toBe(true));
    expect(screen.queryByText(prompt)).toBeNull();

    await act(() => emit('terminal:exit', { sessionId: 'ssh-1', exitCode: 0 }));
    const hint = screen.getByText(prompt);
    expect(hint.closest('[data-viewport-type="terminal.viewport"]')).toBeTruthy();
    await waitFor(() => expect(cursor()?.classList.contains('xterm-cursor-blink')).toBe(false));
    expect(useShellStore.getState().settings.cursorBlink).toBe(true);
    input.blur();
    fireEvent.mouseDown(hint);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, enter);
    expect(screen.queryByText(prompt)).toBeNull();
    await waitFor(() => expect(cursor()?.classList.contains('xterm-cursor-blink')).toBe(true));
    expect(visibleLines(container)).toEqual([]);
  });

  it('keeps a non-blinking cursor preference after a disconnect and reconnect', async () => {
    useShellStore.setState((s) => ({ settings: { ...s.settings, cursorBlink: false } }));
    connect.mockReturnValueOnce(sshSession('ssh-2'));
    const { container } = render(<WorkspaceCanvas />);
    const input = container.querySelector<HTMLTextAreaElement>('.xterm textarea')!;
    input.focus();
    await act(() => emit('terminal:status', { sessionId: 'ssh-1', status: 'disconnected' }));
    // A late output chunk can request a blinking cursor even after the connection is gone.
    await act(() => output('ssh-1', '\x1b[?12hbye'));
    await waitFor(() => expect(visibleLines(container)).toEqual(['bye']));
    await waitFor(() => expect(container.querySelector('.xterm-cursor-blink')).toBeNull());
    fireEvent.keyDown(input, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    await act(() => output('ssh-2', 'ready'));
    await waitFor(() => expect(visibleLines(container)).toEqual(['bye', 'ready']));
    expect(container.querySelector('.xterm-cursor')).toBeTruthy();
    expect(container.querySelector('.xterm-cursor-blink')).toBeNull();
  });

  it('restores the last reported SSH directory on Enter without changing the saved startup command', async () => {
    connect.mockReturnValueOnce(sshSession('ssh-2'));
    const { container } = render(<WorkspaceCanvas />);
    await act(() => output('ssh-1', '\x1b]7;file://example.test/home/dev\x07'));
    await act(() => output('ssh-1', '\x1b]7;file://example.test/srv/my%20'));
    await act(() => output('ssh-1', 'app/%E6%B5%8B%E8%AF%95\x1b\\'));
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    fireEvent.keyDown(container.querySelector('.xterm textarea')!, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    expect(connect.mock.calls[1][0].hostConfig.startupCommand).toContain("cd -- '/srv/my app/测试'");
    expect(shellService.getActiveSession()?.hostConfig?.startupCommand).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps same-host sessions separate and restores a prompt received before creation finished', async () => {
    const host = shellService.getActiveSession()!.hostConfig!;
    connect.mockImplementationOnce(async () => {
      await output('other', '\x1b[32mdev@box\x1b[0m:\x1b[34m~/work tree\x1b[0m$ ');
      return sshSession('other');
    });
    await shellService.createSshSession({ hostConfig: host });
    await output('ssh-1', '\x1b]1337;CurrentDir=/srv/main\x07');
    await emit('terminal:status', { sessionId: 'other', status: 'disconnected' });
    await emit('terminal:exit', { sessionId: 'ssh-1' });
    connect.mockReturnValueOnce(sshSession('other-2')).mockReturnValueOnce(sshSession('ssh-2'));
    await shellService.reconnectSshSession('other');
    await shellService.reconnectSshSession('ssh-1');
    expect(connect.mock.calls[2][0].hostConfig.startupCommand).toContain("\"$HOME\"/'work tree'");
    expect(connect.mock.calls[3][0].hostConfig.startupCommand).toContain("cd -- '/srv/main'");
    expect(host.startupCommand).toBeUndefined();
  });

  it('does not restore a directory on a different host or account after editing a host', async () => {
    const host = shellService.getActiveSession()!.hostConfig!;
    await output('ssh-1', '\x1b]7;file://box/srv/private\x07');
    await emit('terminal:exit', { sessionId: 'ssh-1' });
    const updated = { ...host, username: 'someone-else', startupCommand: 'echo ready' };
    useShellStore.setState({ hosts: [updated] });
    connect.mockReturnValueOnce(sshSession('ssh-2'));
    await shellService.reconnectSshSession('ssh-1');
    expect(connect.mock.calls[1][0].hostConfig).toEqual(updated);
  });

  it('keeps the last directory on failed retries and never accumulates restore commands', async () => {
    const host = { ...shellService.getActiveSession()!.hostConfig!, startupCommand: 'cd /default' };
    useShellStore.setState({ hosts: [host] });
    await output('ssh-1', '\x1b]7;file:///srv/project\x07');
    await emit('terminal:exit', { sessionId: 'ssh-1' });
    connect.mockRejectedValueOnce(new Error('Network unavailable'));
    await shellService.reconnectSshSession('ssh-1');
    connect.mockReturnValueOnce(sshSession('ssh-2'));
    await shellService.reconnectSshSession('ssh-1');
    expect(connect.mock.calls[2][0].hostConfig.startupCommand).toContain("cd -- '/srv/project'");
    expect(shellService.getActiveSession()?.hostConfig?.startupCommand).toBe('cd /default');

    await output('ssh-2', '\x1b]7;file:///opt/new\x07');
    await emit('terminal:exit', { sessionId: 'ssh-2' });
    connect.mockReturnValueOnce(sshSession('ssh-3'));
    await shellService.reconnectSshSession('ssh-2');
    const command = connect.mock.calls[3][0].hostConfig.startupCommand;
    expect(command).toContain("cd -- '/opt/new'");
    expect(command).not.toContain('/srv/project');
    expect(command.match(/cd \/default/g)).toHaveLength(1);
  });

  it('reconnects a dropped SSH shell in the same pane and routes input to the new session', async () => {
    connect.mockImplementationOnce(async () => {
      await emit('terminal:status', { sessionId: 'ssh-2', status: 'connecting' });
      return sshSession('ssh-2');
    });
    const { container } = render(<WorkspaceCanvas />);
    const pane = container.querySelector('[data-viewport-type="terminal.viewport"]')!;
    const input = pane.querySelector('textarea')!;
    await act(() => shellService.resizeSession('ssh-1', 120, 40));
    await act(() => emit('terminal:status', { sessionId: 'ssh-1', status: 'disconnected' }));
    expect(screen.getByText(prompt)).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Backspace', code: 'Backspace', keyCode: 8 });
    fireEvent.keyDown(input, enter);

    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    expect(connect).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hostConfig: expect.objectContaining({ username: 'dev', host: 'example.test', port: 2222 }),
        cols: 120,
        rows: 40,
      }),
    );
    expect(connect.mock.calls[1][0].hostConfig.startupCommand).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect(screen.queryByText(prompt)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.querySelectorAll('.xterm')).toHaveLength(1);
    expect(pane.isConnected).toBe(true);
    fireEvent.keyDown(pane.querySelector('textarea')!, enter);
    await waitFor(() => {
      expect(write).toHaveBeenCalledWith({ sessionId: 'ssh-2', dataBase64: btoa('\r') });
    });
  });

  it('keeps the old screen and appends early SSH output once on a new line', async () => {
    connect.mockImplementationOnce(async () => {
      await output('ssh-2', 'new login');
      return sshSession('ssh-2');
    });
    const { container } = render(<WorkspaceCanvas />);
    const input = container.querySelector('.xterm textarea')!;
    await act(() => output('ssh-1', 'previous output'));
    await waitFor(() => expect(visibleLines(container)).toEqual(['previous output']));
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    fireEvent.keyDown(input, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    await act(() => output('ssh-2', '\r\nnew prompt'));
    const expected = ['previous output', 'new login', 'new prompt'];
    await waitFor(() => expect(visibleLines(container)).toEqual(expected));
    expect(input.isConnected).toBe(true);

    fireEvent.click(screen.getByLabelText('Float dev@example.test'));
    await waitFor(() => expect(visibleLines(container)).toEqual(expected));
  });

  it('returns from an interrupted full-screen program to the previous shell history', async () => {
    connect.mockReturnValueOnce(sshSession('ssh-2'));
    const { container } = render(<WorkspaceCanvas />);
    const input = container.querySelector('.xterm textarea')!;
    await act(() =>
      output('ssh-1', 'one\r\ntwo\r\nthree\x1b[?1049h\x1b[?1;1000h\x1b[?25l\x1b[Heditor'),
    );
    await waitFor(() => expect(visibleLines(container)).toEqual(['editor']));
    await act(() => emit('terminal:status', { sessionId: 'ssh-1', status: 'disconnected' }));
    fireEvent.keyDown(input, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    await act(() => output('ssh-2', 'welcome'));
    await waitFor(() => expect(visibleLines(container)).toEqual(['one', 'two', 'three', 'welcome']));

    fireEvent.keyDown(input, { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 });
    await waitFor(() => {
      expect(write).toHaveBeenCalledWith({ sessionId: 'ssh-2', dataBase64: btoa('\x1b[A') });
    });
  });

  it('preserves scrollback across successive reconnects without duplicating history', async () => {
    const { container } = render(<WorkspaceCanvas />);
    const input = container.querySelector('.xterm textarea')!;
    const history = Array.from({ length: 32 }, (_, i) => 'line-' + i);
    await act(() => output('ssh-1', history.join('\r\n')));
    await waitFor(() => expect(visibleLines(container)).toContain('line-31'));
    expect(visibleLines(container)).not.toContain('line-0');
    for (const [previous, next] of [
      ['ssh-1', 'ssh-2'],
      ['ssh-2', 'ssh-3'],
    ]) {
      connect.mockReturnValueOnce(sshSession(next));
      await act(() => emit('terminal:exit', { sessionId: previous }));
      fireEvent.keyDown(input, enter);
      await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: previous }));
      await act(() => output(next, next));
    }
    await waitFor(() => {
      expect(visibleLines(container).slice(-3)).toEqual(['line-31', 'ssh-2', 'ssh-3']);
    });
    fireEvent.keyDown(input, { key: 'PageUp', code: 'PageUp', keyCode: 33, shiftKey: true });
    await waitFor(() => expect(visibleLines(container)[0]).toBe('line-0'));
  });

  it('restores both sessions if the pane was unmounted when the new login arrived', async () => {
    const first = render(<WorkspaceCanvas />);
    await act(() => output('ssh-1', 'original'));
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    connect.mockImplementationOnce(async () => {
      await output('ssh-2', 'second');
      return sshSession('ssh-2');
    });
    fireEvent.keyDown(first.container.querySelector('.xterm textarea')!, enter);
    first.unmount();
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    const { container } = render(<WorkspaceCanvas />);
    await waitFor(() => expect(visibleLines(container)).toEqual(['original', 'second']));
  });

  it('ignores duplicate exit events and Enter presses while connecting, then allows retry', async () => {
    let fail!: (reason: Error) => void;
    const pending = new Promise((_, reject) => {
      fail = reject;
    });
    connect.mockReturnValueOnce(pending);
    connect.mockReturnValueOnce(sshSession('ssh-3'));
    const { container } = render(<WorkspaceCanvas />);
    const input = container.querySelector('.xterm textarea')!;
    await act(() => output('ssh-1', 'last output'));
    await act(() => emit('terminal:status', { sessionId: 'ssh-1', status: 'error', message: 'EOF' }));
    expect(screen.getByText(prompt)).toBeTruthy();
    fireEvent.keyDown(input, enter);
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    fireEvent.keyDown(input, enter);
    expect(screen.queryByText(prompt)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => fail(new Error('Connection refused')));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Connection refused')).toBeTruthy();
    expect(screen.getByText(prompt)).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    await waitFor(() => expect(visibleLines(container)).toEqual(['last output']));

    fireEvent.keyDown(input, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    expect(screen.queryByText(prompt)).toBeNull();
    expect(screen.queryByText('Connection refused')).toBeNull();
    await act(() => output('ssh-3', 'back online'));
    await waitFor(() => expect(visibleLines(container)).toEqual(['last output', 'back online']));
  });

  it('keeps the prompt when a replacement exits before the SSH request returns', async () => {
    connect.mockImplementationOnce(async () => {
      await emit('terminal:exit', { sessionId: 'ssh-2', exitCode: 1 });
      return sshSession('ssh-2');
    });
    const { container } = render(<WorkspaceCanvas />);
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    fireEvent.keyDown(container.querySelector('.xterm textarea')!, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    expect(screen.queryByText(prompt)).toBeTruthy();
  });

  it('discards a pending reconnect if the user closes the tab first', async () => {
    let complete!: (info: SessionInfo) => void;
    let finishClose!: () => void;
    const pending = new Promise<SessionInfo>((resolve) => {
      complete = resolve;
    });
    const closing = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    connect.mockReturnValueOnce(pending);
    close.mockReturnValueOnce(closing);
    const { container } = render(<WorkspaceCanvas />);
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    fireEvent.keyDown(container.querySelector('.xterm textarea')!, enter);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByLabelText('Close dev@example.test'));
    await act(async () => complete(sshSession('ssh-2')));
    await act(async () => finishClose());

    expect(close.mock.calls).toEqual([[{ sessionId: 'ssh-1' }], [{ sessionId: 'ssh-2' }]]);
    expect(shellService.listSessions()).toHaveLength(0);
    expect(container.querySelector('.xterm')).toBeNull();
  });
});
