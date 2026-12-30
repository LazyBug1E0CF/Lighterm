import { pluginKernel } from '../kernel/PluginKernel';
import { useI18n, useKernel } from '../kernel/KernelContext';
import type { ShellService, ShellSessionRecord } from './shellService';
import type { ViewportDescriptor, ViewportInstanceRef } from '../kernel/types';
import type { WorkspaceState } from '../layout/types';
import type { Translate } from './language';

export { useI18n } from '../kernel/KernelContext';

export function localShellTitle(title: string, t: Translate) {
  const number = /^Terminal (\d+)$/.exec(title)?.[1];
  if (number) return t('Terminal {number}', { number });
  switch (title) {
    case 'Local':
    case 'Local Shell':
    case 'Command Prompt':
    case 'POSIX Shell':
      return t(title);
    default:
      return title;
  }
}

/** For the shell service outside React. Plugin slots should use ctx.t instead. */
export const tr: Translate = (key, values) => pluginKernel.languages.getSnapshot().t(key, values);

export function displayWorkspaceName(ws: WorkspaceState, t: Translate) {
  return ws.defaultNumber ? t('Workspace {number}', { number: ws.defaultNumber }) : ws.name;
}

// Keep localized display names separate from saved names, session data and plugin descriptors.
export function useDisplayNames() {
  const kernel = useKernel();
  const { t, label } = useI18n();

  const workspaceName = (ws: WorkspaceState) => displayWorkspaceName(ws, t);

  function sessionTitle(record: ShellSessionRecord) {
    const { kind, title } = record.info;
    return kind === 'local' ? localShellTitle(title, t) : title;
  }

  function viewportLabel(desc: ViewportDescriptor) {
    return kernel.isBuiltinPlugin(desc.pluginId) ? label(desc.title) : desc.title;
  }

  function viewportTitle(vp: ViewportInstanceRef) {
    if (!kernel.isBuiltinPlugin(vp.pluginId)) return vp.title;
    if (vp.typeId === 'terminal.viewport') {
      const record = kernel.getService<ShellService>('core:shell')?.getSession(String(vp.params?.sessionId));
      return record && record.info.title === vp.title ? sessionTitle(record) : vp.title;
    }
    return kernel.getViewportDescriptor(vp.typeId)?.title === vp.title ? label(vp.title) : vp.title;
  }

  return { workspaceName, sessionTitle, viewportTitle, viewportLabel };
}
