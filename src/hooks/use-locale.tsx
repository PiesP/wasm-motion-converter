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
import { createContext, createEffect, createSignal, Show, useContext } from 'solid-js';

export interface LocaleContextValue {
  /** The resolved concrete locale (never 'auto'). */
  locale: () => Locale;
  /** Set the language setting — 'auto' for browser detection, or a concrete locale. */
  setLocale: (setting: SettingLocale) => void;
  /** The raw user choice — may be 'auto' or a concrete locale. */
  settingLocale: () => SettingLocale;
  t: <K extends keyof TranslationKeys>(
    key: K,
    params?: Record<string, string | number>
  ) => TranslationKeys[K];
  localeInfo: () => LocaleInfo;
  isRTL: () => boolean;
  supportedLocales: typeof LOCALES;
}

const LocaleContext = createContext<LocaleContextValue | undefined>(undefined);

const defaultTranslations = defaultTranslationsJson as Translations;
const translationCache = new Map<Locale, Translations>([[DEFAULT_LOCALE, defaultTranslations]]);

/** Explicit bundle coverage; methods can be replaced in focused loader-failure tests. */
export const localeLoaders = {
  en: () => import('@i18n/en.json'),
  ko: () => import('@i18n/ko.json'),
  ja: () => import('@i18n/ja.json'),
  'zh-CN': () => import('@i18n/zh-CN.json'),
  es: () => import('@i18n/es.json'),
  ar: () => import('@i18n/ar.json'),
} satisfies Record<Locale, () => Promise<{ default: Record<string, string> }>>;

async function importLocale(locale: Locale): Promise<Translations> {
  return (await localeLoaders[locale]()).default as Translations;
}

async function loadTranslations(locale: Locale): Promise<Translations> {
  const cached = translationCache.get(locale);
  if (cached) return cached;
  try {
    const translations = await importLocale(locale);
    translationCache.set(locale, translations);
    return translations;
  } catch (error) {
    logger.warn('general', 'i18n.load-failed', { locale });
    if (locale !== DEFAULT_LOCALE) return loadTranslations(DEFAULT_LOCALE);
    logger.error('general', 'i18n.default-load-failed', { locale, error });
    return defaultTranslations;
  }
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

  const [settingLocale, setSettingLocale] = createSignal<SettingLocale>(initialSetting);
  const [locale, setLocaleSignal] = createSignal<Locale>(initialLocale);
  const [translations, setTranslations] = createSignal<Translations | null>(null);

  // Load translations when locale changes.
  // The effect tracks locale() so it re-runs on language switch.
  // On re-run: sync document attr update, async load translations, then
  // update the translations signal — which triggers re-renders in every
  // component that calls t() (because t() reads translations()).
  // We do NOT unmount children mid-switch; <Show when={translations()}>
  // keeps them mounted once translations are first loaded.
  //
  // Generation counter prevents stale loads from overwriting newer ones
  // when the user rapidly switches locales.
  let loadGeneration = 0;
  createEffect(() => {
    const currentLocaleValue = locale();
    const info = LOCALES.find((l) => l.code === currentLocaleValue)!;
    updateDocumentLang(currentLocaleValue, info.dir);
    const gen = ++loadGeneration;
    void loadTranslations(currentLocaleValue)
      .then((loaded) => {
        if (gen === loadGeneration) {
          setTranslations(loaded);
        }
      })
      .catch((error: unknown) => {
        logger.error('general', 'i18n.unexpected-load-failed', {
          locale: currentLocaleValue,
          error,
        });
        if (gen === loadGeneration) {
          setTranslations(defaultTranslations);
        }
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
    const loaded = translations();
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

  const localeInfo = (): LocaleInfo => LOCALES.find((l) => l.code === locale())!;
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
      when={translations()}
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
