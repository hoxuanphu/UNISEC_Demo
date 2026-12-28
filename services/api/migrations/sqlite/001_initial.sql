-- DEAR Stage 1 SQLite 3.45 schema (mirrors canonical ERD in architecture-blueprint.md §5).
-- Geometry columns store WGS84 (SRID 4326, [lon, lat]) GeoJSON text; spatial tables also store
-- (min_lon, min_lat, max_lon, max_lat) bounding boxes for indexed filtering prior to planar checks
-- in incidents.default_crs.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL
);

-- Identity, authentication, teams & RBAC

CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
    account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'suspended', 'disabled')),
    home_community_id TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE refresh_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_refresh_tokens_user ON refresh_tokens (user_id);

CREATE TABLE incidents (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    title_i18n TEXT NOT NULL,
    data_kind TEXT NOT NULL CHECK (data_kind IN ('synthetic', 'historical', 'operational')),
    default_crs TEXT NOT NULL,
    hazard_revision INTEGER NOT NULL DEFAULT 1 CHECK (hazard_revision >= 1),
    aoi_geojson TEXT NOT NULL,
    safety_policy_json TEXT NOT NULL DEFAULT '{"reportedLandslideBufferM":55,"maxSafeDemSlopeDeg":30,"source":"incident-policy"}',
    triggered_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE incident_invites (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT 'resident' CHECK (role = 'resident'),
    created_by TEXT REFERENCES users (id),
    expires_at TEXT,
    revoked_at TEXT,
    max_uses INTEGER CHECK (max_uses IS NULL OR max_uses >= 1),
    used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    created_at TEXT NOT NULL
);
CREATE INDEX idx_incident_invites_incident ON incident_invites (incident_id);

CREATE TABLE incident_memberships (
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('resident', 'rescue_team', 'coordinator', 'rs_reviewer', 'admin')),
    PRIMARY KEY (incident_id, user_id, role)
);
CREATE INDEX idx_incident_memberships_user ON incident_memberships (user_id);

CREATE TABLE role_permissions (
    role TEXT NOT NULL CHECK (role IN ('resident', 'rescue_team', 'coordinator', 'rs_reviewer', 'admin')),
    permission TEXT NOT NULL,
    PRIMARY KEY (role, permission)
);

CREATE TABLE rescue_teams (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    readiness TEXT NOT NULL
);

