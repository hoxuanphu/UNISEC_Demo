import { DrillPublic } from '../../features/tracking/DrillPublic';
import type { Locale } from '../../types/dear';

/** Public alerts shell (read-only, PII-free summary). */
export function PublicAlertsShell({ locale }: { locale: Locale }): JSX.Element {
  return <DrillPublic locale={locale} />;
}
