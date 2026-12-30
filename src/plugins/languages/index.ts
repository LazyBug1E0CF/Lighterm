import { Languages } from 'lucide-react';
import { defineLanguagePack, pluginKernel } from '../../kernel/PluginKernel';
import { english } from './en';
import { simplified } from './zh-Hans';
import { traditional } from './zh-Hant';

const metadata = { version: '1.0.0', author: 'Lighterm', icon: Languages, defaultEnabled: true };

export const languagePlugins = [
  defineLanguagePack({
    ...metadata,
    id: 'lighterm.lang.en',
    name: 'English',
    description: 'English interface and fallback for missing translations.',
    locale: 'en',
    messages: english,
    alwaysOn: true,
  }),
  defineLanguagePack({
    ...metadata,
    id: 'lighterm.lang.zh-hans',
    name: '简体中文',
    description: 'Simplified Chinese for Lighterm and its built-in plugins.',
    locale: 'zh-Hans',
    messages: simplified,
  }),
  defineLanguagePack({
    ...metadata,
    id: 'lighterm.lang.zh-hant',
    name: '繁體中文',
    description: 'Traditional Chinese for Lighterm and its built-in plugins.',
    locale: 'zh-Hant',
    messages: traditional,
  }),
];

export function registerLanguagePacks(kernel = pluginKernel): void {
  for (const plugin of languagePlugins) kernel.register(plugin, 'builtin');
}
