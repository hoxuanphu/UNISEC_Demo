import { translator } from '../../shared/i18n/translate';
import { useEffect, useRef, useState } from 'react';
import type { GeometryRecord } from '../../geo/vector/types';
import type { Locale } from '../../types/dear';
import { UiIcon } from '../../shared/ui/UiIcon';
import {
  acquisitionLabel,
  availableSarModes,
  rasterUrl,
  sarModeForLayer,
  selectedRasters,
  type AnalysisLayer,
  type SarMode
} from './analysisImagery';
import { imagerySource, type MapCameraPose } from '../../map-engine/core';
import { mountPreparedCompareMap, type PreparedCompareImageItem } from '../../map-engine/leaflet';
import { supportsBasemapTone } from './basemapTone';
import { BasemapToneFilters } from './BasemapToneFilters';
import { comparisonGif } from './comparisonGif';
import { preparedComparisonPair, type ComparisonKind } from './preparedComparison';
import './analysis-imagery.css';
import './prepared-comparison.css';

/** Georeferenced optical and fixed-stretch SAR previews on a single map, with the original KML overlay.
 * Each side retains its own acquisition dates; neither date confirms the KML boundary.
 * Two ways to read change: drag a divider, or blink the same view between dates;
 * the blink exports as a GIF for slides. */
