import { feedbackKeys, type MessageKey } from '../plugins/languages/en';

export interface LanguagePack {
  pluginId: string;
  locale: string;
  name: string;
  messages: Readonly<Record<string, string>>;
}

type Values = Record<string, string | number>;
export type Translate = (key: MessageKey, values?: Values) => string;

const preferenceKey = 'lighterm:language';

function readPreference(): string {
  try {
    return localStorage.getItem(preferenceKey) || 'auto';
  } catch {
    return 'auto';
  }
}

function matchLocale(requested: string, packs: Map<string, LanguagePack>): string {
  try {
    const locale = new Intl.Locale(requested.replaceAll('_', '-'));
    if (packs.has(locale.baseName)) return locale.baseName;
    const { language, script } = locale.maximize();
    const byScript = language + '-' + script;
    if (packs.has(byScript)) return byScript;
    if (packs.has(locale.language)) return locale.language;
  } catch {
    // A WebView may report a malformed locale.
  }
  return 'en';
}

// English source messages are the fallback. Only replace named parameters, never {{snippet}} tokens.
function translator(pack?: LanguagePack) {
  return (key: string, values?: Values): string => {
    const value = pack && Object.hasOwn(pack.messages, key) ? pack.messages[key] : undefined;
    const text = typeof value === 'string' && value.length ? value : key;
    if (!values) return text;
    return text.replace(/(?<!\{)\{(\w+)\}(?!\})/g, (token, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : token,
    );
  };
}

// Backend messages are shared across clients. Match only Lighterm's own templates
// at display time and preserve paths, user input and third-party diagnostics.
const feedbackTemplates = feedbackKeys.map((key) => ({ key, parts: key.split(/\{(\w+)\}/) }));

function feedbackTranslator(label: ReturnType<typeof translator>) {
  function format(message: string, depth = 0): string {
    if (depth > 3) return message;
    templates: for (const { key, parts } of feedbackTemplates) {
      if (!message.startsWith(parts[0]) || !message.endsWith(parts[parts.length - 1])) continue;
      const values: Values = {};
      let offset = parts[0].length;
      for (let i = 1; i < parts.length; i += 2) {
        const name = parts[i];
        const next = parts[i + 1];
        const end = i + 2 === parts.length ? message.length - next.length : message.indexOf(next, offset);
        if (end < offset) continue templates;
        const value = message.slice(offset, end);
        values[name] = name === 'error' || name === 'context' ? format(value, depth + 1) : value;
        offset = end + next.length;
      }
      return label(key, values);
    }
    return label(message);
  }
  return (message?: string | null) => message ? format(message) : '';
}

export class LanguageRegistry {
  private packs = new Map<string, LanguagePack>();
  private listeners = new Set<() => void>();
  private preference = readPreference();
  private snapshot = this.resolve();

  private resolve() {
    const system = typeof navigator === 'undefined'
      ? 'en'
      : navigator.language || navigator.languages?.[0] || 'en';
    const locale = matchLocale(this.preference === 'auto' ? system : this.preference, this.packs);
    const label = translator(this.packs.get(locale));
    return {
      locale,
      preference: this.preference,
      packs: Array.from(this.packs.values()),
      t: label as Translate,
      label,
      feedback: feedbackTranslator(label),
    };
  }

  private refresh = () => {
    this.snapshot = this.resolve();
    this.listeners.forEach((listener) => listener());
  };

  private onLanguageChange = () => {
    if (this.preference === 'auto') this.refresh();
  };

  private onStorage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    this.preference = readPreference();
    this.refresh();
  };

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    if (!this.listeners.size) {
      window.addEventListener('languagechange', this.onLanguageChange);
      window.addEventListener('storage', this.onStorage);
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        window.removeEventListener('languagechange', this.onLanguageChange);
        window.removeEventListener('storage', this.onStorage);
      }
    };
  };

  setPreference = (value: string) => {
    if (value !== 'auto' && !this.packs.has(value)) return;
    this.preference = value;
    try {
      localStorage.setItem(preferenceKey, value);
    } catch {
      // Keep the choice for this session when storage is unavailable.
    }
    this.refresh();
  };

  register(pack: LanguagePack): () => void {
    const locale = new Intl.Locale(pack.locale).baseName;
    if (this.packs.has(locale)) throw new Error('Duplicate language pack: ' + locale);
    this.packs.set(locale, { ...pack, locale });
    this.refresh();
    return () => {
      this.packs.delete(locale);
      this.refresh();
    };
  }

  reset(): void {
    this.packs.clear();
    this.preference = readPreference();
    this.refresh();
  }
}
