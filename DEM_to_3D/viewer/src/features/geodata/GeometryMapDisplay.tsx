import { useRef, useState, type ReactNode } from 'react';
import type { Locale } from '../../types/dear';
import { useDismissiblePopover } from '../../shared/hooks/useDismissiblePopover';
import { UiIcon } from '../../shared/ui/UiIcon';

/** Display preferences never edit or publish the underlying GIS records. */
export function GeometryMapDisplay({ locale, children }: { locale: Locale; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const title = locale === 'vi' ? 'Hiển thị bản đồ' : 'Map display';
  useDismissiblePopover(root, open, () => setOpen(false));
  return (
    <div ref={root} className="geodata-display">
      <button
        type="button"
        className="button"
        aria-expanded={open}
        aria-controls="gis-map-display"
        onClick={() => setOpen((value) => !value)}
      >
        <UiIcon name="layers" size={18} />
        {locale === 'vi' ? 'Hiển thị' : 'Display'}
      </button>
      {open && (
        <section id="gis-map-display" className="geodata-display-popover" data-popover aria-label={title}>
          <header>
            <strong>{title}</strong>
            <button
              className="icon-button"
              type="button"
              aria-label={locale === 'vi' ? 'Đóng hiển thị bản đồ' : 'Close map display'}
              onClick={() => setOpen(false)}
            >
              <UiIcon name="close" />
            </button>
          </header>
          {children}
        </section>
      )}
    </div>
  );
}
