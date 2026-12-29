import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shellService } from '../core/shellService';
import { pluginKernel } from '../kernel/PluginKernel';
import { layoutService } from '../layout/layoutStore';
import { WorkspaceCanvas } from '../layout/WorkspaceCanvas';
import { resetLightermKernelForTesting, terminalPlugin } from '../plugins';
import type { SessionInfo } from '../types';

const prompt = '按 Enter 恢复连接';
const enter = { key: 'Enter', code: 'Enter', keyCode: 13 };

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
  pluginKernel.register(terminalPlugin);
  await pluginKernel.start();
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

  it('shows the reconnect prompt in the SSH pane after a clean exit', async () => {
    const { container } = render(<WorkspaceCanvas />);
    expect(container.querySelector('.xterm')).toBeTruthy();
    expect(screen.queryByText(prompt)).toBeNull();

    await act(() => emit('terminal:exit', { sessionId: 'ssh-1', exitCode: 0 }));
    const hint = screen.getByText(prompt);
    expect(hint.closest('[data-viewport-type="terminal.viewport"]')).toBeTruthy();
    const input = container.querySelector<HTMLTextAreaElement>('.xterm textarea')!;
    input.blur();
    fireEvent.mouseDown(hint);
    expect(document.activeElement).toBe(input);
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
    expect(write).not.toHaveBeenCalled();
    expect(screen.queryByText(prompt)).toBeNull();
    expect(screen.queryByText('正在恢复连接…')).toBeNull();
    expect(container.querySelectorAll('.xterm')).toHaveLength(1);
    expect(pane.isConnected).toBe(true);
    fireEvent.keyDown(pane.querySelector('textarea')!, enter);
    await waitFor(() => {
      expect(write).toHaveBeenCalledWith({ sessionId: 'ssh-2', dataBase64: btoa('\r') });
    });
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
    await act(() => emit('terminal:status', { sessionId: 'ssh-1', status: 'error', message: 'EOF' }));
    expect(screen.getByText(prompt)).toBeTruthy();
    fireEvent.keyDown(input, enter);
    await act(() => emit('terminal:exit', { sessionId: 'ssh-1' }));
    fireEvent.keyDown(input, enter);
    expect(screen.getByText('正在恢复连接…')).toBeTruthy();
    await act(async () => fail(new Error('Connection refused')));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Connection refused')).toBeTruthy();
    expect(screen.getByText(prompt)).toBeTruthy();
    expect(close).not.toHaveBeenCalled();

    fireEvent.keyDown(input, enter);
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'ssh-1' }));
    expect(screen.queryByText(prompt)).toBeNull();
    expect(screen.queryByText('Connection refused')).toBeNull();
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
