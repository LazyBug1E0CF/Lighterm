import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { App } from '../App';
import { useDisplayNames } from '../core/i18n';
import { useShellStore } from '../core/shellService';
import { useWebAuthStore, webAuth } from '../core/webTransport';
import { workspaceManager } from '../core/workspaceManager';
import {
  defineLanguagePack,
  definePlugin,
  KernelProvider,
  PluginKernel,
  pluginKernel,
  useCommands,
  usePluginSettingsPages,
  usePluginStatuses,
} from '../kernel';
import { layoutService, useLayoutStore } from '../layout/layoutStore';
import { registerBuiltinPlugins, resetLightermKernelForTesting } from '../plugins';
import { historyClient } from '../plugins/history/historyClient';
import { registerLanguagePacks } from '../plugins/languages';
import { english, feedbackKeys } from '../plugins/languages/en';
import { simplified } from '../plugins/languages/zh-Hans';
import { traditional } from '../plugins/languages/zh-Hant';
import { snippetsClient } from '../plugins/snippets/snippetsClient';

function mockSystemLanguage(locale: string) {
  const spy = vi.spyOn(navigator, 'language', 'get').mockReturnValue(locale);
  onTestFinished(() => spy.mockRestore());
  return spy;
}

function languageKernel() {
  const kernel = new PluginKernel();
  registerLanguagePacks(kernel);
  return kernel;
}

beforeEach(() => {
  localStorage.clear();
  resetLightermKernelForTesting();
});

afterEach(() => {
  cleanup();
  delete window.__LIGHTERM_WEB__;
  localStorage.clear();
  resetLightermKernelForTesting();
  document.documentElement.lang = 'en';
});

