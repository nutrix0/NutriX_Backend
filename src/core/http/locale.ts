import type { Request } from 'express';

export const SUPPORTED_LOCALES = ['en', 'hi'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export interface LocalizedText {
  en: string;
  hi?: string | undefined;
}

/** Picks the best supported locale from `Accept-Language`, defaulting to English. */
export function resolveLocale(req: Request): Locale {
  const match = req.acceptsLanguages(...SUPPORTED_LOCALES);
  return match === 'hi' ? 'hi' : 'en';
}

export function localize(text: LocalizedText, locale: Locale): string {
  return (locale === 'hi' ? text.hi : undefined) ?? text.en;
}
