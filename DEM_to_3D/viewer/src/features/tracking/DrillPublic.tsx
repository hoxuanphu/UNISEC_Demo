import { useEffect, useRef, useSyncExternalStore } from 'react';
import { mountPublicAlertsMap } from '../../map-engine/leaflet';
import { useRepositories, useRepositoryConnection } from '../../repositories/RepositoryContext';
import type { Locale } from '../../types/dear';
import { translator } from '../../shared/i18n/translate';
import { useTerrainWorkspace } from '../terrain/useTerrainWorkspace';
import { useLocalNetwork } from '../routes/networkContext';

const noop = () => {};
function ApiPublicAlerts({ locale }: { locale: Locale }) {
  const t = translator(locale);
  const ref = useRef<HTMLDivElement>(null);
  const { publicAlerts } = useRepositories();
  const { summary, online } = useSyncExternalStore(publicAlerts.subscribe, publicAlerts.snapshot);
  const mapHandle = useRef<ReturnType<typeof mountPublicAlertsMap>>();
  useEffect(() => {
    if (!ref.current) return;
    const mounted = mountPublicAlertsMap(ref.current, {
      roads: [],
      hazards: [],
      aoiPoints: [],
      locale
    });
    mapHandle.current = mounted;
    return () => {
      mapHandle.current = undefined;
      mounted.dispose();
    };
  }, [locale]);
  useEffect(() => {
    mapHandle.current?.setWarnings(summary?.warnings ?? [], locale);
  }, [summary, locale]);
  const summaryCode =
    summary && typeof summary === 'object' && 'code' in summary && typeof summary.code === 'string' ? summary.code : '';
  return (
    <main className="drill-team drill-public">
      <strong role="status">
        {t('Công khai', 'Public')} ·{' '}
        {online
          ? t('Đã kết nối', 'Connected')
          : t('Chưa kết nối · có thể thiếu cập nhật', 'Disconnected · updates may be missing')}
      </strong>
      <h1>{t('Cảnh báo cộng đồng', 'Community alerts')}</h1>
      {summaryCode && <p>{summaryCode}</p>}
      <div ref={ref} className="drill-map" />
      <p>
        {t(
          'Tím · tin nguy cơ hiện trường (tọa độ làm tròn, không chứa thông tin cá nhân).',
          'Purple · public hazard reports (rounded coordinates, no personal data).'
        )}
      </p>
      {summary && (
        <p>
          {t(summary.requests + ' yêu cầu cứu hộ đã ghi nhận', summary.requests + ' rescue request(s) recorded')} ·{' '}
          {summary.warnings.length} {t('tin nguy cơ', 'hazard reports')}
        </p>
      )}
      <a href={'?lang=' + locale}>{t('Đăng nhập để báo tin hoặc cầu cứu', 'Sign in to report or request rescue')}</a>
    </main>
  );
}

function PreparedDrillPublic({ locale }: { locale: Locale }) {
  const t = translator(locale);
  const ref = useRef<HTMLDivElement>(null);
  const { publicAlerts } = useRepositories();
  const { manifest, packet } = useTerrainWorkspace({ mapMode: '2d', on3DUnavailable: noop });
  const { network } = useLocalNetwork(manifest?.roadNetwork?.url, undefined, manifest?.crs ?? packet?.crs);
  const { summary, online } = useSyncExternalStore(publicAlerts.subscribe, publicAlerts.snapshot);
  const mapHandle = useRef<ReturnType<typeof mountPublicAlertsMap>>();
  useEffect(() => {
    if (!ref.current || !packet) return;
    const mounted = mountPublicAlertsMap(ref.current, {
      roads: [...packet.roads, ...(network?.roads ?? [])],
      hazards: packet.hazards,
      aoiPoints: packet.aoi.points,
      locale,
      crs: manifest?.crs ?? packet.crs
    });
    mapHandle.current = mounted;
    return () => {
      mapHandle.current = undefined;
      mounted.dispose();
    };
  }, [packet, network, locale, manifest?.crs]);
  useEffect(() => {
    mapHandle.current?.setWarnings(summary?.warnings ?? [], locale);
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

export function DrillPublic({ locale }: { locale: Locale }) {
  const { isApi } = useRepositoryConnection();
  return isApi ? <ApiPublicAlerts locale={locale} /> : <PreparedDrillPublic locale={locale} />;
}