describe('language pack plugins', () => {
  it('has complete built-in packs with matching interpolation parameters', () => {
    const parameters = (text: string) => text.match(/\{\{?\w+\}?\}/g)?.sort() ?? [];
    for (const messages of [simplified, traditional]) {
      expect(Object.keys(messages).sort()).toEqual(Object.keys(english).sort());
      for (const [key, message] of Object.entries(messages)) {
        expect(message.trim(), key).toBeTruthy();
        expect(parameters(message), key).toEqual(parameters(key));
      }
    }
  });

  it('includes the built-in metadata shown in the plugin manager, settings and command palette', async () => {
    registerBuiltinPlugins();
    await pluginKernel.start();
    const { statuses, viewports, settingsPages, commands } = pluginKernel.getSnapshot();
    const strings = [
      ...statuses.flatMap((p) => p.kind === 'language-pack' ? [p.description] : [p.name, p.description]),
      ...Object.values(viewports).map((v) => v.title),
      ...settingsPages.flatMap((p) => [p.title, p.description]),
      ...commands.flatMap((cmd) => cmd.display ? [cmd.group] : [cmd.group, cmd.label, cmd.subtitle]),
    ];
    expect(strings.filter((value) => value && !Object.hasOwn(english, value))).toEqual([]);
  });

  it('resolves an added locale, falls back for missing messages, and cleans up on disable', async () => {
    mockSystemLanguage('fr-CA');
    const kernel = languageKernel();
    const pack = defineLanguagePack({
      id: 'example.lang.fr', version: '1', name: 'Français', description: 'French',
      locale: 'fr', messages: { Settings: 'Paramètres' },
    });
    kernel.register(pack);
    await kernel.start();
    const snapshot = kernel.languages.getSnapshot;
    expect(snapshot().locale).toBe('fr');
    expect(snapshot().t('Settings')).toBe('Paramètres');
    expect(snapshot().t('Close {name}', { name: 'settings' })).toBe('Close settings');
    expect(snapshot().label('constructor')).toBe('constructor');
    kernel.register({ ...pack, id: 'example.lang.duplicate' });
    expect(kernel.isPluginActive('example.lang.duplicate')).toBe(false);
    expect(snapshot().t('Settings')).toBe('Paramètres');
    await kernel.disablePlugin(pack.id);
    expect(snapshot().locale).toBe('en');
    await kernel.enablePlugin(pack.id);
    expect(snapshot().locale).toBe('fr');
    await kernel.disablePlugin('lighterm.lang.en');
    expect(kernel.isPluginActive('lighterm.lang.en')).toBe(true);
  });

  it('persists the manual choice and restores it when its pack is re-enabled', async () => {
    const kernel = languageKernel();
    await kernel.start();
    kernel.languages.setPreference('zh-Hant');
    await kernel.disablePlugin('lighterm.lang.zh-hant');
    const restored = languageKernel();
    await restored.start();
    expect(restored.languages.getSnapshot()).toMatchObject({ locale: 'en', preference: 'zh-Hant' });
    await restored.enablePlugin('lighterm.lang.zh-hant');
    expect(restored.languages.getSnapshot().locale).toBe('zh-Hant');
    restored.languages.setPreference('auto');
    expect(languageKernel().languages.getSnapshot().preference).toBe('auto');
  });

  it('responds to a preference change in another tab and handles blocked storage', async () => {
    const kernel = languageKernel();
    await kernel.start();
    const unsubscribe = kernel.languages.subscribe(() => {});
    try {
      localStorage.setItem('lighterm:language', 'zh-Hans');
      window.dispatchEvent(new StorageEvent('storage', { key: 'lighterm:language' }));
      expect(kernel.languages.getSnapshot().locale).toBe('zh-Hans');
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
      onTestFinished(() => write.mockRestore());
      kernel.languages.setPreference('zh-Hant');
      expect(kernel.languages.getSnapshot().locale).toBe('zh-Hant');
    } finally {
      unsubscribe();
    }
  });

  it('translates backend messages without modifying paths or external diagnostic text', async () => {
    const kernel = languageKernel();
    await kernel.start();
    kernel.languages.setPreference('zh-Hans');
    const { t, feedback } = kernel.languages.getSnapshot();
    expect(feedback('SSH connection failed: Authentication failed: Server rejected username or password'))
      .toBe('SSH 连接失败：认证失败：服务器拒绝了此用户名或密码');
    expect(feedback("Plugin error: Failed to list '/Settings/{file}': I/O timeout"))
      .toBe('插件错误：无法列出“/Settings/{file}”的内容：I/O timeout');
    expect(feedback('Synced from GitHub: 2 hosts, 1 workspaces, 7 snippets'))
      .toBe('已从 GitHub 同步 2 台主机、1 个工作区和 7 条命令片段');
    expect(feedback('unknown remote error: Settings')).toBe('unknown remote error: Settings');
    expect(t('Close {name}', { name: '{name} $& <a>' })).toContain('{name} $& <a>');
    expect(t('Command (supports {{var}} placeholders)', { var: 'x' })).toContain('{{var}}');
    for (const key of feedbackKeys) {
      const source = key.replace(/\{(\w+)\}/g, 'data-$1');
      expect(feedback(source), key).toBe(simplified[key].replace(/\{(\w+)\}/g, 'data-$1'));
    }
  });

  it('leaves external plugin metadata, commands, and settings to their author', async () => {
    const kernel = languageKernel();
    kernel.register(definePlugin({
      id: 'example.external', name: 'Settings', description: 'Command History', version: '1',
      activate(ctx) {
        ctx.registerCommand({ id: 'test', group: 'Action', label: 'Settings', run() {} });
        ctx.registerSettingsPage({ id: 'settings', title: 'Settings', component: () => null });
      },
    }));
    await kernel.start();
    kernel.languages.setPreference('zh-Hans');
    const { result } = renderHook(
      () => ({ plugins: usePluginStatuses(), commands: useCommands(), pages: usePluginSettingsPages() }),
      { wrapper: ({ children }) => <KernelProvider kernel={kernel}>{children}</KernelProvider> },
    );
    expect(result.current.plugins.find((p) => p.id === 'example.external')).toMatchObject({
      name: 'Settings', description: 'Command History',
    });
    expect(result.current.commands[0].label).toBe('Settings');
    expect(result.current.pages[0].title).toBe('Settings');
  });
});

