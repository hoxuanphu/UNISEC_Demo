import { localeTag, translator } from '../../shared/i18n/translate';
import { isSelectPickerEvent } from '../../shared/ui/selectKeyboard';
import { useEffect, useState } from 'react';
import { journeyMessages } from './locales';
import type { Locale, Community, ResponseSite, RoadSegment } from '../../types/dear';
import type { GeometryRecord } from '../../geo/vector/types';
import type { RouteTravelMode, useRoadJourney } from './useRoadJourney';
import type { TerrainApproachStatus } from './useHouseholdApproach';
import type { RescueApproachOption } from './rescueApproachRoutes';
import type { RescueApproachStatus } from './useRescueApproaches';
import type { DispatchTarget } from '../tracking/dispatchOrders';
import { savedRouteOf } from './savedRoutes';
import { normalizeTravelMode } from '../../domain/roads/hybridRoutePlan';
import { roadGeographic, roadProjected } from '../../geo/projection';
import type { JourneyPlace } from './journeyPlaces';
import { UiIcon } from '../../shared/ui/UiIcon';
import { roadConditionLabel, roadConditionMessage } from './localRoadLabels';
import { routeCondition } from '../../domain/roads/roadConditions';
import './road-journey.css';

const MAX_STOPS = 10;

export function RoadJourneyPanel({
  locale,
  crs,
  journey,
  communities,
  sites,
  roads,
  places = [],
  savedRoutes = [],
  rescuePlanning,
  onSaveRoute,
  onLoadSavedRoute,
  onToggleSavedRoute,
  onDeleteSavedRoute,
  onProfile
}: {
  locale: Locale;
  crs?: string;
  journey: ReturnType<typeof useRoadJourney> & {
    terrainStatus?: TerrainApproachStatus;
    terrainCoveredStops?: ReadonlySet<number>;
  };
  communities: Community[];
  sites: ResponseSite[];
  roads: RoadSegment[];
  /** Extra endpoints such as imported GIS points and areas. */
  places?: JourneyPlace[];
  savedRoutes?: GeometryRecord[];
  rescuePlanning?: {
    target: DispatchTarget;
    status: RescueApproachStatus;
    options: RescueApproachOption[];
    selectedId: string | null;
    onSelect: (id: string) => void;
    onDispatchOption: (option: RescueApproachOption) => void;
    onDismiss: () => void;
  };
  onSaveRoute?: (name: string) => Promise<boolean>;
  onLoadSavedRoute?: (record: GeometryRecord) => void;
  onToggleSavedRoute?: (id: string, visible: boolean) => void;
  onDeleteSavedRoute?: (id: string) => void;
  onProfile?: () => void;
}): JSX.Element {
  const m = journeyMessages[locale];
  const [collapsed, setCollapsed] = useState(false);
  const [routeName, setRouteName] = useState('');
  const t = translator(locale);
  const number = (value: number, digits = 2) =>
    new Intl.NumberFormat(localeTag(locale), {
      maximumFractionDigits: digits
    }).format(value);
  const length = (metres: number) => (metres < 1000 ? `${Math.round(metres)} m` : `${number(metres / 1000)} km`);
  const { picking } = journey;
  useEffect(() => {
    if (!picking) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isSelectPickerEvent(event)) journey.setPicking(null);
    };
    document.addEventListener('keydown', cancel);
    return () => document.removeEventListener('keydown', cancel);
  }, [picking]);

  const choose = (target: 'start' | 'end' | string, key: string) => {
    if (!key) {
      journey.clear(target);
      return;
    }
    if (key === 'pick') {
      journey.setPicking(target);
      return;
    }
    const [kind, ...rest] = key.split(':'),
      id = rest.join(':');
    if (kind === 'site') {
      const site = sites.find((s) => s.id === id);
      if (site) journey.setPoint(target, site.projected, key, t(...site.name));
    } else if (kind === 'community') {
      const community = communities.find((c) => c.id === id);
      if (community) journey.setPoint(target, community.projected, key, community.name);
    } else {
      const place = places.find((p) => p.key === key);
      if (place)
        journey.setPoint(target, roadProjected(place.latitude, place.longitude, crs), key, place.label, place.roadIds);
    }
  };
  const groups = [...new Set(places.map((p) => p.group))];
  const localGroups = groups.filter((group) =>
    places.some((place) => place.group === group && place.key.startsWith('local:'))
  );
  const placeGroup = (group: string) => (
    <optgroup key={group} label={localGroups.includes(group) ? group : `${m.gisData}: ${group}`}>
      {places
        .filter((place) => place.group === group)
        .map((place) => (
          <option key={place.key} value={place.key}>
            {place.label}
            {place.representative ? ` (${m.representativePoint})` : ''}
          </option>
        ))}
    </optgroup>
  );
  const travelMode: RouteTravelMode = normalizeTravelMode(journey.preference);
  const isFoot = travelMode === 'foot';
  const stopCount = journey.stopIds.length;
  const hybridActive = journey.terrainStatus === 'computing' || journey.terrainStatus === 'ready';
  const terrainCovered = journey.terrainCoveredStops;
  /** Keep picking instructions beside their endpoint; suppress road-only errors when terrain bridging handles them. */
  const meta = (index: number, target: string) => {
    const isStart = index === 0;
    const isEnd = index === stopCount - 1;
    if (picking === target) return isStart ? m.clickMapStart : isEnd ? m.clickMapEnd : m.clickMapStop;
    const endpoint = journey.stops[index];
    if (!endpoint) return '';
    if (!hybridActive && journey.terrainStatus !== 'unavailable' && endpoint.problem)
      return endpoint.problem === 'blocked' ? m.blockedConnection : m.tooFarFromRoads + ' (5 km)';
    return '';
  };
  const route = journey.route;
  const filledStops = journey.stops.filter((stop): stop is NonNullable<typeof stop> => Boolean(stop));
  const access = journey.stops.reduce((sum, endpoint, index) => {
    if (!endpoint || endpoint.source.startsWith('household:') || terrainCovered?.has(index)) return sum;
    return sum + (endpoint.anchor?.distance ?? 0);
  }, 0);
  const terrainPaths = (route?.approaches ?? []).flatMap((item) => (item.path ? [item.path] : []));
  const terrainLengthM = terrainPaths.reduce((sum, path) => sum + path.lengthM, 0);
  const terrainAscentM = terrainPaths.reduce((sum, path) => sum + path.ascentM, 0);
  const terrainDescentM = terrainPaths.reduce((sum, path) => sum + path.descentM, 0);
  const terrainMaxGrade = terrainPaths.length ? Math.max(...terrainPaths.map((path) => path.maxGrade)) : 0;
  const terrainMaxSlopeDeg = terrainPaths.length ? Math.max(...terrainPaths.map((path) => path.maxSlopeDeg ?? 0)) : 0;
  const terrainHazardM = terrainPaths.reduce((sum, path) => sum + (path.hazardLengthM ?? 0), 0);
  const hasRoadSegs = Boolean(route?.segs.length);
  const hasTerrainSegs = terrainPaths.length > 0;
  const roadLengthM = route ? Math.max(0, route.lengthKm * 1000 - terrainLengthM) : 0;
  const status = route?.status ?? 'open';
  const local = filledStops.length > 0 && filledStops.every((point) => point.source.startsWith('local:'));
  const defaultRouteName = isFoot
    ? `${m.defaultTerrainRouteName} ${savedRoutes.length + 1}`
    : `${m.defaultRoadRouteName} ${savedRoutes.length + 1}`;

  return (
    <section
      className="road-journey-panel"
      aria-label={m.journeyBetweenTwoPoints}
      data-collapsed={collapsed || undefined}
    >
      <header>
        <h2>{t('Chỉ đường', 'Directions')}</h2>
        <button
          className="icon-button"
          title={m.fitJourney}
          aria-label={m.fitJourney}
          disabled={!filledStops.length}
          onClick={() => {
            if (matchMedia('(max-width: 760px)').matches) setCollapsed(true);
            journey.fit();
          }}
        >
          <UiIcon name="fit" />
        </button>
        <button
          className="icon-button"
          title={collapsed ? m.expandJourney : m.collapseJourney}
          aria-label={collapsed ? m.expandJourney : m.collapseJourney}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          <UiIcon name={collapsed ? 'expand' : 'collapse'} />
        </button>
        <button className="icon-button" aria-label={m.closeJourney} onClick={journey.close}>
          <UiIcon name="close" />
        </button>
      </header>
      <div className="road-journey-content" hidden={collapsed}>
        {rescuePlanning && (
          <section className="journey-rescue-plan" aria-label={m.rescueAutoTitle}>
            <div className="journey-rescue-head">
              <strong>{m.rescueAutoTitle}</strong>
              <button
                type="button"
                className="icon-button"
                aria-label={m.rescueDismiss}
                title={m.rescueDismiss}
                onClick={rescuePlanning.onDismiss}
              >
                <UiIcon name="close" size={14} />
              </button>
            </div>
            {rescuePlanning.status === 'computing' && (
              <p role="status" className="journey-message is-info">
                {m.rescueAutoFinding.replace('{target}', rescuePlanning.target.name[locale === 'vi' ? 0 : 1])}
              </p>
            )}
            {rescuePlanning.status === 'unavailable' && (
              <p role="status" className="journey-message is-error">
                {m.rescueAutoUnavailable}
              </p>
            )}
            {rescuePlanning.status === 'ready' && rescuePlanning.options.length > 0 && (
              <>
                <p className="journey-note">
                  {m.rescueAutoSubtitle
                    .replace('{target}', rescuePlanning.target.name[locale === 'vi' ? 0 : 1])
                    .replace('{n}', String(rescuePlanning.options.length))}
                </p>
                <div className="journey-rescue-options" role="radiogroup" aria-label={m.rescueAutoTitle}>
                  {rescuePlanning.options.map((option) => {
                    const active = option.id === rescuePlanning.selectedId;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={'journey-rescue-option' + (active ? ' is-selected' : '')}
                        onClick={() => rescuePlanning.onSelect(option.id)}
                      >
                        <div className="journey-rescue-option-top">
                          <span className="journey-rescue-badges">
                            <span className="journey-rescue-badge">
                              {m.rescueOptionLabel.replace('{n}', String(option.rank))}
                            </span>
                            <span className={'journey-rescue-safety ' + (option.safe ? 'is-safe' : 'is-hazard')}>
                              {option.safe
                                ? m.rescueOptionSafe
                                : option.roadRiskM + option.terrainHazardM > 0
                                  ? m.rescueOptionHazard.replace(
                                      '{d}',
                                      length(option.roadRiskM + option.terrainHazardM)
                                    )
                                  : option.excluded
                                    ? t('Chạm vùng tránh', 'Exclusion zone')
                                    : option.roadUncertainM > 0
                                      ? t('Chưa xác minh ', 'Unverified ') + length(option.roadUncertainM)
                                      : t('Chưa xác minh lối xe', 'Vehicle access unverified')}
                            </span>
                          </span>
                          <strong>{length(option.route.lengthKm * 1000)}</strong>
                        </div>
                        <span className="journey-rescue-option-title">{option.title[locale === 'vi' ? 0 : 1]}</span>
                        <small>
                          {option.roadLengthM > 0 && (
                            <>
                              {t('Đường', 'Road')} {length(option.roadLengthM)}
                              {option.terrainLengthM > 0 ? ' + ' : ''}
                            </>
                          )}
                          {option.terrainLengthM > 0 && (
                            <>
                              {t('Địa hình', 'Terrain')} {length(option.terrainLengthM)} · {t('Dốc DEM', 'DEM slope')}{' '}
                              {number(option.maxSlopeDeg, 0)}°
                            </>
                          )}
                        </small>
                      </button>
                    );
                  })}
                </div>
                {(() => {
                  const chosen =
                    rescuePlanning.options.find((item) => item.id === rescuePlanning.selectedId) ??
                    rescuePlanning.options[0];
                  return chosen ? (
                    <>
                      <p role="status" className={'journey-message ' + (chosen.safe ? 'is-info' : 'is-error')}>
                        {chosen.safe
                          ? t(
                              'Chỉ diễn tập. Cần xác minh lối đi và khả năng tiếp cận tại chỗ.',
                              'Simulation only. Verify access in the field.'
                            )
                          : t(
                              'Không được giao tuyến này. Chọn tuyến khác hoặc yêu cầu khảo sát.',
                              'Dispatch blocked. Choose another route or request a survey.'
                            )}
                      </p>
                      <button
                        type="button"
                        disabled={!chosen.safe}
                        className="button primary journey-rescue-dispatch"
                        onClick={() => rescuePlanning.onDispatchOption(chosen)}
                      >
                        <UiIcon name="priority" size={16} />
                        {m.rescueDispatchWithRoute}
                      </button>
                    </>
                  ) : null;
                })()}
              </>
            )}
          </section>
        )}
        {!rescuePlanning && (
          <>
            <label className="journey-purpose">
              <span>{t('Cách đi', 'Travel plan')}</span>
              <select
                aria-label={t('Cách đi', 'Travel plan')}
                value={journey.preference === 'conditions' ? 'conditions' : travelMode}
                onChange={(event) => journey.setPreference(event.target.value as RouteTravelMode | 'conditions')}
              >
                <option value="vehicle">{m.vehicleOption}</option>
                <option value="foot">{m.footOption}</option>
                <option value="conditions">{t('Đối chiếu mạng đường', 'Road network comparison')}</option>
              </select>
            </label>
            <div className="journey-stops">
              {journey.stopIds.map((stopId, index) => {
                const isStart = index === 0;
                const isEnd = index === stopCount - 1;
                const target = isStart ? 'start' : isEnd ? 'end' : stopId;
                const endpoint = journey.stops[index];
                const letter = String.fromCharCode(65 + index);
                const pointLabel = isStart ? m.presetStart : isEnd ? m.presetEnd : `${m.viaStop} ${letter}`;
                const selectId = isStart ? 'journey-start' : isEnd ? 'journey-end' : `journey-${stopId}`;
                const active = picking === target;
                const road = endpoint?.anchor && roads.find((r) => r.id === endpoint.anchor!.roadId);
                const canRemove = stopCount > 2 && !isStart;
                const note = meta(index, target);
                return (
                  <div key={stopId} className="journey-stop" data-active={active || undefined}>
                    <span
                      className={'journey-stop-symbol ' + (isStart ? 'is-start' : isEnd ? 'is-end' : 'is-via')}
                      aria-hidden="true"
                    >
                      {isStart ? (
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                          <circle cx="12" cy="12" r="5" />
                          <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
                        </svg>
                      ) : isEnd ? (
                        <UiIcon name="location" size={22} />
                      ) : (
                        <span className="journey-via-badge">{letter}</span>
                      )}
                    </span>
                    <div className="journey-stop-field">
                      <label htmlFor={selectId}>{pointLabel}</label>
                      <select
                        id={selectId}
                        aria-label={pointLabel}
                        value={endpoint?.source ?? ''}
                        onChange={(event) => choose(target, event.target.value)}
                      >
                        <option value="">{isStart ? m.chooseStart : isEnd ? m.chooseEnd : m.chooseStop}</option>
                        {endpoint?.source.startsWith('dispatch:') && (
                          <option value={endpoint.source}>{endpoint.label}</option>
                        )}
                        {endpoint?.source === 'map' && (
                          <option value="map">
                            {endpoint.label ??
                              (() => {
                                const p = roadGeographic(endpoint.origin, crs);
                                return `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`;
                              })()}
                          </option>
                        )}
                        <option value="pick">{m.chooseOnMapEllipsis}</option>
                        {localGroups.map(placeGroup)}
                        <optgroup label={m.responseSites}>
                          {sites.map((s) => (
                            <option key={s.id} value={'site:' + s.id}>
                              {t(...s.name)}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label={m.areas}>
                          {communities.map((c) => (
                            <option key={c.id} value={'community:' + c.id}>
                              {c.name}
                            </option>
                          ))}
                        </optgroup>
                        {groups.filter((group) => !localGroups.includes(group)).map(placeGroup)}
                      </select>
                      {note && (
                        <small
                          className="journey-stop-meta"
                          role={!hybridActive && endpoint?.problem && !active ? 'alert' : undefined}
                          data-error={(!hybridActive && !!endpoint?.problem && !active) || undefined}
                          title={road ? road.name[locale === 'vi' ? 0 : 1] : undefined}
                          data-far={endpoint?.anchor && endpoint.anchor.distance > 250 ? true : undefined}
                        >
                          {note}
                        </small>
                      )}
                    </div>
                    <div className="journey-stop-actions">
                      <button
                        type="button"
                        className="icon-button journey-pick"
                        aria-pressed={active}
                        aria-label={`${m.chooseOnMap}: ${pointLabel}`}
                        title={`${m.chooseOnMap}: ${pointLabel}`}
                        onClick={() => journey.setPicking(active ? null : target)}
                      >
                        <UiIcon name="location" />
                      </button>
                      {canRemove && (
                        <button
                          type="button"
                          className="icon-button journey-remove-stop"
                          aria-label={`${m.removeStop}: ${pointLabel}`}
                          title={m.removeStop}
                          onClick={() => journey.removeStop(stopId)}
                        >
                          <UiIcon name="close" size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              <button
                type="button"
                className="icon-button journey-swap"
                aria-label={m.swap}
                title={m.swap}
                disabled={!filledStops.length}
                onClick={journey.swap}
              >
                <UiIcon name="swap" size={18} />
              </button>
            </div>

            <button
              type="button"
              className="text-button journey-add-stop"
              disabled={stopCount >= MAX_STOPS}
              onClick={() => journey.addStop()}
            >
              <UiIcon name="plus" size={14} />
              {m.addStop}
            </button>

            <label className="journey-option">
              <input
                type="checkbox"
                checked={journey.avoidBlocked}
                onChange={(event) => journey.setAvoidBlocked(event.target.checked)}
              />
              {m.avoidBlockedSections}
            </label>

            {journey.preference === 'conditions' && (
              <p className="journey-note">
                {t('Chỉ đối chiếu mạng đường. Không dùng để điều đội.', 'Network comparison only. Not for dispatch.')}
              </p>
            )}
          </>
        )}
        {journey.terrainStatus === 'computing' && (
          <p role="status" className="journey-message is-info">
            {m.findingTerrainPath}
          </p>
        )}

        {journey.terrainStatus === 'unavailable' && (
          <p role="status" className="journey-message is-error">
            {m.terrainPathUnavailable}
          </p>
        )}

        {route ? (
          <section className="journey-result" aria-live="polite">
            <div className="journey-result-heading">
              <strong>
                {status === 'blocked'
                  ? t('Tuyến có đoạn bị chặn', 'Route has a blocked section')
                  : !rescuePlanning &&
                      (journey.preference === 'conditions' ||
                        !journey.avoidBlocked ||
                        terrainHazardM > 0 ||
                        routeCondition(route) === 'risk')
                    ? t('Chỉ xem đối chiếu', 'Comparison only')
                    : hasRoadSegs && hasTerrainSegs
                      ? m.hybridRouteTitle
                      : hasTerrainSegs
                        ? m.terrainPathTitle
                        : journey.advised
                          ? isFoot
                            ? t('Phương án đi bộ', 'Walking route')
                            : t('Đường nên đi', 'Suggested route')
                          : t('Đường bạn chọn', 'Your chosen route')}
              </strong>
              <strong className="journey-route-distance">{length(route.lengthKm * 1000)}</strong>
            </div>
            {hasRoadSegs && (
              <p className={`journey-condition is-${status}`}>{roadConditionMessage(route, locale, local)}</p>
            )}
            {hasRoadSegs && hasTerrainSegs && (
              <p className="journey-note">
                {t('Theo đường hiện hữu', 'On intact mapped roads')} · {length(roadLengthM)}
              </p>
            )}
            {hasTerrainSegs && (
              <div className="journey-access journey-foot">
                <strong className="journey-foot-title">
                  {hasRoadSegs ? m.terrainSegmentTitle : m.terrainPathTitle} · {length(terrainLengthM)}
                </strong>
                <p>
                  {t('Lên', 'Up')} {Math.round(terrainAscentM)} m · {t('Xuống', 'Down')} {Math.round(terrainDescentM)} m
                  · {t('Dốc nhất', 'Peak grade')} {number(terrainMaxGrade * 100, 1)}%
                  {terrainMaxSlopeDeg > 0 && (
                    <>
                      {' '}
                      · {t('Dốc sườn DEM', 'DEM slope')} {number(terrainMaxSlopeDeg, 0)}°
                    </>
                  )}
                </p>
                {terrainHazardM > 0 ? (
                  <p className="journey-condition is-uncertain">
                    {t(
                      `Đoạn địa hình đi qua ${length(terrainHazardM)} sườn dốc nguy cơ sạt lở (> 30° DEM). Không dùng để điều đội.`,
                      `Terrain path crosses ${length(terrainHazardM)} of steep DEM landslide-risk slope (> 30°). Do not dispatch.`
                    )}
                  </p>
                ) : (
                  <p className="journey-condition is-uncertain">
                    {journey.avoidBlocked || rescuePlanning
                      ? t(
                          'Lối địa hình chưa được xác minh tại thực địa.',
                          'Terrain access has not been verified in the field.'
                        )
                      : t('Đã tắt tránh chặn. Chỉ xem để đối chiếu.', 'Avoidance off. For comparison only.')}
                  </p>
                )}
                {!isFoot && terrainMaxGrade > 0.18 && (
                  <p className="journey-condition is-blocked">{m.vehicleSteepWarning}</p>
                )}
                <p>{m.terrainPathNote}</p>
              </div>
            )}
            {hasRoadSegs && !hasTerrainSegs && (
              <p className="journey-note">
                {isFoot
                  ? t(
                      'Ưu tiên đường hiện hữu ít nguy cơ, có thể dùng đường mòn. Cần xác nhận lối đi tại chỗ.',
                      'Prioritises lower-risk mapped roads and trails. Confirm access locally.'
                    )
                  : t(
                      'Ưu tiên đường cơ giới hiện hữu chưa bị chặn và điều kiện tốt hơn.',
                      'Prioritises intact vehicle-passable roads with better conditions.'
                    )}
              </p>
            )}
            {access > 1 && (
              <div className="journey-access">
                <p>{t('Đoạn nối nét đứt, chưa xác nhận lối đi:', 'Dotted connections, access not verified:')}</p>
                <dl className="journey-figures">
                  {journey.stops.map((endpoint, index) => {
                    if (!endpoint || endpoint.source.startsWith('household:') || terrainCovered?.has(index))
                      return null;
                    const distance = endpoint.anchor?.distance ?? 0;
                    if (distance <= 1) return null;
                    const label =
                      index === 0
                        ? m.startToRoad
                        : index === stopCount - 1
                          ? m.roadToEnd
                          : `${m.viaStop} ${String.fromCharCode(65 + index)}`;
                    return (
                      <div key={journey.stopIds[index]}>
                        <dt>{label}</dt>
                        <dd>{length(distance)}</dd>
                      </div>
                    );
                  })}
                </dl>
              </div>
            )}
            {!!journey.alternatives.length && (
              <details className="journey-alternatives">
                <summary>{t('Đường khác', 'Other routes')}</summary>
                {journey.alternatives.map((alternative) => (
                  <button
                    type="button"
                    className="journey-alternative"
                    key={alternative.id}
                    onClick={() => {
                      journey.choose(alternative.id);
                      journey.fit();
                    }}
                  >
                    <span>{roadConditionLabel(routeCondition(alternative), locale, local)}</span>
                    <strong>{length(alternative.lengthKm * 1000)}</strong>
                  </button>
                ))}
              </details>
            )}
            {onProfile && (
              <button
                className="button journey-profile"
                onClick={() => {
                  setCollapsed(true);
                  onProfile();
                }}
              >
                <UiIcon name="route" />
                {m.journeyElevationProfile}
              </button>
            )}
            {onSaveRoute &&
              journey.preference !== 'conditions' &&
              journey.avoidBlocked &&
              routeCondition(route) === 'open' &&
              terrainHazardM === 0 &&
              (!rescuePlanning || rescuePlanning.options.some((o) => o.id === rescuePlanning.selectedId && o.safe)) && (
                <form
                  className="journey-save-form"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    const saved = await onSaveRoute(routeName.trim() || defaultRouteName);
                    if (saved) setRouteName('');
                  }}
                >
                  <input
                    type="text"
                    maxLength={160}
                    aria-label={m.routeNameLabel}
                    placeholder={defaultRouteName}
                    value={routeName}
                    onChange={(event) => setRouteName(event.target.value)}
                  />
                  <button type="submit" className="button primary">
                    {m.saveRoute}
                  </button>
                </form>
              )}
          </section>
        ) : (
          journey.kind === 'same-location' && (
            <p role="status" data-reason={journey.kind} className="journey-message is-info">
              {m.samePoint}
            </p>
          )
        )}

        {savedRoutes.length > 0 && (
          <details className="journey-saved-routes">
            <summary>
              {m.savedRoutes} ({savedRoutes.length})
            </summary>
            <ul className="journey-saved-list">
              {savedRoutes.map((record) => {
                const meta = savedRouteOf(record);
                if (!meta) return null;
                return (
                  <li key={record.id} className="journey-saved-item">
                    <button
                      type="button"
                      className="journey-saved-load"
                      onClick={() => onLoadSavedRoute?.(record)}
                      title={record.name}
                    >
                      <strong>{record.name}</strong>
                      <small>
                        {meta.mode === 'foot' ? m.savedRouteModeFoot : m.savedRouteModeVehicle} · {length(meta.lengthM)}{' '}
                        · {m.stopsCount.replace('{n}', String(meta.stops.length))}
                      </small>
                    </button>
                    <div className="journey-saved-actions">
                      {onToggleSavedRoute && (
                        <label className="journey-saved-toggle" title={record.visible ? m.hideOnMap : m.showOnMap}>
                          <input
                            type="checkbox"
                            checked={record.visible}
                            aria-label={record.visible ? m.hideOnMap : m.showOnMap}
                            onChange={(event) => onToggleSavedRoute(record.id, event.target.checked)}
                          />
                        </label>
                      )}
                      {onDeleteSavedRoute && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={m.deleteSavedRoute}
                          title={m.deleteSavedRoute}
                          onClick={() => onDeleteSavedRoute(record.id)}
                        >
                          <UiIcon name="trash" size={15} />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