type Mode = 'swipe' | 'blink';
const speeds = [
  [500, '0,5 giây', '0.5 s'],
  [1000, '1 giây', '1 s'],
  [2000, '2 giây', '2 s']
] as const;
export function PreparedImageryComparison({
  layers,
  records,
  selected,
  locale,
  onClose
}: {
  layers: AnalysisLayer[];
  records: GeometryRecord[];
  selected?: GeometryRecord;
  locale: Locale;
  onClose: () => void;
}) {
  const t = translator(locale);
  const available = (['optical', 'sar'] as const).filter((kind) => preparedComparisonPair(layers, kind));
  const [requestedKind, setRequestedKind] = useState<ComparisonKind>('optical');
  const kind = available.includes(requestedKind) ? requestedKind : available[0];
  const pair = preparedComparisonPair(layers, kind);
  const before = pair?.before,
    after = pair?.after;
  const [requestedSarMode, setSarMode] = useState<SarMode>('vv');
  const sarMode = before?.kind === 'sar' ? sarModeForLayer(before, requestedSarMode) : requestedSarMode;
  const assetKey = JSON.stringify([before, after, sarMode]);
  const host = useRef<HTMLDivElement>(null),
    mapHandle = useRef<ReturnType<typeof mountPreparedCompareMap> | null>(null);
  const [position, setPosition] = useState(50),
    [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading'),
    [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<Mode>('swipe'),
    [frame, setFrame] = useState<'before' | 'after'>('before'),
    [playing, setPlaying] = useState(true),
    [delay, setDelay] = useState(1000);
  const [gifState, setGifState] = useState<'idle' | 'working' | 'error'>('idle');
  // Hold frame: switching between optical and SAR keeps the current view, so both read the same ground.
  const [hold, setHold] = useState(false),
    holdRef = useRef(hold);
  holdRef.current = hold;
  const lastView = useRef<MapCameraPose | null>(null);
  const tone = kind === 'optical' && supportsBasemapTone(layers) && !imagerySource.custom;
  const view = useRef({ position, mode, frame });
  view.current = { position, mode, frame };
  useEffect(() => {
    if (!host.current || !before || !after) return;
    const sarCommonBounds =
      before.kind === 'sar' && after.kind === 'sar' && !selected
        ? (() => {
            const a = before.modes.vv.web.latLngBounds,
              b = after.modes.vv.web.latLngBounds;
            return [
              [Math.max(a[0][0], b[0][0]), Math.max(a[0][1], b[0][1])],
              [Math.min(a[1][0], b[1][0]), Math.min(a[1][1], b[1][1])]
            ] as [[number, number], [number, number]];
          })()
        : undefined;
    const mounted = mountPreparedCompareMap(host.current, {
      records,
      selected,
      initialView: holdRef.current ? lastView.current : null,
      sarCommonBounds,
      fallbackBounds: selectedRasters(layers, { layer: after.id, sarMode, opacity: 1 })[0]?.web.latLngBounds,
      initialState: view.current
    });
    mapHandle.current = mounted;
    return () => {
      lastView.current = mounted.getCamera();
      mapHandle.current = null;
      mounted.dispose();
    };
  }, [records, selected, attempt, kind]);
  useEffect(() => {
    const compareMap = mapHandle.current;
    if (!compareMap || !before || !after) return;
    const run = new AbortController();
    setStatus('loading');
    setGifState('idle');
    const load = async () => {
      const items: PreparedCompareImageItem[] = [];
      for (const [layer, pane] of [
        [after, 'comparison-after'],
        [before, 'comparison-before']
      ] as const) {
        const rasters = selectedRasters(layers, { layer: layer.id, sarMode, opacity: 1 });
        const urls = await Promise.all(rasters.map((raster) => rasterUrl(raster.web, run.signal)));
        run.signal.throwIfAborted();
        urls.forEach((url, index) => {
          items.push({
            url,
            bounds: rasters[index].web.latLngBounds,
            pane,
            alt:
              layer.kind === 'sar'
                ? `${t(...layer.name)} ${sarMode.toUpperCase()}`
                : t('Ảnh Planet gốc', 'Original Planet imagery')
          });
        });
      }
      await compareMap.loadImages(items, run.signal);
      if (!run.signal.aborted) setStatus('ready');
    };
    void load().catch(() => {
      if (!run.signal.aborted) setStatus('error');
    });
    return () => {
      run.abort();
      compareMap.clearImages();
    };
  }, [assetKey, records, selected, attempt, locale]);
  useEffect(() => {
    mapHandle.current?.setMask({ position, mode, frame });
  }, [position, mode, frame]);
  useEffect(() => {
    if (mode !== 'blink' || !playing || status !== 'ready') return;
    const timer = setInterval(() => setFrame((value) => (value === 'before' ? 'after' : 'before')), delay);
    return () => clearInterval(timer);
  }, [mode, playing, delay, status]);
  const sourceCredit = before?.kind === 'sar' ? (before.credit ?? before.source) : '© Planet Labs PBC';
  const credit = `${sourceCredit}, ${imagerySource.name}`;
  const exportGif = async () => {
    if (!host.current || !before || !after) return;
    setGifState('working');
    try {
      const title = (vi: string, en: string) =>
        kind === 'sar' ? `SAR ${sarMode.toUpperCase()}, ${t(vi, en)}` : t(vi, en);
      const blob = await comparisonGif({
        container: host.current,
        credit,
        delayMs: delay,
        toneBasemap: tone,
        frames: [
          { pane: 'comparison-before', title: title('Trước', 'Before'), date: acquisitionLabel(before) },
          { pane: 'comparison-after', title: title('Sau', 'After'), date: acquisitionLabel(after) }
        ]
      });
      const url = URL.createObjectURL(blob),
        link = document.createElement('a');
      link.href = url;
      link.download = `${kind === 'sar' ? 'DEAR-SAR-' + sarMode.toUpperCase() : 'DEAR-Planet'}-before-after.gif`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setGifState('idle');
    } catch {
      setGifState('error');
    }
  };
  return (
    <div className="modal-overlay" onClick={onClose}>
      <section
        className="modal-dialog prepared-comparison"
        role="dialog"
        aria-modal="true"
        aria-labelledby="prepared-comparison-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <h2 id="prepared-comparison-title">
            {t('Đối chiếu vùng sạt trên ảnh', 'Compare mapped extents with imagery')}
          </h2>
          <button className="icon-button" aria-label={t('Đóng', 'Close')} onClick={onClose}>
            <UiIcon name="close" />
          </button>
        </header>
        <div className="prepared-comparison-sources">
          <div className="prepared-comparison-modes" role="group" aria-label={t('Loại ảnh', 'Imagery type')}>
            {available.map((value) => (
              <button
                key={value}
                type="button"
                disabled={gifState === 'working'}
                aria-pressed={kind === value}
                onClick={() => {
                  setRequestedKind(value);
                  setFrame('before');
                }}
              >
                {value === 'sar' ? t(...preparedComparisonPair(layers, 'sar')!.before.name) : 'PlanetScope'}
              </button>
            ))}
          </div>
          {available.length > 1 && (
            <button
              type="button"
              className="prepared-comparison-hold"
              aria-pressed={hold}
              title={t('Đổi loại ảnh vẫn giữ nguyên vùng đang xem', 'Switching imagery type keeps the current view')}
              onClick={() => setHold((value) => !value)}
            >
              <UiIcon name="fit" size={16} />
              {t('Giữ khung', 'Hold frame')}
            </button>
          )}
          {kind === 'sar' && (
            <>
              <label>
                {t('Kênh SAR', 'SAR channel')}
                <select
                  aria-label={t('Kênh SAR', 'SAR channel')}
                  value={sarMode}
                  disabled={gifState === 'working'}
                  onChange={(event) => setSarMode(event.target.value as SarMode)}
                >
                  {before?.kind === 'sar' &&
                    availableSarModes(before).map((mode) => (
                      <option key={mode} value={mode}>
                        {mode === 'rgb' ? t('Tổ hợp', 'Composite') : mode.toUpperCase()}
                      </option>
                    ))}
                </select>
              </label>
              <span className="prepared-comparison-sar-scale">
                {sarMode === 'rgb'
                  ? 'R: VV, G: VH, B: VV/VH'
                  : before?.kind === 'sar'
                    ? `${before.rangesDb[sarMode]?.[0]} – ${before.rangesDb[sarMode]?.[1]} dB`
                    : ''}
              </span>
            </>
          )}
        </div>
        <div className="prepared-comparison-stage">
          <div className="prepared-comparison-map" ref={host} />
          {before && after && mode === 'blink' && (
            <p className="prepared-comparison-badge" aria-live="polite">
              <strong>{frame === 'before' ? t('Trước', 'Before') : t('Sau', 'After')}</strong>
              {acquisitionLabel(frame === 'before' ? before : after)}
            </p>
          )}
        </div>
        {/* The basemap takes the Planet scene's measured tone, as on the main map; Planet pixels stay original. */}
        <BasemapToneFilters host={host} active={tone} />
        <div className="prepared-comparison-controls">
          <div className="prepared-comparison-modes" role="group" aria-label={t('Cách so sánh', 'Comparison mode')}>
            <button type="button" aria-pressed={mode === 'swipe'} onClick={() => setMode('swipe')}>
              {t('Kéo so sánh', 'Swipe')}
            </button>
            <button
              type="button"
              aria-pressed={mode === 'blink'}
              onClick={() => {
                setMode('blink');
                setPlaying(true);
              }}
            >
              {t('Nhấp nháy', 'Blink')}
            </button>
          </div>
          {before &&
            after &&
            (mode === 'swipe' ? (
              <label className="prepared-comparison-slider">
                <span>
                  {t('Trước', 'Before')}
                  <small>{acquisitionLabel(before)}</small>
                </span>
                <input
                  type="range"
                  min="0"
                  max="100"
                  aria-label={t('Vị trí so ảnh', 'Image comparison position')}
                  value={position}
                  onChange={(event) => setPosition(Number(event.target.value))}
                />
                <span>
                  {t('Sau', 'After')}
                  <small>{acquisitionLabel(after)}</small>
                </span>
              </label>
            ) : (
              <div className="prepared-comparison-blink">
                <button type="button" className="button" onClick={() => setPlaying((value) => !value)}>
                  {playing ? t('Dừng', 'Pause') : t('Chạy', 'Play')}
                </button>
                <div className="prepared-comparison-frames" role="group" aria-label={t('Ảnh đang xem', 'Shown image')}>
                  <button
                    type="button"
                    aria-pressed={frame === 'before'}
                    onClick={() => {
                      setPlaying(false);
                      setFrame('before');
                    }}
                  >
                    {t('Trước', 'Before')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={frame === 'after'}
                    onClick={() => {
                      setPlaying(false);
                      setFrame('after');
                    }}
                  >
                    {t('Sau', 'After')}
                  </button>
                </div>
                <label className="prepared-comparison-speed">
                  {t('Mỗi ảnh', 'Each image')}
                  <select value={delay} onChange={(event) => setDelay(Number(event.target.value))}>
                    {speeds.map(([ms, vi, en]) => (
                      <option key={ms} value={ms}>
                        {t(vi, en)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ))}
          <button
            type="button"
            className="button prepared-comparison-gif"
            disabled={status !== 'ready' || gifState === 'working'}
            onClick={() => void exportGif()}
          >
            <UiIcon name="download" size={16} />
            {gifState === 'working' ? t('Đang tạo GIF', 'Creating GIF') : t('Tải GIF', 'Download GIF')}
          </button>
        </div>
        <footer>
          <p>
            {kind === 'sar'
              ? t('Cùng thang dB, chưa kiểm tra cùng quỹ đạo.', 'Same dB scale; orbit match not checked.')
              : t('Màu gốc. Ranh KML có thể khác ngày ảnh.', 'Original colours. KML dates may differ.')}
          </p>
          <small>
            {sourceCredit}. {t('Ảnh nền', 'Basemap')}: {imagerySource.name}
          </small>
          {gifState === 'error' && (
            <span role="alert">
              {t(
                'Chưa tạo được GIF. Đợi ảnh nền tải xong rồi thử lại.',
                'Could not create the GIF. Wait for the basemap to load and retry.'
              )}
            </span>
          )}
          {status === 'loading' && <span role="status">{t('Đang tải ảnh', 'Loading imagery')}</span>}
          {status === 'error' && (
            <span role="status">
              {t('Chưa tải được cặp ảnh.', 'Could not load the image pair.')}{' '}
              <button className="text-button" onClick={() => setAttempt((value) => value + 1)}>
                {t('Thử lại', 'Retry')}
              </button>
            </span>
          )}
        </footer>
      </section>
    </div>
  );
}
