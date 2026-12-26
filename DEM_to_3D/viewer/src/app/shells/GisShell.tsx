import { StandaloneGeometryWorkspace } from '../StandaloneGeometryWorkspace';
import type { Locale } from '../../types/dear';

/** Standalone GIS editing and drafting shell. */
export function GisShell({ locale }: { locale: Locale }): JSX.Element {
  return <StandaloneGeometryWorkspace locale={locale} />;
}
