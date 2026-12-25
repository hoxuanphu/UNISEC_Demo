import type { Locale } from '../../types/dear';

export type Translate = (vi: string, en: string) => string;
const inVietnamese: Translate = (vi) => vi;
const inEnglish: Translate = (_vi, en) => en;

/** The same function for a language on every call, so it is safe in hook dependencies. */
export const translator = (locale: Locale): Translate => (locale === 'en' ? inEnglish : inVietnamese);

/** Language tag for dates and numbers. */
export const localeTag = (locale: Locale): string => (locale === 'en' ? 'en-GB' : 'vi-VN');
