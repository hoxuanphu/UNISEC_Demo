import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DispatchPhase, DispatchPhaseV2 } from '../../contracts/dispatch';
import { projectedPathLength } from '../../geo/pathGeometry';
import { mountMissionMap } from '../../map-engine/leaflet';
import { useRepositories, useRepositoryConnection } from '../../repositories/RepositoryContext';
import { translator } from '../../shared/i18n/translate';
import type { Locale } from '../../types/dear';
import type { DispatchOrder } from './dispatchOrders';
import type { useRescueDispatch } from './useRescueDispatch';
import './drill.css';

type Mission = ReturnType<typeof useRescueDispatch>;
const none = () => () => {};
const TERMINAL_OR_LOCKED_STATUSES = new Set(['suspended', 'completed', 'cancelled', 'declined']);

/** Resolve the option ID sent as `choiceId` when accepting a pending dispatch order. */
export function resolveChoiceOptionId(
  choice: Pick<DispatchOrder, 'id' | 'choiceId'> | undefined,
  isPrimaryChoice: boolean,
  isApi: boolean
): string | undefined {
  if (!choice) return undefined;
  if (!isApi) return choice.id;
  return isPrimaryChoice ? (choice.choiceId ?? choice.id) : choice.id;
}

/** True only when online and the order is neither suspended nor in a terminal status. */
export function isOrderActionable(order: Pick<DispatchOrder, 'status'> | null, online: boolean): boolean {
  if (!online || !order) return false;
  return !TERMINAL_OR_LOCKED_STATUSES.has(order.status ?? '');
}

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
  const { isDrill, isApi, lastSyncedAt: connSyncedAt } = useRepositoryConnection();
  const { ops } = useRepositories();
  const [selection, setSelection] = useState<string>();
  const [failed, setFailed] = useState(false);
  const t = translator(locale);
  const remaining = useSyncExternalStore(
    feed?.subscribe ?? none,
    () => {
      const m = feed?.getSnapshot()[0]?.remainingM ?? -1;
      return team ? Math.ceil(m) : Math.sign(m);
    },
    () => -1
  );
  if (!isDrill && !isApi) return null;

  const phase: DispatchPhaseV2 | DispatchPhase | undefined = isApi ? (order?.phaseV2 ?? order?.phase) : order?.phase;
  const choices = order ? [order, ...(order.alternatives ?? [])] : [];
  const previewIndex = Math.max(
    0,
    choices.findIndex((item) => item.id === selection)
  );
  const preview = choices[previewIndex] ?? order;
  const lang = locale === 'vi' ? 0 : 1;
  const syncedAt = mission.lastSyncedAt ?? connSyncedAt;
  const conflict = isApi ? (mission.conflict ?? ops.dispatch.lastConflict?.() ?? null) : null;
  const needsResumeConfirm = isApi && conflict?.code === 'resume_confirmation_required';

  const labels: Record<DispatchPhaseV2, string> = {
    pending: t('Chờ đội xác nhận', 'Awaiting team confirmation'),
    declined: t('Đội từ chối · cần điều lại', 'Declined · reassign'),
    accepted:
      !isApi && remaining === 0
        ? t('Đến điểm tiếp cận · chờ xác nhận', 'At approach · awaiting contact')
        : t('Đội đã nhận lệnh', 'Team accepted'),
    en_route: t('Đang di chuyển tiếp cận', 'En route to target'),
    contact: t('Đã tiếp xúc', 'Contact confirmed'),
    handover: t('Đã bàn giao', 'Handover confirmed'),
    returning: t('Đang quay về điểm tập kết', 'Returning to base'),
    arrived: t('Đã về điểm tập kết · chờ xác nhận sẵn sàng', 'Arrived at base · confirm ready')
  };

  const visible = order && (!resident || order.target.id === 'GPS-AP01');
  const status = !online
    ? t('Chưa kết nối · dữ liệu có thể cũ', 'Disconnected · data may be stale')
    : invalid
      ? t('Tạm dừng · cần kiểm tra tuyến', 'Suspended · recheck route')
      : order?.status === 'suspended'
        ? t('Tạm dừng do thay đổi nguy cơ · chờ điều phối', 'Suspended due to hazard update · awaiting coordinator')
        : visible && phase
          ? order.recalledAt
            ? mission.busy
              ? t('Đã thu hồi · đang về', 'Recalled · returning')
              : t('Đã về điểm tập kết', 'Back at base')
            : labels[phase]
          : t('Đã kết nối', 'Connected');

  const send = async (
    action: DispatchPhaseV2 | DispatchPhase,
    extra?: { readyConfirmed?: boolean; confirmResumed?: boolean }
  ) => {
    const choiceId =
      action === 'accepted'
        ? resolveChoiceOptionId(preview, previewIndex === 0, isApi)
        : isApi
          ? undefined
          : preview?.id;
    setFailed((await mission.respond(action, choiceId, extra)) !== 'saved');
  };

  const badge = isApi ? t('Điều phối trực tuyến', 'Live dispatch') : t('Diễn tập', 'Drill');
  const canMutate = isOrderActionable(order, online);
  const resumeNextPhase: DispatchPhaseV2 | null =
    phase === 'accepted' ? 'en_route' : phase === 'en_route' ? 'contact' : phase === 'contact' ? 'handover' : null;

  return (
    <aside className={team ? 'drill-team' : 'drill-status'} data-connected={online}>
      <strong role="status">
        {badge} · {status}
      </strong>
      {isApi && syncedAt !== null && (
        <p className="drill-synced" role="status">
          {t('Đồng bộ lúc:', 'Synced:')} {new Date(syncedAt).toLocaleTimeString()}
        </p>
      )}
      {isApi && !online && (
        <p role="alert">
          {t(
            'Mất kết nối máy chủ. Mọi thao tác xác nhận nhiệm vụ đều bị khóa để đảm bảo an toàn.',
            'Server disconnected. Mission confirmation actions are blocked until reconnected.'
          )}
        </p>
      )}
      {isApi && conflict && (
        <p role="alert">
          {t('Phát hiện xung đột phiên bản', 'Version conflict detected')}
          {conflict.code ? ` (${conflict.code})` : ''} · {t('đã tải lại lệnh mới nhất.', 'reloaded latest order.')}
        </p>
      )}
      {team && (
        <>
          <h1>{t('Đội cứu hộ 05', 'Rescue team 05')}</h1>
          {order && preview && phase !== 'declined' && (online || isApi) ? (
            <>
              <h2>{order.target.name[lang]}</h2>
              {phase === 'pending' && !order.recalledAt && choices.length > 0 && (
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
                  {needsResumeConfirm && resumeNextPhase && (
                    <button
                      className="button primary"
                      disabled={!canMutate}
                      onClick={() => void send(resumeNextPhase, { confirmResumed: true })}
                    >
                      {t('Xác nhận tuyến đã khôi phục', 'Confirm resumed route')}
                    </button>
                  )}
                  {phase === 'pending' && (
                    <>
                      <button className="button primary" disabled={!canMutate} onClick={() => void send('accepted')}>
                        {t('Nhận lệnh', 'Accept mission')}
                      </button>
                      <button className="button" disabled={!canMutate} onClick={() => void send('declined')}>
                        {t('Từ chối', 'Decline')}
                      </button>
                    </>
                  )}
                  {isApi && phase === 'accepted' && (
                    <button className="button primary" disabled={!canMutate} onClick={() => void send('en_route')}>
                      {t('Xuất phát', 'Depart (en route)')}
                    </button>
                  )}
                  {((!isApi && phase === 'accepted') || (isApi && phase === 'en_route')) && (
                    <button
                      className="button primary"
                      disabled={!canMutate || (!isApi && remaining !== 0)}
                      onClick={() => void send('contact')}
                    >
                      {t('Xác nhận tiếp xúc', 'Confirm contact')}
                    </button>
                  )}
                  {phase === 'contact' && (
                    <button className="button primary" disabled={!canMutate} onClick={() => void send('handover')}>
                      {t('Xác nhận bàn giao', 'Confirm handover')}
                    </button>
                  )}
                  {isApi && phase === 'handover' && (
                    <button className="button primary" disabled={!canMutate} onClick={() => void send('returning')}>
                      {t('Bắt đầu quay về', 'Start return')}
                    </button>
                  )}
                  {isApi && phase === 'returning' && (
                    <button className="button primary" disabled={!canMutate} onClick={() => void send('arrived')}>
                      {t('Đã về điểm tập kết', 'Mark arrived')}
                    </button>
                  )}
                  {isApi && phase === 'arrived' && (
                    <button
                      className="button primary"
                      disabled={!canMutate}
                      onClick={() => void send('arrived', { readyConfirmed: true })}
                    >
                      {t('Xác nhận sẵn sàng', 'Confirm ready')}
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
          {!isApi && <a href="?drill=1">{t('Trở về', 'Return')}</a>}
        </>
      )}
    </aside>
  );
}