CREATE TABLE team_members (
    team_id TEXT NOT NULL REFERENCES rescue_teams (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    PRIMARY KEY (team_id, user_id)
);
CREATE INDEX idx_team_members_user ON team_members (user_id);

-- Incident revisions & geospatial assets

CREATE TABLE incident_revisions (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    version_no INTEGER NOT NULL CHECK (version_no >= 1),
    dataset_version TEXT NOT NULL UNIQUE,
    review_status TEXT NOT NULL CHECK (review_status IN ('draft', 'reviewed', 'published')),
    snapshot_at TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    manifest_object_key TEXT NOT NULL,
    hazard_revision INTEGER NOT NULL CHECK (hazard_revision >= 1),
    published_by TEXT REFERENCES users (id),
    published_at TEXT,
    UNIQUE (incident_id, version_no),
    UNIQUE (id, incident_id)
);

CREATE TABLE eo_assets (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    asset_kind TEXT NOT NULL CHECK (asset_kind IN ('optical', 'sar', 'dem', 'glb', 'grid')),
    sensor TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    gsd_m REAL,
    cloud_pct REAL,
    object_uri TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    -- Maps to ERD footprint (SRID 4326 polygon) in Stage 2 PostGIS.
    geom_geojson TEXT NOT NULL,
    min_lon REAL,
    min_lat REAL,
    max_lon REAL,
    max_lat REAL,
    UNIQUE (id, incident_id)
);
CREATE INDEX idx_eo_assets_incident ON eo_assets (incident_id);
CREATE INDEX idx_eo_assets_bbox ON eo_assets (incident_id, min_lon, min_lat, max_lon, max_lat);

CREATE TABLE revision_assets (
    revision_id TEXT NOT NULL REFERENCES incident_revisions (id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES eo_assets (id),
    content_hash TEXT NOT NULL,
    PRIMARY KEY (revision_id, asset_id)
);

CREATE TABLE revision_networks (
    revision_id TEXT NOT NULL REFERENCES incident_revisions (id) ON DELETE CASCADE,
    network_version TEXT NOT NULL,
    network_object_key TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (revision_id, network_version)
);

-- Baseline geography & hazard assessment

CREATE TABLE communities (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    commune TEXT,
    population INTEGER NOT NULL DEFAULT 0 CHECK (population >= 0),
    households INTEGER NOT NULL DEFAULT 0 CHECK (households >= 0),
    geom_geojson TEXT NOT NULL
);
CREATE INDEX idx_communities_incident ON communities (incident_id);

CREATE TABLE response_sites (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('staging', 'hlz')),
    name_i18n TEXT NOT NULL,
    assessment TEXT NOT NULL CHECK (assessment IN ('candidate', 'assessed', 'unavailable')),
    geom_geojson TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    UNIQUE (id, incident_id)
);
CREATE INDEX idx_response_sites_incident ON response_sites (incident_id);

CREATE TABLE road_segments (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    network_version TEXT NOT NULL,
    code TEXT NOT NULL,
    name_i18n TEXT NOT NULL,
    road_class TEXT NOT NULL CHECK (road_class IN ('primary', 'secondary', 'track')),
    length_m REAL NOT NULL CHECK (length_m >= 0),
    geom_geojson TEXT NOT NULL,
    min_lon REAL,
    min_lat REAL,
    max_lon REAL,
    max_lat REAL,
    UNIQUE (id, incident_id)
);
CREATE INDEX idx_road_segments_incident_net ON road_segments (incident_id, network_version);
CREATE INDEX idx_road_segments_bbox ON road_segments (incident_id, min_lon, min_lat, max_lon, max_lat);

CREATE TABLE road_assessments (
    id TEXT PRIMARY KEY,
    road_id TEXT NOT NULL REFERENCES road_segments (id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES incident_revisions (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('open', 'blocked', 'uncertain')),
    vehicle_passable TEXT NOT NULL CHECK (vehicle_passable IN ('4x4', 'motorbike', 'foot', 'none')),
    source_kind TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    reviewer_id TEXT REFERENCES users (id),
    note TEXT
);
CREATE INDEX idx_road_assessments_road_rev ON road_assessments (road_id, revision_id);

CREATE TABLE landslide_areas (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('potential', 'occurred')),
    part TEXT NOT NULL CHECK (part IN ('source', 'runout', 'deposit', 'undifferentiated')),
    review_status TEXT NOT NULL CHECK (review_status IN ('unreviewed', 'reviewed', 'field-checked')),
    reviewer_id TEXT REFERENCES users (id),
    reviewed_at TEXT,
    -- Maps to ERD text_array sources in Stage 2 PostGIS.
    sources_json TEXT NOT NULL DEFAULT '[]',
    basis TEXT,
    image_reference TEXT,
    geom_geojson TEXT NOT NULL,
    min_lon REAL,
    min_lat REAL,
    max_lon REAL,
    max_lat REAL,
    updated_at TEXT NOT NULL,
    UNIQUE (id, incident_id)
);
CREATE INDEX idx_landslide_areas_incident ON landslide_areas (incident_id);
CREATE INDEX idx_landslide_areas_bbox ON landslide_areas (incident_id, min_lon, min_lat, max_lon, max_lat);

CREATE TABLE landslide_road_links (
    id TEXT PRIMARY KEY,
    landslide_id TEXT NOT NULL REFERENCES landslide_areas (id) ON DELETE CASCADE,
    road_id TEXT NOT NULL REFERENCES road_segments (id) ON DELETE CASCADE,
    network_version TEXT NOT NULL,
    relation TEXT NOT NULL CHECK (relation IN ('threatens', 'affected')),
    from_m REAL NOT NULL CHECK (from_m >= 0),
    to_m REAL NOT NULL CHECK (to_m >= from_m)
);
CREATE INDEX idx_landslide_road_links_landslide ON landslide_road_links (landslide_id);
CREATE INDEX idx_landslide_road_links_road ON landslide_road_links (road_id);

-- Field submissions, reviews & media

CREATE TABLE field_submissions (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users (id),
    device_id TEXT,
    role TEXT NOT NULL CHECK (role IN ('resident', 'coordinator')),
    kind TEXT NOT NULL CHECK (kind IN ('suspected-landslide', 'road-damage', 'water', 'survey', 'help', 'other')),
    location_source TEXT NOT NULL CHECK (location_source IN ('map', 'device', 'photo', 'manual', 'community')),
    accuracy_m REAL,
    observed_at TEXT,
    observed_local_time TEXT,
    submitted_at TEXT NOT NULL,
    note TEXT,
    geom_geojson TEXT NOT NULL,
    min_lon REAL,
    min_lat REAL,
    max_lon REAL,
    max_lat REAL,
    review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'checked', 'needs-info', 'rejected')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    idempotency_key TEXT,
    extra_jsonb TEXT NOT NULL DEFAULT '{}',
    UNIQUE (id, incident_id)
);
CREATE INDEX idx_field_submissions_incident ON field_submissions (incident_id, review_status);
CREATE INDEX idx_field_submissions_bbox ON field_submissions (incident_id, min_lon, min_lat, max_lon, max_lat);
CREATE UNIQUE INDEX uq_field_submissions_idempotency
ON field_submissions (incident_id, author_id, idempotency_key)
WHERE idempotency_key IS NOT NULL;

