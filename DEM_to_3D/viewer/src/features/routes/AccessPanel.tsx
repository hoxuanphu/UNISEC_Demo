import { translator } from '../../shared/i18n/translate';
import type { Hazard, IncidentEvidence, Locale, ScenarioRoute } from '../../types/dear';
import { UiIcon } from '../../shared/ui/UiIcon';
import { StatusText } from '../../shared/ui/StatusText';
import { RouteOption } from './RouteOption';
import { formatRoadLength, roadStatusLabels, roadStatusTone } from './roadStatus';
import { RouteSections } from './RouteSections';
import { routeNextAction, selectAccessRoute } from '../../domain/response/routeReview';
import './access-panel.css';

type Props = {
  originName?: string;
  locale: Locale;
  hazards: Hazard[];
  evidence: IncidentEvidence[];
  candidate: ScenarioRoute | null;
  direct: ScenarioRoute | null;
  selected: 'candidate' | 'direct';
  onSelectRoute: (type: 'candidate' | 'direct') => void;
  sectionId: string | null;
  onSelectSection: (id: string | null) => void;
  hasProfile: boolean;
  onProfile: () => void;
  onEvidence: (id: string) => void;
  onFindings: () => void;
  onExport: () => void;
};

/** Route choice and its ordered sections stay in one review. Details do not replace it. */
export function AccessPanel({
  originName,
  locale,
  hazards,
  evidence,
  candidate,
  direct,
  selected,
  onSelectRoute,
  sectionId,
  onSelectSection,
  hasProfile,
  onProfile,
  onEvidence,
  onFindings,
  onExport
}: Props): JSX.Element {
  const t = translator(locale);
  const active = selectAccessRoute({ candidate, direct }, selected);
  const blocked = active?.status === 'blocked';
  const other = active === direct ? candidate : direct;
  const needsOtherRoute = Boolean(blocked && other && other.status !== 'blocked');
  const action = needsOtherRoute
    ? t('Tuyến bị chặn. Kiểm tra phương án còn lại.', 'Route blocked. Review the alternative.')
    : t(...routeNextAction(active, hazards));
  const firstConstraint =
    active?.segs.find((road) => road.status === 'blocked') ?? active?.segs.find((road) => road.status === 'uncertain');
  const primaryAction = () => {
    if (needsOtherRoute) onSelectRoute(active === direct ? 'candidate' : 'direct');
    else if (firstConstraint) onSelectSection(firstConstraint.id);
    else onFindings();
  };
  return (
    <>
      {active ? (
        <section className="decision-route" aria-label={t('Tuyến đang xem', 'Selected route')}>
          {originName && (
            <p className="route-origin">
              <span>{t('Xuất phát', 'From')}</span>
              <strong>{originName}</strong>
            </p>
          )}
          {candidate && direct && (
            <div className="access-route-choice" aria-labelledby="access-choice-title">
              <h3 id="access-choice-title">{t('Phương án tiếp cận', 'Access options')}</h3>
              <div className="route-options" role="group" aria-label={t('Chọn tuyến tiếp cận', 'Select access route')}>
                <RouteOption
                  route={candidate}
                  selected={active === candidate}
                  locale={locale}
                  onSelect={() => onSelectRoute('candidate')}
                />
                <RouteOption
                  route={direct}
                  selected={active === direct}
                  locale={locale}
                  onSelect={() => onSelectRoute('direct')}
                />
              </div>
            </div>
          )}
          <div className="route-summary">
            {!(candidate && direct) && (
              <div className="access-route-label">
                <span>{t('Tuyến đang chọn', 'Selected route')}</span>
                <StatusText tone={roadStatusTone(active.status)}>{t(...roadStatusLabels[active.status])}</StatusText>
              </div>
            )}
            {!(candidate && direct) && <h2>{t(...active.name)}</h2>}
            <div className={'next-action ' + (blocked ? 'is-blocked' : 'is-uncertain')}>
              <p id="route-next-action" className="assessment-action route-action">
                <UiIcon name={blocked ? 'blocked' : 'uncertain'} size={16} />
                <span>{action}</span>
              </p>
              <button
                className="button primary access-primary"
                aria-describedby="route-next-action"
                onClick={primaryAction}
              >
                {needsOtherRoute
                  ? t('Xem tuyến khác', 'Review other route')
                  : firstConstraint
                    ? t('Xem đoạn cần kiểm tra', 'Inspect road constraint')
                    : t('Xem tình hình', 'View community situation')}
              </button>
            </div>
            {(!(candidate && direct) || active.eta) && (
              <dl className="route-metrics">
                {!(candidate && direct) && (
                  <div>
                    <dt>{t('Chiều dài tuyến', 'Route length')}</dt>
                    <dd>
                      {formatRoadLength(active.lengthKm, locale)} <small>km</small>
                    </dd>
                  </div>
                )}
                {active.eta && (
                  <div className="route-travel-estimate">
                    <dt>{t('Di chuyển nếu thông tuyến', 'Travel if passable')}</dt>
                    <dd>
                      {active.eta.minMinutes}–{active.eta.maxMinutes} <small>{t('phút', 'min')}</small>
                    </dd>
                    <span>{active.eta.mode === 'foot' ? t('Đi bộ', 'On foot') : t('Xe 4x4', '4WD')}</span>
                  </div>
                )}
              </dl>
            )}
          </div>
          <RouteSections
            key={active.id}
            route={active}
            evidence={evidence}
            hazards={hazards}
            locale={locale}
            selectedId={sectionId}
            onSelect={onSelectSection}
            onEvidence={onEvidence}
            onProfile={onProfile}
            hasProfile={hasProfile}
          />
        </section>
      ) : (
        <div className="next-action">
          <p className="assessment-action route-action">{action}</p>
          <button className="button" onClick={onFindings}>
            {t('Xem tình hình', 'View community situation')}
          </button>
        </div>
      )}
      <div className="route-tools access-tools access-secondary-tools">
        {active && !sectionId && (
          <button
            className="button"
            onClick={onProfile}
            disabled={!hasProfile}
            title={
              !hasProfile ? t('Chưa có dữ liệu độ cao cho tuyến này', 'No elevation data for this route') : undefined
            }
          >
            <UiIcon name="profile" size={16} />
            {t('Mặt cắt địa hình', 'Elevation profile')}
          </button>
        )}
        <button className="button decision-save" onClick={onExport}>
          <UiIcon name="download" size={16} />
          {t('Xuất đánh giá', 'Export assessment')}
        </button>
      </div>
    </>
  );
}