describe('localized application', () => {
  it('keeps the manual choice in Settings when the system language changes', async () => {
    const language = mockSystemLanguage('it-IT');
    render(<App />);
    await waitFor(() => expect(useShellStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByLabelText('Settings'));
    const select = screen.getByRole('combobox', { name: 'Language' });
    expect(select.textContent).toContain('Automatic');
    fireEvent.click(select);
    fireEvent.click(screen.getByRole('option', { name: '简体中文' }));
    expect(document.documentElement.lang).toBe('zh-Hans');
    expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy();
    expect(screen.getByLabelText('界面语言').textContent).toContain('简体中文');
    language.mockReturnValue('zh-TW');
    fireEvent(window, new Event('languagechange'));
    expect(document.documentElement.lang).toBe('zh-Hans');
    expect(localStorage.getItem('lighterm:language')).toBe('zh-Hans');
  });

  it('stays on the language packs tab when changing locale or toggling a pack', async () => {
    mockSystemLanguage('zh-CN');
    render(<App />);
    await waitFor(() => expect(useShellStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByLabelText('管理插件'));
    const manager = within(screen.getByRole('dialog', { name: '插件管理器' }));
    expect(manager.getByRole('tab', { name: '插件', selected: true })).toBeTruthy();
    expect(manager.queryByRole('tabpanel', { name: '语言包' })).toBeNull();
    fireEvent.click(manager.getByRole('tab', { name: '语言包' }));
    const packs = manager.getByRole('tabpanel', { name: '语言包' });
    expect(manager.queryByRole('tabpanel', { name: '插件' })).toBeNull();
    expect(within(packs).getAllByRole('switch')).toHaveLength(2);
    expect(within(packs).getByText('English')).toBeTruthy();
    fireEvent.click(within(packs).getByLabelText('启用或停用 简体中文'));
    await waitFor(() => expect(document.documentElement.lang).toBe('en'));
    expect(manager.getByRole('tab', { name: 'Language Packs', selected: true })).toBeTruthy();
    fireEvent.click(within(packs).getByLabelText('Toggle 简体中文'));
    await waitFor(() => expect(document.documentElement.lang).toBe('zh-Hans'));
    fireEvent.click(within(packs).getByRole('button', { name: '使用繁體中文' }));
    expect(document.documentElement.lang).toBe('zh-Hant');
    expect(manager.getByRole('tab', { name: '語言套件', selected: true })).toBeTruthy();
    fireEvent.click(manager.getByRole('tab', { name: '外掛程式' }));
    expect(within(manager.getByRole('tabpanel')).getByText('終端機檢視區')).toBeTruthy();
    expect(localStorage.getItem('lighterm:language')).toBe('zh-Hant');
  });

  it('supports keyboard navigation between plugin manager tabs and reopens on Plugins', async () => {
    mockSystemLanguage('en');
    render(<App />);
    await waitFor(() => expect(useShellStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByLabelText('Manage Plugins'));
    const manager = within(screen.getByRole('dialog', { name: 'Plugin Manager' }));
    const tabs = within(manager.getByRole('tablist'));
    const plugins = tabs.getByRole('tab', { name: 'Plugins' });
    const languages = tabs.getByRole('tab', { name: 'Language Packs' });
    expect(tabs.getAllByRole('tab')).toEqual([plugins, languages]);
    expect(within(manager.getByRole('tabpanel')).getByText('Minimal Shell & Plugin Kernel')).toBeTruthy();
    plugins.focus();
    for (const [key, tab] of [
      ['ArrowRight', languages], ['Home', plugins], ['End', languages],
      ['ArrowLeft', plugins], ['ArrowLeft', languages],
    ] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(document.activeElement).toBe(tab);
      expect(tab.getAttribute('aria-selected')).toBe('true');
      expect(tab.getAttribute('aria-controls')).toBe(manager.getByRole('tabpanel').id);
      expect(tab.tabIndex).toBe(0);
    }
    const packs = within(manager.getByRole('tabpanel'));
    expect(packs.queryByText('Minimal Shell & Plugin Kernel')).toBeNull();
    expect(packs.queryByText('Terminal Viewport')).toBeNull();
    fireEvent.click(manager.getByLabelText('Close Plugin Manager'));
    fireEvent.click(screen.getByLabelText('Manage Plugins'));
    expect(screen.getByRole('tab', { name: 'Plugins', selected: true })).toBeTruthy();
  });

  it('translates only starter snippets and generated terminal titles in the command palette', async () => {
    registerBuiltinPlugins();
    await pluginKernel.start();
    const examples = await snippetsClient.load();
    await snippetsClient.save({ ...examples[0], id: 'custom', title: 'Settings', command: 'Close' });
    await historyClient.record('Settings', 'local', 'Terminal 42');
    await historyClient.record('Open', 'ssh', 'Terminal 42');
    const { result } = renderHook(useCommands);
    act(() => pluginKernel.languages.setPreference('zh-Hans'));
    expect(result.current).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '显示或隐藏命令片段' }),
      expect.objectContaining({ label: '磁盘用量（易读格式）', subtitle: 'df -h' }),
      expect.objectContaining({ group: 'Snippet', label: 'Settings', subtitle: 'Close' }),
      expect.objectContaining({ group: 'History', label: 'Settings', subtitle: '终端 42' }),
      expect.objectContaining({ group: 'History', label: 'Open', subtitle: 'Terminal 42' }),
    ]));
    act(() => pluginKernel.languages.setPreference('zh-Hant'));
    expect(result.current.some((cmd) => cmd.label === '磁碟用量（易讀格式）')).toBe(true);
    expect(JSON.parse(localStorage.getItem('lighterm:snippets')!)[0].title).toBe('Disk Usage (Human)');
  });

  it('uses the displayed workspace name on first save, then leaves the saved name alone', async () => {
    registerLanguagePacks();
    await pluginKernel.start();
    pluginKernel.languages.setPreference('zh-Hans');
    const saved = await workspaceManager.saveWorkspace();
    expect(saved.name).toBe('工作区 1');
    pluginKernel.languages.setPreference('en');
    expect((await workspaceManager.saveWorkspace()).name).toBe(saved.name);
    expect(useLayoutStore.getState().workspaces[0].name).toBe(saved.name);
  });

  it('localizes default names but preserves an explicitly named workspace', async () => {
    const kernel = languageKernel();
    await kernel.start();
    kernel.languages.setPreference('zh-Hans');
    const { result } = renderHook(useDisplayNames, {
      wrapper: ({ children }) => <KernelProvider kernel={kernel}>{children}</KernelProvider>,
    });
    const initial = useLayoutStore.getState().workspaces[0];
    expect(result.current.workspaceName(initial)).toBe('工作区 1');
    layoutService.renameWorkspace(initial.id, 'Workspace 1');
    expect(result.current.workspaceName(useLayoutStore.getState().workspaces[0])).toBe('Workspace 1');
  });

  it('starts the Web login translations before other plugins without backend calls', () => {
    window.__LIGHTERM_WEB__ = {
      mode: 'web', version: '0.1.5', authRequired: true, authenticated: false,
      usernameRequired: true, localShellEnabled: false,
    };
    webAuth.syncFromWindowConfig();
    const fetch = vi.spyOn(globalThis, 'fetch');
    onTestFinished(() => fetch.mockRestore());
    mockSystemLanguage('zh-HK');
    registerBuiltinPlugins();
    pluginKernel.startLanguagePacks();
    render(<App />);
    expect(screen.getByLabelText('登入 Lighterm 網頁版')).toBeTruthy();
    expect(pluginKernel.isPluginActive('lighterm.terminal')).toBe(false);
    expect(pluginKernel.getPluginStatuses().filter((p) => p.active)).toHaveLength(3);
    expect(fetch).not.toHaveBeenCalled();
    act(() => useWebAuthStore.setState({ error: 'Invalid username or password.' }));
    expect(screen.getByText('使用者名稱或密碼錯誤。')).toBeTruthy();
    act(() => pluginKernel.languages.setPreference('en'));
    expect(screen.getByText('Invalid username or password.')).toBeTruthy();
  });
});