CREATE TABLE landslide_evidence_links (
    landslide_id TEXT NOT NULL REFERENCES landslide_areas (id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL REFERENCES field_submissions (id) ON DELETE CASCADE,
    PRIMARY KEY (landslide_id, submission_id)
);

CREATE TABLE assessment_evidence (
    assessment_id TEXT NOT NULL REFERENCES road_assessments (id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL REFERENCES field_submissions (id) ON DELETE CASCADE,
    PRIMARY KEY (assessment_id, submission_id)
);

CREATE TABLE submission_reviews (
    id TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL REFERENCES field_submissions (id) ON DELETE CASCADE,
    reviewer_id TEXT NOT NULL REFERENCES users (id),
    from_status TEXT NOT NULL,
    to_status TEXT NOT NULL,
    note TEXT,
    reviewed_at TEXT NOT NULL
);
CREATE INDEX idx_submission_reviews_submission ON submission_reviews (submission_id);

CREATE TABLE media_objects (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users (id),
    media_type TEXT NOT NULL CHECK (media_type IN ('photo', 'voice')),
    object_key TEXT NOT NULL UNIQUE,
    thumb_key TEXT,
    mime TEXT NOT NULL,
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    sha256 TEXT,
    verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'verified', 'rejected', 'preview_only')),
    created_at TEXT NOT NULL,
    UNIQUE (id, incident_id)
);
CREATE INDEX idx_media_objects_incident_owner ON media_objects (incident_id, owner_id);

CREATE TABLE submission_media (
    submission_id TEXT NOT NULL REFERENCES field_submissions (id) ON DELETE CASCADE,
    media_object_id TEXT NOT NULL REFERENCES media_objects (id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users (id),
    exif_jsonb TEXT,
    app_capture_jsonb TEXT,
    duration_s REAL,
    PRIMARY KEY (submission_id, media_object_id)
);

-- User GIS workspace & scenarios

CREATE TABLE user_gis_layers (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users (id),
    layer_kind TEXT NOT NULL CHECK (layer_kind IN ('kml', 'geojson', 'aoi', 'drawing')),
    name TEXT NOT NULL,
    visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
    geom_geojson TEXT NOT NULL,
    min_lon REAL,
    min_lat REAL,
    max_lon REAL,
    max_lat REAL,
    properties_jsonb TEXT NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_user_gis_layers_incident ON user_gis_layers (incident_id);
CREATE INDEX idx_user_gis_layers_bbox ON user_gis_layers (incident_id, min_lon, min_lat, max_lon, max_lat);

CREATE TABLE saved_routes (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users (id),
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    network_version TEXT NOT NULL,
    geom_geojson TEXT NOT NULL,
    route_metadata TEXT NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE INDEX idx_saved_routes_incident ON saved_routes (incident_id);

CREATE TABLE scenario_edits (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES users (id),
    dataset_version TEXT NOT NULL,
    changes TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_scenario_edits_incident ON scenario_edits (incident_id);

-- Presence, response work & safe dispatch

CREATE TABLE presence_clusters (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    name_i18n TEXT NOT NULL,
    households INTEGER NOT NULL DEFAULT 0 CHECK (households >= 0),
    people INTEGER NOT NULL DEFAULT 0 CHECK (people >= 0),
    devices INTEGER NOT NULL DEFAULT 0 CHECK (devices >= 0),
    contact_encrypted TEXT,
    need_i18n TEXT NOT NULL DEFAULT '[]',
    rescued_jsonb TEXT NOT NULL DEFAULT '{}',
    geom_geojson TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_presence_clusters_incident ON presence_clusters (incident_id);

CREATE TABLE response_work_events (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    task_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'in-progress', 'done', 'deferred')),
    note TEXT,
    owner_id TEXT REFERENCES users (id),
    created_at TEXT NOT NULL
);
CREATE INDEX idx_response_work_events_incident ON response_work_events (incident_id, task_key);

CREATE TABLE dispatch_orders (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES rescue_teams (id),
    revision_id TEXT NOT NULL,
    network_version TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    base_id TEXT NOT NULL,
    target_ref TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('foot', 'vehicle')),
    phase TEXT NOT NULL CHECK (phase IN ('pending', 'accepted', 'declined', 'en_route', 'contact', 'handover', 'returning', 'arrived')),
    phase_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'recalling', 'returning', 'completed', 'declined', 'cancelled')),
    hazard_revision INTEGER NOT NULL CHECK (hazard_revision >= 1),
    route_label_i18n TEXT NOT NULL,
    chosen_option_id TEXT,
    gap_m REAL NOT NULL DEFAULT 0 CHECK (gap_m >= 0),
    dispatched_at TEXT NOT NULL,
    recalled_at TEXT,
    UNIQUE (id, incident_id),
    FOREIGN KEY (revision_id, incident_id) REFERENCES incident_revisions (id, incident_id),
    FOREIGN KEY (base_id, incident_id) REFERENCES response_sites (id, incident_id),
    FOREIGN KEY (chosen_option_id, id) REFERENCES dispatch_options (id, order_id)
);
CREATE INDEX idx_dispatch_orders_incident ON dispatch_orders (incident_id, status);
CREATE UNIQUE INDEX uq_team_occupied
ON dispatch_orders (team_id)
WHERE status IN ('active', 'suspended', 'returning', 'recalling');

