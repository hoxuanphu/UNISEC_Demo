import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import { roadGeographic } from '../../geo/projection';
import type { Locale } from '../../types/dear';
import { translator } from '../../shared/i18n/translate';
import { useTerrainWorkspace } from '../terrain/useTerrainWorkspace';
import { useLocalNetwork } from '../routes/networkContext';

type Summary = {
  requests: number;
  warnings: Array<{ kind: 'suspected-landslide' | 'road-damage' | 'water'; latitude: number; longitude: number }>;
};
const noop = () => {};
export function DrillPublic({ locale }: { locale: Locale }) {
  const t = translator(locale);
  const ref = useRef<HTMLDivElement>(null);
  const { manifest, packet } = useTerrainWorkspace({ mapMode: '2d', on3DUnavailable: noop });
  const { network } = useLocalNetwork(manifest?.roadNetwork?.url);
  const [summary, setSummary] = useState<Summary>();
  const [online, setOnline] = useState(false);
  const group = useRef<L.LayerGroup>();
  useEffect(() => {
    let timer: number;
    const controller = new AbortController();
    const tick = async () => {
      try {
        const response = await fetch('/api/drill/public', {
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)])
        });
        if (!response.ok) throw new Error();
        const next: Summary = await response.json();
        setSummary((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
        setOnline(true);
      } catch {
        setOnline(false);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(tick, 1000);
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (!ref.current || !packet) return;
    const map = L.map(ref.current, { attributionControl: false });
    const ll = (point: { x: number; y: number }): L.LatLngTuple => {
      const p = roadGeographic(point);
      return [p.latitude, p.longitude];
    };
    for (const r of [...packet.roads, ...(network?.roads ?? [])]) {
      L.polyline(r.points.map(ll), {
        weight: r.status === 'blocked' ? 4 : 2,
        color: r.status === 'blocked' ? '#982415' : '#687c8d'
      }).addTo(map);
    }
    for (const h of packet.hazards) {
      const name = document.createElement('span');
      name.textContent = h.name[locale === 'vi' ? 0 : 1];
      L.circleMarker(ll(h.projected), { radius: 7, color: '#ae4800', fillOpacity: 0.8 }).addTo(map).bindTooltip(name);
    }
    map.fitBounds(L.latLngBounds(packet.aoi.points.map(ll)), { padding: [15, 15] });
    group.current = L.layerGroup().addTo(map);
    return () => {
      group.current = undefined;
      map.remove();
    };
  }, [packet, network, locale]);
  useEffect(() => {
    const layer = group.current;
    if (!layer) return;
    layer.clearLayers();
    for (const w of summary?.warnings ?? []) {
      L.circleMarker([w.latitude, w.longitude], { radius: 10, color: '#6b2191', fillOpacity: 0.5 })
        .addTo(layer)
        .bindTooltip(
          w.kind === 'water'
            ? locale === 'vi'
              ? 'Nghi ngập'
              : 'Possible flooding'
            : w.kind === 'road-damage'
              ? locale === 'vi'
                ? 'Hỏng đường'
                : 'Road damage'
              : locale === 'vi'
                ? 'Nghi sạt lở'
                : 'Possible landslide'
        );
    }
  }, [summary, packet, network, locale]);
  return (
    <main className="drill-team drill-public">
      <strong role="status">
        {t('Diễn tập', 'Drill')} ·{' '}
        {online
          ? t('Đã kết nối', 'Connected')
          : t('Chưa kết nối · có thể thiếu cập nhật', 'Disconnected · updates may be missing')}
      </strong>
      <h1>{t('Cảnh báo cộng đồng', 'Community alerts')}</h1>
      <p>{packet?.incident.title?.[locale === 'vi' ? 0 : 1]}</p>
      <div ref={ref} className="drill-map" />
      <p>
        {t(
          'Đỏ · đường bị chặn. Cam · điểm cảnh báo. Tím · tin hiện trường chưa xác minh.',
          'Red · closed roads. Orange · alerts. Purple · unverified field reports.'
        )}
      </p>
      {summary && (
        <p>
          {t(summary.requests + ' yêu cầu cứu hộ đã ghi nhận', summary.requests + ' rescue request(s) recorded')} ·{' '}
          {summary.warnings.length} {t('tin nguy cơ', 'hazard reports')}
        </p>
      )}
      <p>
        {t(
          'Không dùng sơ đồ diễn tập này để dẫn đường ngoài thực địa.',
          'Exercise map only. Do not use for field navigation.'
        )}
      </p>
      <a href="?drill=1">{t('Vào ứng dụng để báo tin hoặc cầu cứu', 'Open the app to report or request rescue')}</a>
    </main>
  );
}
