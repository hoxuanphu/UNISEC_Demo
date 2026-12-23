import { translator } from '../../shared/i18n/translate';
import { useEffect, useState } from 'react';
import type { Locale } from '../../types/dear';
import { hasGrid, type MapTerrain } from '../../types/terrain';
import { UiIcon } from '../../components/dear/UiIcon';
import { downloadBlob, snapshotFilename, type DecisionSnapshot } from './decisionSnapshot';
import { renderDecisionMap } from './renderDecisionMap';
import { decisionGeoJSON } from './decisionGeoJSON';
import { printDecision } from './printDecision';

export function DecisionExportDialog({
  snapshot,
  terrain,
  imageUrl,
  locale,
  onClose
}: {
  snapshot: DecisionSnapshot;
  terrain: MapTerrain | null;
  imageUrl?: string;
  locale: Locale;
  onClose: () => void;
}): JSX.Element {
  const [preview, setPreview] = useState<{ url: string; blob: Blob } | null>(null);
  const [error, setError] = useState(false),
    [attempt, setAttempt] = useState(0);
  const [printError, setPrintError] = useState(false);
  const t = translator(locale);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setPreview(null);
    setError(false);
    if (hasGrid(terrain) && imageUrl)
      void renderDecisionMap(snapshot, terrain, imageUrl, locale, controller.signal)
        .then((blob) => {
          if (controller.signal.aborted) return;
          url = URL.createObjectURL(blob);
          setPreview({ blob, url });
        })
        .catch(() => {
          if (!controller.signal.aborted) setError(true);
        });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [snapshot, terrain, imageUrl, locale, attempt]);
  return (
    <div className="modal-overlay" onClick={onClose}>
      <section
        className="modal-dialog decision-export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="decision-export-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2 id="decision-export-title">{t('Xuất đánh giá tiếp cận', 'Export access assessment')}</h2>
          <button className="icon-button" aria-label={t('Đóng', 'Close')} onClick={onClose}>
            <UiIcon name="close" />
          </button>
        </header>
        <div className="modal-body">
          {preview ? (
            <img
              className="decision-export-preview"
              src={preview.url}
              alt={t(
                `Bản đồ và đánh giá tiếp cận ${snapshot.community.name}`,
                `Map and access assessment for ${snapshot.community.name}`
              )}
            />
          ) : (
            <div className="decision-export-loading" role={error ? 'alert' : 'status'}>
              {error
                ? t('Không tạo được ảnh bản đồ', 'Map image could not be created')
                : !terrain || !imageUrl
                  ? t('Chưa có ảnh nền phù hợp để xuất bản đồ', 'No compatible imagery available for map export')
                  : t('Đang tạo ảnh bản đồ', 'Preparing map image')}
              {error && (
                <button className="button soft" onClick={() => setAttempt((value) => value + 1)}>
                  {t('Thử lại', 'Retry')}
                </button>
              )}
            </div>
          )}
        </div>
        <footer className="decision-export-actions">
          {printError && (
            <p role="alert">{t('Không mở được bản in. Hãy thử lại.', 'Could not open print. Please retry.')}</p>
          )}
          <details className="export-formats">
            <summary>{t('Định dạng khác', 'Other formats')}</summary>
            <div>
              <button
                className="text-button"
                disabled={!preview}
                onClick={() => {
                  setPrintError(false);
                  if (preview)
                    void printDecision(preview.url, snapshotFilename(snapshot)).catch(() => setPrintError(true));
                }}
              >
                {t('In / lưu PDF', 'Print / save PDF')}
              </button>
              <button
                className="text-button"
                onClick={() =>
                  downloadBlob(
                    new Blob([JSON.stringify(decisionGeoJSON(snapshot), null, 2)], { type: 'application/geo+json' }),
                    snapshotFilename(snapshot) + '.geojson'
                  )
                }
              >
                {t('Tải GeoJSON', 'Download GeoJSON')}
              </button>
              <button
                className="text-button"
                onClick={() =>
                  downloadBlob(
                    new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }),
                    snapshotFilename(snapshot) + '.json'
                  )
                }
              >
                {t('Tải dữ liệu JSON', 'Download JSON')}
              </button>
            </div>
          </details>
          <button
            className="button primary"
            disabled={!preview}
            onClick={() => preview && downloadBlob(preview.blob, snapshotFilename(snapshot) + '.png')}
          >
            <UiIcon name="download" />
            {t('Tải bản đồ PNG', 'Download PNG')}
          </button>
        </footer>
      </section>
    </div>
  );
}