CREATE TABLE dispatch_options (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES dispatch_orders (id) ON DELETE CASCADE,
    base_id TEXT NOT NULL REFERENCES response_sites (id),
    mode TEXT NOT NULL CHECK (mode IN ('foot', 'vehicle')),
    is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
    direction TEXT NOT NULL CHECK (direction IN ('outbound', 'return')),
    route_geom_geojson TEXT NOT NULL,
    checked_hazard_revision INTEGER NOT NULL CHECK (checked_hazard_revision >= 1),
    UNIQUE (id, order_id)
);
CREATE INDEX idx_dispatch_options_order ON dispatch_options (order_id);

CREATE TABLE dispatch_route_legs (
    option_id TEXT NOT NULL REFERENCES dispatch_options (id) ON DELETE CASCADE,
    sequence_no INTEGER NOT NULL CHECK (sequence_no >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('road', 'terrain')),
    road_id TEXT REFERENCES road_segments (id),
    from_index INTEGER NOT NULL CHECK (from_index >= 0),
    to_index INTEGER NOT NULL CHECK (to_index >= from_index),
    terrain_metrics TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (option_id, sequence_no)
);

CREATE TABLE dispatch_events (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES dispatch_orders (id) ON DELETE CASCADE,
    actor_id TEXT REFERENCES users (id),
    event_type TEXT NOT NULL CHECK (event_type IN ('issued', 'phase_changed', 'suspended', 'recalled', 'resumed', 'released')),
    order_version INTEGER NOT NULL CHECK (order_version >= 1),
    from_phase TEXT,
    to_phase TEXT,
    choice_id TEXT,
    reason TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (order_id, order_version),
    FOREIGN KEY (choice_id, order_id) REFERENCES dispatch_options (id, order_id)
);

CREATE TABLE team_assignments (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES rescue_teams (id),
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    order_id TEXT,
    assigned_at TEXT NOT NULL,
    released_at TEXT,
    FOREIGN KEY (order_id, incident_id) REFERENCES dispatch_orders (id, incident_id)
);
CREATE INDEX idx_team_assignments_team ON team_assignments (team_id, released_at);

CREATE TABLE resident_guidance (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    route_geom_geojson TEXT NOT NULL,
    started_at TEXT,
    paused_at TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_resident_guidance_incident_device ON resident_guidance (incident_id, device_id);

-- Idempotency, outbox, audit & telemetry

CREATE TABLE idempotency_records (
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES users (id),
    operation TEXT NOT NULL,
    request_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    response TEXT NOT NULL,
    PRIMARY KEY (incident_id, actor_id, operation, request_key)
);

CREATE TABLE outbox_events (
    event_id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    cursor INTEGER NOT NULL CHECK (cursor >= 1),
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    published_at TEXT NOT NULL,
    UNIQUE (incident_id, cursor)
);
CREATE INDEX idx_outbox_events_incident_cursor ON outbox_events (incident_id, cursor);

CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    actor_id TEXT REFERENCES users (id),
    action TEXT NOT NULL,
    resource_ref TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_logs_incident_created ON audit_logs (incident_id, created_at);

CREATE TABLE device_positions (
    device_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    incident_id TEXT NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('rescue', 'resident')),
    mission_id TEXT,
    accuracy_m REAL,
    state TEXT,
    geom_geojson TEXT NOT NULL,
    PRIMARY KEY (device_id, recorded_at, incident_id),
    FOREIGN KEY (mission_id, incident_id) REFERENCES dispatch_orders (id, incident_id)
);
CREATE INDEX idx_device_positions_incident_time ON device_positions (incident_id, recorded_at);

