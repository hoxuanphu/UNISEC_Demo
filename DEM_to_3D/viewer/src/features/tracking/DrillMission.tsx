import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { projectedPathLength } from '../../geo/pathGeometry';
import type { DispatchOrder } from './dispatchOrders';
import { mountMissionMap } from '../../map-engine/leaflet';
import type { Locale } from '../../types/dear';
import { translator } from '../../shared/i18n/translate';
import type { useRescueDispatch } from './useRescueDispatch';
import { useRepositoryConnection } from '../../repositories/RepositoryContext';
import './drill.css';

type Mission = ReturnType<typeof useRescueDispatch>;
const none = () => () => {};
function MissionMap({ mission, order, crs }: { mission: Mission; order: DispatchOrder; crs?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const feed = mission.order?.id === order.id ? mission.feed : null;
  useEffect(() => {
    if (!ref.current) return;
    const mounted = mountMissionMap(ref.current, { order, feed, crs });
    return () => mounted.dispose();
  }, [feed, order, crs]);
  return <div className="drill-map" ref={ref} />;
}
export function DrillMission({
  mission,
  locale,
  team = false,
  resident = false,
  crs
}: {
  mission: Mission;
  locale: Locale;
  team?: boolean;
  resident?: boolean;
  crs?: string;
}) {
  const { order, online, feed, invalid } = mission;
  const { isDrill } = useRepositoryConnection();
  const [selection, setSelection] = useState<string>();
  const [failed, setFailed] = useState(false);
  const t = translator(locale);
  const remaining = useSyncExternalStore(feed?.subscribe ?? none, () => {
    const m = feed?.getSnapshot()[0]?.remainingM ?? -1;
    return team ? Math.ceil(m) : Math.sign(m);
  });
  if (!isDrill) return null;
  const phase = order?.phase;
  const choices = order ? [order, ...(order.alternatives ?? [])] : [];
  const preview = choices.find((item) => item.id === selection) ?? order;
  const lang = locale === 'vi' ? 0 : 1;
  const labels = {
    pending: t('Chờ đội xác nhận', 'Awaiting team confirmation'),
    declined: t('Đội từ chối · cần điều lại', 'Declined · reassign'),
    accepted:
      remaining === 0
        ? t('Đến điểm tiếp cận · chờ xác nhận', 'At approach · awaiting contact')
        : t('Đội đã nhận lệnh', 'Team accepted'),
    contact: t('Đã tiếp xúc', 'Contact confirmed'),
    handover: t('Đã bàn giao', 'Handover confirmed')
  };
  const visible = order && (!resident || order.target.id === 'GPS-AP01');
  const status = !online
    ? t('Chưa kết nối · dữ liệu có thể cũ', 'Disconnected · data may be stale')
    : invalid
      ? t('Tạm dừng · cần kiểm tra tuyến', 'Suspended · recheck route')
      : visible && phase
        ? order.recalledAt
          ? mission.busy
            ? t('Đã thu hồi · đang về', 'Recalled · returning')
            : t('Đã về điểm tập kết', 'Back at base')
          : labels[phase]
        : t('Đã kết nối', 'Connected');
  const send = async (action: NonNullable<typeof phase>) => {
    setFailed((await mission.respond(action, preview?.id)) !== 'saved');
  };
  return (
    <aside className={team ? 'drill-team' : 'drill-status'} data-connected={online}>
      <strong role="status">
        {t('Diễn tập', 'Drill')} · {status}
      </strong>
      {team && (
        <>
          <h1>{t('Đội cứu hộ 05', 'Rescue team 05')}</h1>
          {order && preview && online && phase !== 'declined' ? (
            <>
              <h2>{order.target.name[locale === 'vi' ? 0 : 1]}</h2>
              {phase === 'pending' && !order.recalledAt && (
                <label className="drill-choice">
                  {t('Tuyến tiếp cận', 'Approach route')}
                  <select value={preview.id} onChange={(event) => setSelection(event.target.value)}>
                    {choices.map((item, i) => (
                      <option key={item.id} value={item.id}>
                        {i + 1}. {item.routeLabel?.[lang]} · {Math.round(projectedPathLength(item.points))} m{' '}
                        {i === 0 ? t('· Điều phối chọn', '· Coordinator choice') : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p>
                {preview.routeLabel?.[lang]} · {new Date(order.phaseAt ?? order.at).toLocaleTimeString()}
              </p>
              <MissionMap mission={mission} order={preview} crs={crs} />
              <p>
                {t(
                  'Xanh · đường hiện hữu. Cam đứt nét · lối DEM chưa xác minh.',
                  'Blue · mapped road. Orange dashes · unverified DEM path.'
                )}
              </p>
              <p>
                {t('Sơ đồ tuyến mô phỏng · còn', 'Simulated route · remaining')}{' '}
                {order.id === preview.id ? Math.max(0, remaining) : Math.round(projectedPathLength(preview.points))} m
              </p>
              {!order.recalledAt && (
                <div className="drill-actions">
                  {phase === 'pending' && (
                    <>
                      <button className="button primary" onClick={() => void send('accepted')}>
                        {t('Nhận lệnh', 'Accept mission')}
                      </button>
                      <button className="button" onClick={() => void send('declined')}>
                        {t('Từ chối', 'Decline')}
                      </button>
                    </>
                  )}
                  {phase === 'accepted' && (
                    <button className="button primary" disabled={remaining !== 0} onClick={() => void send('contact')}>
                      {t('Xác nhận tiếp xúc', 'Confirm contact')}
                    </button>
                  )}
                  {phase === 'contact' && (
                    <button className="button primary" onClick={() => void send('handover')}>
                      {t('Xác nhận bàn giao', 'Confirm handover')}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <p>{t('Chưa có lệnh khả dụng.', 'No active order.')}</p>
          )}
          {failed && (
            <p role="alert">
              {t('Chưa ghi được phản hồi. Kiểm tra lệnh mới nhất.', 'Response not saved. Check the latest order.')}
            </p>
          )}
          <a href="?drill=1">{t('Trở về', 'Return')}</a>
        </>
      )}
    </aside>
  );
}
