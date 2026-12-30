import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import {
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Columns2,
  Copy,
  PictureInPicture2,
  Rows2,
  Trash2,
  Unplug,
} from 'lucide-react';
import { useI18n } from '../../core/i18n';
import { getSshStatus, shellService, useShellStore } from '../../core/shellService';
import { useKernel } from '../../kernel/KernelContext';
import type { ViewportComponentProps } from '../../kernel/types';
import { layoutService } from '../../layout/layoutStore';
import { getThemePreset, hexWithAlpha } from '../../themes/presets';
import { base64ToBytes, utf8ToBase64 } from '../../utils/base64';
import { matchesShortcut } from '../../utils/shortcuts';
import { TerminalPluginService, useTerminalPluginStore } from './terminalService';

export const TerminalViewport: React.FC<ViewportComponentProps> = ({
  viewport,
  isActive,
  isFloating,
}) => {
  const kernel = useKernel();
  const { locale, t, feedback } = useI18n();
  const sessionId = String(viewport.params?.sessionId ?? '');
  const settings = useShellStore((s) => s.settings);
  const sshStatus = useShellStore((s) => getSshStatus(s, sessionId));
  const disconnected = sshStatus === 'disconnected' || sshStatus === 'error';
  const pauseCursor = disconnected || sshStatus === 'connecting';
  const statusMsg = useShellStore((s) => s.sessionMessages[sessionId]);
  const searchSignal = useTerminalPluginStore((s) => s.searchSignal);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const disconnectRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const sessionIdRef = useRef('');
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const theme = useMemo(() => getThemePreset(settings.themeId), [settings.themeId]);
  const fitSyncRef = useRef<((notifyBackend?: boolean) => void) | null>(null);
  const termService = kernel.getService<TerminalPluginService>('terminal:service');

  // The pane owns xterm and its scrollback. SSH reconnects only replace the I/O binding.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let disposed = false;
    let lastSentSessionId = '';
    let lastSentCols = 0;
    let lastSentRows = 0;

    const currentSettings = settingsRef.current;
    const currentTheme = getThemePreset(currentSettings.themeId);

    const term = new Terminal({
      allowProposedApi: true,
      allowTransparency: true,
      cursorStyle:
        currentSettings.cursorStyle === 'block' ||
        currentSettings.cursorStyle === 'underline' ||
        currentSettings.cursorStyle === 'bar'
          ? currentSettings.cursorStyle
          : 'bar',
      cursorBlink: currentSettings.cursorBlink && !pauseCursor,
      fontFamily: currentSettings.fontFamily,
      fontSize: currentSettings.fontSize,
      lineHeight: currentSettings.lineHeight,
      scrollback: currentSettings.scrollback,
      theme: {
        ...currentTheme.xterm,
        background: hexWithAlpha(currentTheme.ui.bgApp, currentSettings.backgroundOpacity),
      },
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);

    term.open(el);

    const flushSyncRender = () => {
      if (disposed || !el.clientWidth || !el.clientHeight || term.rows <= 0) return;
      const core = (
        term as unknown as {
          _core?: {
            _renderService?: {
              _isPaused?: boolean;
              _renderRows?: (start: number, end: number) => void;
              _renderer?: { value?: { renderRows?: (start: number, end: number) => void } };
            };
          };
        }
      )._core;
      const renderService = core?._renderService;
      if (!renderService || renderService._isPaused) return;
      if (typeof renderService._renderRows === 'function') {
        renderService._renderRows(0, term.rows - 1);
      } else {
        renderService._renderer?.value?.renderRows?.(0, term.rows - 1);
      }
    };

    const isJsdom =
      typeof navigator !== 'undefined' && navigator.userAgent.toLowerCase().includes('jsdom');
    // Defer WebGL initialization until after mount so StrictMode's synthetic cleanup cancels cleanly.
    const webglRafId = requestAnimationFrame(() => {
      if (disposed || isJsdom) return;
      try {
        const webgl = new WebglAddon(true);
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
        const renderer = (
          webgl as unknown as {
            _renderer?: {
              _setCanvasDevicePixelDimensions?: (width: number, height: number) => void;
            };
          }
        )._renderer;
        if (renderer && typeof renderer._setCanvasDevicePixelDimensions === 'function') {
          const origSetDims = renderer._setCanvasDevicePixelDimensions.bind(renderer);
          renderer._setCanvasDevicePixelDimensions = (width: number, height: number) => {
            origSetDims(width, height);
            flushSyncRender();
          };
        }
        flushSyncRender();
      } catch {
        // Fallback to canvas/DOM renderer
      }
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const sessionId = sessionIdRef.current;
      const sc = settingsRef.current.shortcuts;

      if (!e.isComposing && matchesShortcut(e, 'Enter')) {
        const status = getSshStatus(useShellStore.getState(), sessionId);
        if (status && status !== 'connected') {
          e.preventDefault();
          if (!e.repeat && status !== 'connecting') void shellService.reconnectSshSession(sessionId);
          return false;
        }
      }

      if (e.ctrlKey && e.shiftKey && e.key.toUpperCase() === 'C' && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection());
        return false;
      }

      if (e.ctrlKey && e.shiftKey && e.key.toUpperCase() === 'V') {
        void navigator.clipboard
          ?.readText()
          .then((txt) => {
            if (txt && sessionId === sessionIdRef.current) {
              void shellService.writeSession(sessionId, utf8ToBase64(txt));
            }
          })
          .catch(() => {});
        return false;
      }

      const globalShortcuts = [
        sc.newLocalTab,
        sc.newHostModal,
        sc.splitHorizontal,
        sc.splitVertical,
        sc.closePane,
        sc.findInTerminal,
        sc.commandPalette,
        sc.toggleSidebar,
        sc.toggleSftp,
        sc.toggleMonitor,
        sc.openPlugins,
        sc.openSettings,
        sc.nextTab,
        sc.prevTab,
      ];
      if (globalShortcuts.some((s) => matchesShortcut(e, s))) {
        return false;
      }
      return true;
    });

    const onDataDisposable = term.onData((data) => {
      const sessionId = sessionIdRef.current;
      if (sessionId) void shellService.writeSession(sessionId, utf8ToBase64(data));
    });

    const onSelectionDisposable = term.onSelectionChange(() => {
      if (settingsRef.current.copyOnSelect && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection());
      }
    });

    const fitAndRenderSync = (notifyBackend = true) => {
      if (disposed || !el.clientWidth || !el.clientHeight) return;
      try {
        const dims = fitAddon.proposeDimensions();
        if (
          !dims ||
          Number.isNaN(dims.cols) ||
          Number.isNaN(dims.rows) ||
          dims.cols <= 0 ||
          dims.rows <= 0
        ) {
          return;
        }
        const sizeChanged = dims.cols !== term.cols || dims.rows !== term.rows;
        if (sizeChanged) {
          term.resize(dims.cols, dims.rows);
          flushSyncRender();
        }
        const sessionId = sessionIdRef.current;
        if (
          notifyBackend &&
          sessionId &&
          term.cols > 0 &&
          term.rows > 0 &&
          (sessionId !== lastSentSessionId ||
            term.cols !== lastSentCols ||
            term.rows !== lastSentRows)
        ) {
          lastSentSessionId = sessionId;
          lastSentCols = term.cols;
          lastSentRows = term.rows;
          void shellService.resizeSession(sessionId, term.cols, term.rows);
        }
      } catch {
        // Ignore transient zero-size layout errors
      }
    };
    fitSyncRef.current = fitAndRenderSync;

    const rafId = requestAnimationFrame(() => fitAndRenderSync(true));
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        fitAndRenderSync(true);
      });
      resizeObserver.observe(el);
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(webglRafId);
      cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      sessionIdRef.current = '';
      onDataDisposable.dispose();
      onSelectionDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      fitSyncRef.current = null;
    };
  }, [viewport.id]);

  useEffect(() => {
    const promptLabel = t('Terminal input');
    if (Terminal.strings) {
      Terminal.strings.promptLabel = promptLabel;
      Terminal.strings.tooMuchOutput = t('Too much output to announce, navigate to rows manually to read');
    }
    termRef.current?.textarea?.setAttribute('aria-label', promptLabel);
  }, [t, viewport.id]);

  useEffect(() => {
    const term = termRef.current;
    const previousId = sessionIdRef.current;
    sessionIdRef.current = sessionId;
    if (!term || !sessionId) return;

    const reconnecting = previousId !== '' && previousId !== sessionId;
    if (reconnecting) fitSyncRef.current?.(true);
    const { unsubscribe, hadEarlyBuffer } = shellService.subscribeSessionOutput(
      sessionId,
      (b64) => {
        try {
          term.write(base64ToBytes(b64));
        } catch {
          // Ignore malformed output chunks
        }
      },
      reconnecting,
    );

    // Replay only into a fresh terminal, e.g. after moving the pane to a floating window.
    if (!reconnecting && !hadEarlyBuffer) {
      for (const chunk of shellService.getReplayBytes(sessionId)) {
        term.write(chunk);
      }
    }
    return unsubscribe;
  }, [viewport.id, sessionId]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = settings.fontFamily;
    term.options.fontSize = settings.fontSize;
    term.options.lineHeight = settings.lineHeight;
    term.options.cursorStyle =
      settings.cursorStyle === 'block' ||
      settings.cursorStyle === 'underline' ||
      settings.cursorStyle === 'bar'
        ? settings.cursorStyle
        : 'bar';
    term.options.scrollback = settings.scrollback;
    term.options.theme = {
      ...theme.xterm,
      background: hexWithAlpha(theme.ui.bgApp, settings.backgroundOpacity),
    };
    const rafId = requestAnimationFrame(() => {
      if (
        !termRef.current ||
        !containerRef.current?.clientWidth ||
        !containerRef.current?.clientHeight
      ) {
        return;
      }
      try {
        fitSyncRef.current?.(false);
      } catch {
        // Ignore
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [settings, theme]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.cursorBlink = settings.cursorBlink && !pauseCursor;
    if (!pauseCursor) return;

    // Buffered escape sequences can re-enable blinking after an exit or a remount.
    const parsed = term.onWriteParsed(() => {
      if (term.options.cursorBlink) term.options.cursorBlink = false;
    });
    return () => parsed.dispose();
  }, [viewport.id, pauseCursor, settings.cursorBlink]);

  useEffect(() => {
    const term = termRef.current;
    const notice = disconnectRef.current;
    const host = containerRef.current;
    const screen = term?.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!disconnected || !term || !notice || !host || !screen) return;

    // Keep the notice outside scrollback. Move it next to the cursor only into blank space.
    const positionNotice = () => {
      const buffer = term.buffer.active;
      let row = term.rows;
      if (buffer.type === 'normal' && buffer.viewportY === buffer.baseY) {
        const first = buffer.cursorY + (buffer.cursorX > 0 ? 1 : 0);
        while (row > first && !buffer.getLine(buffer.baseY + row - 1)?.translateToString(true)) {
          row--;
        }
      }
      const top = screen.offsetTop + (row * screen.clientHeight) / term.rows;
      notice.style.transform = row < term.rows ? `translateY(${top - host.clientHeight}px)` : '';
    };
    positionNotice();
    const render = term.onRender(positionNotice);
    return () => render.dispose();
  }, [viewport.id, disconnected, locale]);

  useEffect(() => {
    if (isActive && sessionId) {
      shellService.setActiveSession(sessionId);
      const rafId = requestAnimationFrame(() => {
        if (!termRef.current) return;
        if (containerRef.current?.clientWidth && containerRef.current?.clientHeight) {
          try {
            fitSyncRef.current?.(false);
          } catch {
            // Ignore
          }
        }
        termRef.current?.focus();
      });
      return () => cancelAnimationFrame(rafId);
    }
  }, [isActive, isFloating, sessionId]);

  useEffect(() => {
    if (searchSignal > 0 && isActive) {
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchSignal, isActive]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [contextMenu]);

  const handleCopy = () => {
    const sel = termRef.current?.getSelection();
    if (sel) void navigator.clipboard?.writeText(sel);
  };

  const handlePaste = async () => {
    const text = await navigator.clipboard?.readText().catch(() => '');
    if (text && sessionId && sessionId === sessionIdRef.current) {
      await shellService.writeSession(sessionId, utf8ToBase64(text));
    }
  };

  return (
    <div
      onMouseDown={() => {
        if (sessionId) shellService.setActiveSession(sessionId);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (sessionId) shellService.setActiveSession(sessionId);
        setContextMenu({ x: e.clientX, y: e.clientY });
      }}
      className="relative flex-1 flex flex-col min-w-0 min-h-0"
      style={{ backgroundColor: 'var(--bg-app)' }}
    >
      {statusMsg && (
        <div
          className="px-2.5 py-1 flex items-center text-[11px] border-b shrink-0 select-none text-[var(--danger)] bg-[var(--danger)]/10"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <span className="truncate">{feedback(statusMsg)}</span>
        </div>
      )}

      {/* Floating Search Bar */}
      {searchOpen && (
        <div
          className="absolute top-2 right-3 z-20 flex items-center gap-1 p-1.5 rounded-lg border shadow-lg text-xs"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (e.target.value) searchAddonRef.current?.findNext(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (e.shiftKey) searchAddonRef.current?.findPrevious(searchQuery);
                else searchAddonRef.current?.findNext(searchQuery);
              } else if (e.key === 'Escape') {
                setSearchOpen(false);
                termRef.current?.focus();
              }
            }}
            placeholder={t('Find in output...')}
            className="w-40 h-6 px-2 rounded bg-[var(--bg-app)] border border-[var(--border-subtle)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          />
          <button
            type="button"
            aria-label={t('Previous match')}
            onClick={() => searchAddonRef.current?.findPrevious(searchQuery)}
            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label={t('Next match')}
            onClick={() => searchAddonRef.current?.findNext(searchQuery)}
            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Terminal Canvas Host */}
      <div ref={containerRef} className="flex-1 min-h-0 min-w-0 overflow-hidden" />

      {disconnected && (
        <div
          ref={disconnectRef}
          role="status"
          lang={locale}
          onMouseDown={(event) => {
            event.preventDefault();
            termRef.current?.focus();
          }}
          className="relative z-10 ml-4 mr-1 mb-1 flex shrink-0 self-start items-center gap-1 rounded bg-[var(--danger)]/10 px-1.5 py-0.5 text-sm font-semibold select-none"
          style={{ color: theme.isDark ? '#ff8999' : '#b91c1c' }}
        >
          <Unplug aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          <span className="text-balance">{t('Disconnected. Press Enter to reconnect.')}</span>
        </div>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <div
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-subtle)',
          }}
          className="fixed z-50 w-44 py-1 rounded-lg border shadow-xl text-xs"
        >
          <button
            type="button"
            onClick={handleCopy}
            className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[var(--text-primary)] hover:bg-[var(--accent)]/20"
          >
            <Copy className="w-3.5 h-3.5" /> {t('Copy')}
          </button>
          <button
            type="button"
            onClick={() => void handlePaste()}
            className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[var(--text-primary)] hover:bg-[var(--accent)]/20"
          >
            <ClipboardPaste className="w-3.5 h-3.5" /> {t('Paste')}
          </button>
          <div className="my-1 border-t border-[var(--border-subtle)]" />
          <button
            type="button"
            onClick={() => void termService?.splitActive('horizontal')}
            className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[var(--text-primary)] hover:bg-[var(--accent)]/20"
          >
            <Columns2 className="w-3.5 h-3.5" /> {t('Split Right')}
          </button>
          <button
            type="button"
            onClick={() => void termService?.splitActive('vertical')}
            className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[var(--text-primary)] hover:bg-[var(--accent)]/20"
          >
            <Rows2 className="w-3.5 h-3.5" /> {t('Split Down')}
          </button>
          {!isFloating && (
            <button
              type="button"
              onClick={() => layoutService.floatViewport(viewport.id)}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[var(--text-primary)] hover:bg-[var(--accent)]/20"
            >
              <PictureInPicture2 className="w-3.5 h-3.5" /> {t('Float Window')}
            </button>
          )}
          <button
            type="button"
            onClick={() => termRef.current?.clear()}
            className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[var(--text-primary)] hover:bg-[var(--accent)]/20"
          >
            <Trash2 className="w-3.5 h-3.5" /> {t('Clear Buffer')}
          </button>
        </div>
      )}
    </div>
  );
};
