import React from 'react';
import { Layers, Puzzle, Server, Terminal } from 'lucide-react';
import { useDisplayNames, useI18n } from '../../core/i18n';
import { isWebRuntime } from '../../core/ipc';
import { shellService, useShellStore } from '../../core/shellService';
import { useWebAuthStore } from '../../core/webTransport';
import { usePluginStatuses, useSlotItems } from '../../kernel/KernelContext';
import { useLayoutStore } from '../../layout/layoutStore';
import { getThemePreset } from '../../themes/presets';

export const ShellStatusBar: React.FC = () => {
  const { t, label } = useI18n();
  const { workspaceName, sessionTitle } = useDisplayNames();
  const activeSessionId = useShellStore((s) => s.activeSessionId);
  const activeSession = useShellStore((s) =>
    activeSessionId ? s.sessions[activeSessionId] : undefined,
  );
  const sessionCount = useShellStore((s) => s.sessionOrder.length);
  const sessionStatuses = useShellStore((s) => s.sessionStatuses);
  const settings = useShellStore((s) => s.settings);
  const workspaces = useLayoutStore((s) => s.workspaces);
  const activeWorkspaceId = useLayoutStore((s) => s.activeWorkspaceId);
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);

  const leftSlots = useSlotItems('statusbar:left');
  const rightSlots = useSlotItems('statusbar:right');
  const pluginStatuses = usePluginStatuses();

  const status = activeSession
    ? sessionStatuses[activeSession.info.id] ?? activeSession.info.status
    : 'disconnected';
  const theme = getThemePreset(settings.themeId);
  const activePluginsCount = pluginStatuses.filter((p) => p.active).length;
  const webMode = isWebRuntime();
  const wsStatus = useWebAuthStore((s) => s.wsStatus);

  return (
    <footer
      className="h-6 px-3 shrink-0 flex items-center justify-between text-[11px] border-t select-none"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      <div className="flex items-center gap-3 min-w-0">
        <div className="flex items-center gap-1 text-[var(--text-muted)] pr-2 border-r border-[var(--border-subtle)] shrink-0">
          <Layers className="w-3 h-3 text-[var(--accent)]" />
          <span className="truncate max-w-[120px]">{activeWorkspace ? workspaceName(activeWorkspace) : t('Workspace {number}', { number: 1 })}</span>
        </div>

        <div className="flex items-center gap-1.5 text-[var(--text-primary)]">
          {activeSession?.info.kind === 'ssh' ? (
            <Server className="w-3 h-3 text-[var(--accent)]" />
          ) : (
            <Terminal className="w-3 h-3 text-[var(--success)]" />
          )}
          <span className="truncate">{activeSession ? sessionTitle(activeSession) : t('No Active Shell')}</span>
          <span className="text-[var(--text-muted)]">({label(status)})</span>
          <span className="text-[var(--text-muted)] hidden md:inline">· {t('{count} shells', { count: sessionCount })}</span>
        </div>

        {leftSlots.map((slot) => (
          <React.Fragment key={`${slot.pluginId}:${slot.id}`}>{slot.render()}</React.Fragment>
        ))}
      </div>

      <div className="flex items-center gap-3 shrink-0 text-[var(--text-muted)]">
        {rightSlots.map((slot) => (
          <React.Fragment key={`${slot.pluginId}:${slot.id}`}>{slot.render()}</React.Fragment>
        ))}

        {webMode && (
          <span
            aria-label={t('Web Connection Status')}
            className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-[var(--bg-app)]/70 border border-[var(--border-subtle)]"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                wsStatus === 'connected'
                  ? 'bg-[var(--success)]'
                  : wsStatus === 'connecting'
                    ? 'bg-[var(--warning)] animate-pulse'
                    : 'bg-[var(--danger)]'
              }`}
            />
            <span>
              {t('Web')} ·{' '}
              {wsStatus === 'connected'
                ? t('Connected')
                : wsStatus === 'connecting'
                  ? t('Reconnecting…')
                  : t('Disconnected')}
            </span>
          </span>
        )}

        <button
          type="button"
          onClick={() => shellService.setPluginManagerOpen(true)}
          className="flex items-center gap-1 hover:text-[var(--text-primary)]"
        >
          <Puzzle className="w-3 h-3 text-[var(--accent)]" />
          <span>
            {t('{active}/{count} Plugins', { active: activePluginsCount, count: pluginStatuses.length })}
          </span>
        </button>

        <button
          type="button"
          onClick={() => shellService.setSettingsModalOpen(true)}
          className="hover:text-[var(--text-primary)]"
        >
          {theme.name}
        </button>
      </div>
    </footer>
  );
};