-- Default RBAC matrix

INSERT OR IGNORE INTO role_permissions (role, permission) VALUES
    ('resident', 'incident:read'),
    ('resident', 'public_summary:read'),
    ('resident', 'submission:create'),
    ('resident', 'submission:read_own'),
    ('resident', 'media:upload'),
    ('resident', 'media:read_own'),
    ('resident', 'guidance:read_own'),
    ('resident', 'telemetry:send_own'),

    ('rescue_team', 'incident:read'),
    ('rescue_team', 'public_summary:read'),
    ('rescue_team', 'submission:read'),
    ('rescue_team', 'submission:create'),
    ('rescue_team', 'submission:read_own'),
    ('rescue_team', 'media:upload'),
    ('rescue_team', 'media:read'),
    ('rescue_team', 'dispatch:read_assigned'),
    ('rescue_team', 'dispatch:update_assigned'),
    ('rescue_team', 'guidance:read'),
    ('rescue_team', 'telemetry:send_own'),
    ('rescue_team', 'eo:read'),

    ('coordinator', 'incident:read'),
    ('coordinator', 'incident:manage'),
    ('coordinator', 'invite:manage'),
    ('coordinator', 'revision:publish'),
    ('coordinator', 'public_summary:read'),
    ('coordinator', 'submission:read'),
    ('coordinator', 'submission:create'),
    ('coordinator', 'submission:review'),
    ('coordinator', 'media:upload'),
    ('coordinator', 'media:read'),
    ('coordinator', 'landslide:read'),
    ('coordinator', 'landslide:write'),
    ('coordinator', 'road:assess'),
    ('coordinator', 'gis:read'),
    ('coordinator', 'gis:write'),
    ('coordinator', 'gis:publish'),
    ('coordinator', 'dispatch:read'),
    ('coordinator', 'dispatch:issue'),
    ('coordinator', 'dispatch:update'),
    ('coordinator', 'dispatch:recall'),
    ('coordinator', 'work_event:write'),
    ('coordinator', 'guidance:manage'),
    ('coordinator', 'presence:read'),
    ('coordinator', 'eo:read'),
    ('coordinator', 'telemetry:read'),
    ('coordinator', 'audit:read'),

    ('rs_reviewer', 'incident:read'),
    ('rs_reviewer', 'public_summary:read'),
    ('rs_reviewer', 'submission:read'),
    ('rs_reviewer', 'submission:review'),
    ('rs_reviewer', 'media:read'),
    ('rs_reviewer', 'landslide:read'),
    ('rs_reviewer', 'landslide:write'),
    ('rs_reviewer', 'road:assess'),
    ('rs_reviewer', 'gis:read'),
    ('rs_reviewer', 'gis:write'),
    ('rs_reviewer', 'eo:read'),
    ('rs_reviewer', 'eo:write'),

    ('admin', 'incident:read'),
    ('admin', 'incident:manage'),
    ('admin', 'invite:manage'),
    ('admin', 'revision:publish'),
    ('admin', 'public_summary:read'),
    ('admin', 'submission:read'),
    ('admin', 'submission:create'),
    ('admin', 'submission:review'),
    ('admin', 'media:upload'),
    ('admin', 'media:read'),
    ('admin', 'landslide:read'),
    ('admin', 'landslide:write'),
    ('admin', 'road:assess'),
    ('admin', 'gis:read'),
    ('admin', 'gis:write'),
    ('admin', 'gis:publish'),
    ('admin', 'dispatch:read'),
    ('admin', 'dispatch:issue'),
    ('admin', 'dispatch:update'),
    ('admin', 'dispatch:recall'),
    ('admin', 'work_event:write'),
    ('admin', 'guidance:manage'),
    ('admin', 'presence:read'),
    ('admin', 'eo:read'),
    ('admin', 'eo:write'),
    ('admin', 'telemetry:read'),
    ('admin', 'audit:read'),
    ('admin', 'admin:users'),
    ('admin', 'admin:memberships'),
    ('admin', 'admin:teams'),
    ('admin', 'export:create');
