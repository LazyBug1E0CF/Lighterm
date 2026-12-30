import type { Translate } from '../../core/language';
import { create } from 'zustand';
import { hasBackendRuntime, invokeBackend, makeUuid, readLs, writeLs } from '../../core/ipc';
import type { Snippet } from '../../types';

const LS_SNIPPETS = 'lighterm:snippets';

export interface SnippetsPluginConfig extends Record<string, unknown> {
  defaultCategory: string;
  defaultAutoExecute: boolean;
}

export const DEFAULT_SNIPPETS_CONFIG: SnippetsPluginConfig = {
  defaultCategory: 'General',
  defaultAutoExecute: true,
};

function createStarterSnippets() {
  const now = Date.now();
  return [
    {
      id: 'snip-df',
      title: 'Disk Usage (Human)',
      command: 'df -h',
      category: 'System',
      description: 'Show mounted filesystem disk usage',
      autoExecute: true,
      updatedAt: now,
    },
    {
      id: 'snip-ss',
      title: 'Listening Ports',
      command: 'ss -tulpn',
      category: 'Network',
      description: 'List listening TCP/UDP sockets',
      autoExecute: true,
      updatedAt: now,
    },
    {
      id: 'snip-docker',
      title: 'Docker Containers',
      command: "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'",
      category: 'Docker',
      description: 'Compact running container status table',
      autoExecute: true,
      updatedAt: now,
    },
    {
      id: 'snip-logs',
      title: 'Follow Service Logs',
      command: 'journalctl -u {{service}} -f -n 100',
      category: 'System',
      description: 'Tail systemd logs for a service',
      autoExecute: false,
      updatedAt: now,
    },
  ] as const satisfies Snippet[];
}

// Desktop and web seed the same examples with different IDs. Never translate a user's command.
const starters = createStarterSnippets();

function getStarterSnippet(s: Snippet) {
  return starters.find((item) => item.command === s.command && item.title === s.title);
}

export function snippetTitle(snippet: Snippet, t: Translate): string {
  const starter = getStarterSnippet(snippet);
  return starter ? t(starter.title) : snippet.title;
}

export function snippetCategory(snippet: Snippet, t: Translate): string {
  if (snippet.category === 'General') return t('General');
  const starter = getStarterSnippet(snippet);
  if (starter?.category === snippet.category && starter.category !== 'Docker') {
    return t(starter.category);
  }
  return snippet.category;
}

export const useSnippetsPluginStore = create<{ snippets: Snippet[] }>(() => ({
  snippets: [],
}));

const changeListeners = new Set<(snippets: Snippet[]) => void>();
const mutatedListeners = new Set<() => void>();

export const snippetsClient = {
  onChange(cb: (snippets: Snippet[]) => void): () => void {
    changeListeners.add(cb);
    return () => changeListeners.delete(cb);
  },

  onMutated(cb: () => void): () => void {
    mutatedListeners.add(cb);
    return () => mutatedListeners.delete(cb);
  },

  async load(): Promise<Snippet[]> {
    const snippets = hasBackendRuntime()
      ? await invokeBackend<Snippet[]>('snippets_list')
      : readLs<Snippet[]>(LS_SNIPPETS, createStarterSnippets);
    useSnippetsPluginStore.setState({ snippets });
    changeListeners.forEach((cb) => cb(snippets));
    return snippets;
  },

  async save(snippet: Snippet): Promise<Snippet> {
    let saved: Snippet;
    if (hasBackendRuntime()) {
      saved = await invokeBackend<Snippet>('snippets_save', { snippet });
    } else {
      const list = readLs<Snippet[]>(LS_SNIPPETS, createStarterSnippets);
      saved = {
        ...snippet,
        id: snippet.id.trim() ? snippet.id : makeUuid(),
        updatedAt: Date.now(),
      };
      const idx = list.findIndex((s) => s.id === saved.id);
      if (idx >= 0) list[idx] = saved;
      else list.push(saved);
      writeLs(LS_SNIPPETS, list);
    }
    await this.load();
    mutatedListeners.forEach((cb) => cb());
    return saved;
  },

  async remove(id: string): Promise<void> {
    if (hasBackendRuntime()) {
      await invokeBackend<void>('snippets_delete', { id });
    } else {
      const list = readLs<Snippet[]>(LS_SNIPPETS, createStarterSnippets).filter((s) => s.id !== id);
      writeLs(LS_SNIPPETS, list);
    }
    await this.load();
    mutatedListeners.forEach((cb) => cb());
  },
};
