'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { DirectionProvider } from '@radix-ui/react-direction';
import i18n from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';

const RIGHT_TO_LEFT = ['ar'];

/**
 * Finds the person's language and lays the page out in its reading direction. The language is the one
 * saved in this browser under `language`, else the browser's own. The texts are in English only.
 */
export function I18nProvider({ children }: { children: ReactNode }) {
  const [direction, setDirection] = useState<'ltr' | 'rtl'>('ltr');

  useEffect(() => {
    const follow = (language: string) => setDirection(RIGHT_TO_LEFT.includes(language) ? 'rtl' : 'ltr');
    i18n.on('languageChanged', follow);
    if (i18n.language) {
      follow(i18n.language);
    } else if (!i18n.isInitializing) {
      void i18n.use(LanguageDetector).init({
        fallbackLng: 'en',
        detection: { order: ['localStorage', 'navigator', 'htmlTag'], caches: ['localStorage'], lookupLocalStorage: 'language' },
      });
    }
    return () => i18n.off('languageChanged', follow);
  }, []);

  useEffect(() => {
    document.documentElement.dir = direction;
  }, [direction]);

  // Children stay in the same place in the tree before and after the language is known: mounting the
  // app a second time would lose what a page took out of the address (first run).
  return <DirectionProvider dir={direction}>{children}</DirectionProvider>;
}
