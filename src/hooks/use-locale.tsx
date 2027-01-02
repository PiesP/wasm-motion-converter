import defaultTranslationsJson from '@i18n/en.json';
import {
  DEFAULT_LOCALE,
  LOCALES,
  isAppLocale,
  type Locale,
  type LocaleInfo,
  type SettingLocale,
  type TranslationKeys,
  type Translations,
} from '@t/i18n-types';
import { LOCALE_STORAGE_KEY } from '@utils/constants';
import { detectInitialLocale, detectUserLocale, updateDocumentLang } from '@utils/format-utils';
import { logger } from '@utils/logger';
import type { Component, JSX } from 'solid-js';
import { createContext, createEffect, createSignal, onCleanup, Show, useContext } from 'solid-js';

export interface LocaleContextValue {
  /** Resolved preference for formatting, including while translations load. */
  locale: () => Locale;
  /** Set the language setting — 'auto' for browser detection, or a concrete locale. */
  setLocale: (setting: SettingLocale) => void;
  /** The raw user choice — may be 'auto' or a concrete locale. */
  settingLocale: () => SettingLocale;
  t: <K extends keyof TranslationKeys>(
    key: K,
    params?: Record<string, string | number>
  ) => TranslationKeys[K];
  /** Language and direction of the text currently on screen. */
  localeInfo: () => LocaleInfo;
  isRTL: () => boolean;
  supportedLocales: typeof LOCALES;
}

const LocaleContext = createContext<LocaleContextValue | undefined>(undefined);

interface TranslationBundle {
  info: LocaleInfo;
  translations: Translations;
}

const defaultBundle: TranslationBundle = {
  info: LOCALES.find((locale) => locale.code === DEFAULT_LOCALE)!,
  translations: defaultTranslationsJson as Translations,
};
const translationCache = new Map<Locale, TranslationBundle>([[DEFAULT_LOCALE, defaultBundle]]);

/** Explicit bundle coverage; methods can be replaced in focused loader-failure tests. */
export const localeLoaders = {
  en: () => import('@i18n/en.json'),
  ko: () => import('@i18n/ko.json'),
  ja: () => import('@i18n/ja.json'),
  'zh-CN': () => import('@i18n/zh-CN.json'),
  es: () => import('@i18n/es.json'),
  ar: () => import('@i18n/ar.json'),
} satisfies Record<Locale, () => Promise<{ default: Record<string, string> }>>;

async function loadTranslations(locale: Locale): Promise<TranslationBundle> {
  const cached = translationCache.get(locale);
  if (cached) return cached;
  const bundle = {
    info: LOCALES.find((item) => item.code === locale)!,
    translations: (await localeLoaders[locale]()).default as Translations,
  };
  translationCache.set(locale, bundle);
  return bundle;
}

function saveLocale(setting: SettingLocale): void {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, setting);
  } catch {
    /* noop */
  }
}

/**
 * Resolve the initial SettingLocale from localStorage.
 * If the stored value is 'auto' (or missing), returns 'auto'.
 * If a concrete locale is stored, returns that locale.
 */
function resolveInitialSetting(storageKey: string): SettingLocale {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored === 'auto') return 'auto';
    if (isAppLocale(stored)) return stored;
  } catch {
    /* localStorage unavailable */
  }
  // No stored preference — browser detection was used, so setting is 'auto'.
  return 'auto';
}

export interface LocaleProviderProps {
  children: JSX.Element;
  initialLocale?: Locale;
}

const Provider = LocaleContext.Provider;

export const LocaleProvider: Component<LocaleProviderProps> = (props) => {
  // Resolve initial setting and concrete locale from localStorage or browser detection.
  const initialLocale = props.initialLocale ?? detectInitialLocale(LOCALE_STORAGE_KEY);
  const initialSetting = resolveInitialSetting(LOCALE_STORAGE_KEY);

  const initialBundle = translationCache.get(initialLocale);
  const [settingLocale, setSettingLocale] = createSignal<SettingLocale>(initialSetting);
  const [locale, setLocaleSignal] = createSignal<Locale>(initialLocale);
  const [bundle, setBundle] = createSignal<TranslationBundle | undefined>(initialBundle);

  // Match the initially rendered bundle (or English fallback while loading).
  updateDocumentLang(
    initialBundle?.info.code ?? DEFAULT_LOCALE,
    initialBundle?.info.dir ?? defaultBundle.info.dir
  );
  createEffect(() => {
    const requested = locale();
    const cached = translationCache.get(requested);
    if (cached) {
      if (bundle()?.info.code !== cached.info.code) {
        updateDocumentLang(cached.info.code, cached.info.dir);
        setBundle(cached);
      }
      return;
    }
    let current = true;
    onCleanup(() => {
      current = false;
    });

    const display = (loaded: TranslationBundle) => {
      if (!current) return;
      updateDocumentLang(loaded.info.code, loaded.info.dir);
      setBundle(loaded);
    };
    void loadTranslations(requested).then(display, () => {
      logger.warn('general', 'i18n.load-failed', { locale: requested });
      display(defaultBundle);
    });
  });

  const setLocale = (setting: SettingLocale): void => {
    const resolved =
      setting === 'auto'
        ? detectUserLocale(
            LOCALES.map((l) => l.code),
            DEFAULT_LOCALE
          )
        : setting;
    setSettingLocale(setting);
    setLocaleSignal(resolved);
    saveLocale(setting);
  };

  const t = <K extends keyof TranslationKeys>(
    key: K,
    params?: Record<string, string | number>
  ): TranslationKeys[K] => {
    const loaded = bundle()?.translations;
    if (loaded) {
      const value = loaded[key];
      if (params && typeof value === 'string') {
        return value.replace(/\{(\w+)\}/g, (match, name: string) =>
          Object.hasOwn(params, name) ? String(params[name]) : match
        ) as TranslationKeys[K];
      }
      return value;
    }
    return key as unknown as TranslationKeys[K];
  };

  const localeInfo = (): LocaleInfo => bundle()?.info ?? defaultBundle.info;
  const isRTL = (): boolean => localeInfo().dir === 'rtl';

  const value: LocaleContextValue = {
    locale,
    setLocale,
    settingLocale,
    t,
    localeInfo,
    isRTL,
    supportedLocales: LOCALES,
  };

  return (
    <Show
      when={bundle()}
      fallback={
        <div class="flex min-h-screen items-center justify-center bg-bg-base">
          <div class="animate-pulse text-brand">Loading...</div>
        </div>
      }
    >
      <Provider value={value}>{props.children}</Provider>
    </Show>
  );
};

export function useLocale(): LocaleContextValue {
  const context = useContext(LocaleContext);
  if (!context) throw new Error('useLocale must be used within a LocaleProvider');
  return context;
}
