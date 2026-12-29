# DEAR — Kế hoạch refactor theo ba phân hệ

Cập nhật ngày 27/12/2026 · [Frontend](#frontend) · [Backend](#backend) · [Database](#database) · [Hợp đồng tích hợp](#hop-dong) · [Lộ trình T01–T16](#lo-trinh) · [Kiểm chứng](#kiem-chung)

**Mục tiêu** — Tách lõi GIS và cứu hộ, thay kho dữ liệu theo từng bước và vận hành đầy đủ từ demo tĩnh, diễn tập nhiều phiên, gói offline đến hệ thống nhiều người dùng tự chủ ngay trong cùng repo.

| Phân hệ | Trách nhiệm | Đầu ra bàn giao |
|---|---|---|
| [Frontend](#frontend) | Giao diện, bản đồ, tính toán trên thiết bị, cache và hàng đợi offline | [Công việc Frontend](#viec-fe) gồm T02–T12, ổn định FE-F01–FE-F07 và phần client T13–T16 tại `DEM_to_3D/viewer/src/repositories/api/` |
| [Backend](#backend) | Xác thực, phân quyền, kiểm tra nghiệp vụ, API, realtime, xử lý GIS/EO và xuất dữ liệu | [Công việc Backend](#viec-be) gồm API, sự kiện và dịch vụ T13–T16 tại `services/api/` và `pipelines/` |
| [Database (DB)](#database) | Lưu trữ 2 chặng (Chặng 1: SQLite 3.45 WAL + ổ đĩa cục bộ; Chặng 2: PostgreSQL/PostGIS + S3/MinIO), ràng buộc toàn vẹn, RLS, lưu tệp và phục hồi | [Công việc DB](#viec-db) gồm migration, kiểm thử giao dịch và lưu trữ T13–T16 |

**Ranh giới dữ liệu.** IndexedDB trên web và SQLite trên thiết bị di động thuộc Frontend. Backend kiểm quyền và quyết định có chấp nhận thao tác hay không. DB lưu dữ liệu dùng chung và thực thi ràng buộc ngay cả khi nhiều phiên ghi đồng thời. Frontend chỉ truy cập kho tệp qua URL có thời hạn do Backend cấp (URL ký HMAC ở Chặng 1 hoặc Presigned URL S3/MinIO ở Chặng 2) và không kết nối trực tiếp với DB.

**Kiến trúc** — Toàn bộ hệ thống vận hành theo mô hình **monorepo tự chủ trong cùng repo này** (chi tiết tại [thiết kế nền tảng tự chủ](../superpowers/specs/2026-12-27-self-contained-platform-design.md)). Giữ nguyên web tại `DEM_to_3D/viewer/` để bảo toàn CI, deploy tĩnh Vercel, gói offline và diễn tập `--drill`; bổ sung Backend tại `services/api/` và worker tại `pipelines/` (tái sử dụng `DEM_to_3D/tools/`). Dữ liệu runtime cục bộ lưu tại `data/` (được `.gitignore`). Không phụ thuộc repo ngoài.

**Công nghệ** — Giữ React, TypeScript, Vite, Leaflet và Three.js. IndexedDB cho lưu trữ cục bộ trình duyệt; FastAPI + Uvicorn cho `services/api/`. Lớp lưu trữ dùng adapter 2 chặng tại `services/api/storage/`: **Chặng 1 (đa người dùng ngay trên máy, không cần Docker)** dùng SQLite 3.45 (WAL + `BEGIN IMMEDIATE` + partial unique index `uq_team_occupied`) và ổ đĩa cục bộ `data/media/` kèm URL ký HMAC; **Chặng 2 (vận hành thực tế nhiều máy)** chuyển qua cấu hình sang PostgreSQL/PostGIS và kho tương thích S3 (MinIO/R2/AWS S3) mà không đổi REST API hay Frontend. Chỉ bổ sung Redis hoặc TimescaleDB khi có số liệu tải.

**Căn cứ** — [Thiết kế nền tảng tự chủ](../superpowers/specs/2026-12-27-self-contained-platform-design.md), [cấu trúc mã](source-structure.md), [hợp đồng dữ liệu](data-contract.md), [nghiệp vụ hành trình](../product/road-journey.md), [kế hoạch an toàn cứu hộ](../superpowers/plans/2026-12-26-rescue-safety.md) và [kiểm tra workspace](../quality/workspace-review.md).

> Khi triển khai bằng Superpowers, dùng `superpowers:writing-plans` và `superpowers:executing-plans` cho từng công việc. T01 là tài liệu chung. T02–T12 và giai đoạn ổn định FE-F01–FE-F07 được theo dõi tại Frontend trên `DEM_to_3D/viewer/`. T13–T16 triển khai trực tiếp tại `services/api/`, `DEM_to_3D/viewer/src/repositories/api/` và `pipelines/` của repo này và chỉ bắt đầu sau khi nghiệm thu toàn bộ Frontend (FE-F07).

## Ràng buộc chung

- Dùng Node 22 theo `.nvmrc`. Giữ CI, Vercel, cấu hình prepared/API, giao diện Việt/Anh, chế độ 2D khi thiếu WebGL và bộ đóng gói offline.
- Giữ `scripts/serve_workspace.py` cho snapshot, đóng gói và diễn tập localhost. Tách xác thực sản phẩm khỏi bộ chọn vai trò demo.
- Giữ dữ liệu v1, ID, nguồn và phiên bản. Nguồn dữ liệu lỗi phải báo lỗi. Dữ liệu mô phỏng luôn có nhãn mô phỏng.
- Không dùng mesh LOD thay lưới DEM gốc cho phân tích. Giữ hình học gốc và BVH cho phép chọn trên địa hình.

## Trọng tâm kiểm tra

| Rủi ro | Kết quả bắt buộc | Công việc |
|---|---|---|
| Chặng DEM xen kẽ, đầu mút trong vùng cấm hoặc gặp NoData | Giữ thứ tự hai chiều, từ chối tuyến không đủ căn cứ | T03–T04 |
| Manifest, mạng đường, DEM và ảnh khác CRS | Chuyển đổi có kiểm tra hoặc từ chối gói không tương thích | T05 |
| Hai tab ghi hoặc migration bị ngắt | Khôi phục được, không mất liên kết hay nhân đôi dữ liệu | T08–T09 |
| Mất mạng, đổi người dùng hoặc phiên cũ còn SOS | Cô lập hàng đợi, không tự gửi sai chủ hoặc tự ghi lệnh | T07–T09 |
| Hai nơi giao cùng đội, nguy cơ đổi hoặc mất GPS chiều về | Tối đa một lệnh chiếm đội, giữ đội bận đến khi đủ căn cứ | T04, T14 |

---

## 1. Kiến trúc tổng thể và luồng dữ liệu

Sơ đồ dưới đây thể hiện ranh giới giữa lớp Client (Web 5 vai trò/bề mặt, Mobile tương lai, Trạm dã chiến offline), lớp Backend (API, Realtime, EO Workers, Tile Servers) và lớp Lưu trữ dữ liệu.

```mermaid
flowchart TB
    subgraph CLIENT["FRONTEND · Web, mobile và thiết bị offline"]
        direction LR
        subgraph WEB["DEM_to_3D/viewer (React 18 + Vite + Leaflet + Three.js)"]
            SHELLS["5 Role Shells\nCoordinator | Citizen | RescueTeam\nPublicAlerts (ẩn PII) | GIS"]
            FEATS["Bounded Features\n+ Map Engine (Leaflet / Three)"]
            CORE_W["Lõi thuần TS (tsconfig.core.json)\ndomain/ (roads, exclusions, rescue, response, landslides)\ngeo/ (đa CRS, vector, DEM + pathfinding A*)\ncontracts/"]
            DI["RepositoryProvider (DI ở app/)\nChọn adapter tại bootstrap, không rẽ nhánh bằng Regex"]
            LOCAL_ADAPTER["local/ Adapter\nDemo Vercel & Offline Mode"]
            DRILL_ADAPTER["drill/ Adapter · diễn tập localhost"]
            API_ADAPTER["api/ Adapter\nREST + SSE/WS + Outbox / Fail-Closed"]
            IDB["IndexedDB\nOffline Cache, Multi-Report Outbox, Blob Media"]
            LS["localStorage\nChỉ giữ UI Preferences (storageKeys.ts)"]
        end

        subgraph MOBILE["apps/mobile (T16 · Android, tùy chọn)"]
            RN["React Native + MapLibre Native\nDùng lại lõi pure TS"]
            MSQLITE["SQLite + MapLibre Offline Packs\nFile ảnh cục bộ"]
        end

        subgraph EDGE["Trạm chỉ huy dã chiến Offline"]
            GPKG["SQLite + SpatiaLite / GeoPackage (.gpkg)\nMở được trực tiếp trên QGIS"]
        end
    end

    subgraph BACKEND["BACKEND · services/api và pipelines (trong cùng repo)"]
        direction TB
        AUTH["Auth & RBAC Gateway\nJWT + Role: resident | rescue_team | coordinator | rs_reviewer | admin\n(+ Endpoint công khai chỉ đọc ẩn PII)"]
        subgraph API["REST API Service (FastAPI + Uvicorn)"]
            SVC_INC["Incident & Revision Service\nSnapshot bất biến, Manifest SHA-256, hazard_revision"]
            SVC_PUB["Public Summary Service (Ẩn PII)\nĐếm SOS + tọa độ cảnh báo làm tròn (thay /api/drill/public)"]
            SVC_REP["Field Report & Review Service\nTiếp nhận, Presign Upload, Hàng đợi duyệt"]
            SVC_GIS["GIS & Landslide Service\nĐa giác sạt lở + Road Links + Saved Routes"]
            SVC_OPS["Rescue Ops & Safety Service\nDispatch Lifecycle (phase/alternatives/terrainLegs)\nKiểm expected_hazard_revision (409), Work, Guidance, Presence"]
            SVC_EXP["Export Service\nGeoJSON, GeoPackage (.gpkg), Briefing"]
        end
        WS_GW["Realtime Gateway (SSE / WebSocket)\nĐẩy báo cáo mới, trạng thái duyệt, lệnh cứu hộ, vị trí GPS"]
        subgraph WORKERS["Async EO & GIS Workers (Python - pipelines/)"]
            W_DEM["DEM & 3D Worker\ndem_to_3d_v2.py, split_dem, grid.bin, GLB"]
            W_EO["EO Imagery Worker\nPlanet, Sentinel-1, StriX SAR -> COG"]
            W_MEDIA["Media Verify Worker\nVerify SHA-256, tách EXIF/Azimuth, WebP Thumb"]
        end
        subgraph TILES["Tile Services (Chặng 2 · khi mở rộng đa tỉnh)"]
            MARTIN["Martin / pg_tileserv\nVector Tiles (MVT) từ PostGIS"]
            TITILER["TiTiler\nDynamic Raster Tiles từ COG"]
        end
    end

    subgraph DATA["DATABASE · Lớp lưu trữ 2 chặng (services/api/storage/)"]
        direction TB
        STORAGE_IF["Storage & Media Adapter Interface\nChuyển Chặng 1 -> Chặng 2 qua biến môi trường (0 sửa API/Frontend)"]
        subgraph STAGE1["Chặng 1 · Đa người dùng cục bộ (Zero-Docker)"]
            SQLITE_DB["SQLite 3.45 (data/dear.sqlite)\nWAL · BEGIN IMMEDIATE · uq_team_occupied · outbox_events"]
            DISK_MEDIA["Ổ đĩa cục bộ (data/media/)\nURL ký HMAC có hạn · private-media & geo"]
        end
        subgraph STAGE2["Chặng 2 · Vận hành thực tế nhiều máy"]
            PG_GIS["PostgreSQL 16/17 + PostGIS\nRLS · GiST · hazard_revision · outbox_events · device_positions"]
            S3["S3-Compatible Object Storage (MinIO / R2 / AWS S3)\nBucket: private-media & geospatial-assets"]
            REDIS["Redis (Tùy chọn khi scale realtime)\nHot Device Cache + Pub/Sub"]
        end
    end

    SHELLS --> FEATS
    FEATS --> CORE_W
    FEATS --> DI
    DI --> LOCAL_ADAPTER
    DI --> DRILL_ADAPTER
    DI --> API_ADAPTER
    LOCAL_ADAPTER --> IDB
    API_ADAPTER --> IDB
    SHELLS --> LS

    API_ADAPTER -->|"HTTPS/HTTP REST + JWT"| AUTH
    API_ADAPTER <-->|"SSE / WSS Realtime"| WS_GW
    API_ADAPTER -->|"Signed / Presigned PUT-GET"| STORAGE_IF
    RN --> MSQLITE
    RN -->|"HTTPS Sync"| AUTH
    SVC_EXP -->|"Export .gpkg"| EDGE

    AUTH --> API
    SVC_INC --> STORAGE_IF
    SVC_PUB --> STORAGE_IF
    SVC_REP --> STORAGE_IF
    SVC_GIS --> STORAGE_IF
    SVC_OPS --> STORAGE_IF
    SVC_EXP --> STORAGE_IF

    STORAGE_IF --> SQLITE_DB
    STORAGE_IF --> DISK_MEDIA
    STORAGE_IF -.->|"Chặng 2 (env switch)"| PG_GIS
    STORAGE_IF -.->|"Chặng 2 (env switch)"| S3
    STORAGE_IF -->|"Đọc outbox sau commit"| WS_GW
    PG_GIS -.-> REDIS
    REDIS -.-> WS_GW

    SVC_REP -.->|"Enqueue Job"| W_MEDIA
    SVC_INC -.->|"Enqueue Job"| W_DEM
    SVC_INC -.->|"Enqueue Job"| W_EO
    W_MEDIA --> STORAGE_IF
    W_DEM --> STORAGE_IF
    W_EO --> STORAGE_IF

    MARTIN -.-> PG_GIS
    TITILER -.-> S3
    FEATS -.->|"MVT / COG Tiles"| TILES
```

> [!IMPORTANT]
> **Ba ranh giới bất biến để không bị trộn tầng hay mất an toàn cứu hộ:**
> 1. **Tệp nhị phân** đi qua URL có thời hạn do Backend cấp (URL ký HMAC cục bộ ở Chặng 1 hoặc Presigned URL S3/MinIO ở Chặng 2). DB giữ khóa, checksum, kích thước và metadata — không lưu Base64 trong dòng DB. Ảnh gốc, thumbnail và voice đều riêng tư. Kiểm quyền cho cả thao tác cấp URL và liên kết tệp với báo cáo.
> 2. **Tách rõ 2 chính sách ghi khi mất mạng (*Rescue Safety*)**:
>    - **Offline-Queueable (`QueuedMutation` qua IndexedDB Outbox)**: Báo cáo hiện trường, SOS, ảnh/ghi âm của người dân — được lưu cục bộ đa bản ghi (thay giới hạn 1 SOS ở `pendingSOS`), tự thử lại khi có sóng và cảnh báo nếu `session`/`incident` đã cũ.
>    - **Online-Required / Fail-Closed (`StrictServerMutation`)**: Phát lệnh điều phối, đội cứu hộ xác nhận `accepted/declined/contact/handover`, công bố revision — **tuyệt đối không fallback ghi cục bộ** khi mất mạng hay gặp `409 Conflict`, tránh di chuyển theo tuyến cũ đã bị đóng.
> 3. **Tách diễn tập và vận hành.** `--drill` lưu RAM, polling 1 giây, tối đa 16 key và chỉ dùng tại localhost với dữ liệu giả lập. Adapter sản phẩm gọi API có xác thực. Lỗi kết nối không thay đổi adapter.

---

<a id="frontend"></a>

## Phân hệ Frontend

**Phạm vi** — Web ứng phó tại `DEM_to_3D/viewer/` (đang hoàn tất ổn định FE-F01–FE-F07 trước khi bổ sung adapter `src/repositories/api/` từ T13, giữ nguyên demo tĩnh Vercel/offline/drill) cùng client di động dự kiến tại `apps/mobile/` (T16). Frontend có thể tính và hiển thị phương án, nhưng chỉ cập nhật trạng thái lệnh vận hành khi nhận xác nhận của Backend. Giao diện phải phân biệt bản nháp, chờ gửi, đã lưu trên server và xung đột.

### 2. Kiến trúc frontend và thứ tự tách phụ thuộc

Các đường dẫn sau tính từ `DEM_to_3D/viewer/src/`. `app/` chọn adapter và ghép màn hình. Repository sở hữu dữ liệu, domain tính kết quả, UI giữ lựa chọn và công cụ, renderer quản lý camera và tài nguyên. Form giữ bản nháp riêng.

1. **Tách dữ liệu trước thuật toán.** Đưa metadata, tile và kiểu hình học vào `contracts/`. Giữ `File`, `LoadedModel`, GLTF và scene trong adapter. Đưa phép tính tiếp xúc đường–polygon dùng chung xuống `geo/geometry/areaContact.ts`.
2. **Tách toán học trước quy tắc.** Đưa đổi pixel, đọc grid, nội suy, lấy mẫu nhiều tile và A* vào `geo/terrain/`. Giữ tiêu chí cấm tuyến, chọn phương án và xác thực lệnh tại `domain/rescue/`. `geo` không import `domain`.
3. **Tiêm kho dữ liệu trước khi đổi nơi lưu.** Giữ hành vi Local và Drill qua cùng interface, sau đó [chuyển dữ liệu cục bộ](#kho-cuc-bo). `features` dùng hợp đồng qua provider, không chọn adapter bằng URL.
4. **Tách shell theo trách nhiệm.** Dùng chung dữ liệu và sự kiện bản đồ. Mỗi adapter giữ công cụ riêng. Theo dõi phụ thuộc bằng test thay vì giới hạn số dòng.

```mermaid
flowchart TD
    subgraph APP["app/ (5 Composition Shells mỏng + DI + UI Store)"]
        SHELLS_5["CoordinatorShell | CitizenShell | RescueTeamShell | PublicAlertsShell | GisShell"]
        CTRL_HOOKS["5 Controller Hooks\nuseCommuneResponse | useWorkspaceLayers\nuseWorkspaceSelection | useWorkspaceTools | useWorkspaceActions"]
        REPO_DI["RepositoryProvider (DI)\nTiêm LocalIDB | LocalDrill | HttpApi"]
        UI_STORE["Workspace UI Store (Zustand / Slices)\nselection | interactionMode FSM | layerVisibility"]
    end

    subgraph FEATURES["features/ (9 Bounded Contexts - chỉ giao tiếp qua index.ts)"]
        direction LR
        F_SES["session/\nAuth/RBAC & Preferences"]
        F_INC["incident/\nTổng quan, Ưu tiên, Công việc\nPublicAlerts View (gom components/dear/*)"]
        F_REP["field-reports/\nGộp observations + fieldPhotos + submissions\n+ Review Inbox + useDrillSignals (chuyển từ tracking/)"]
        F_CIT["citizen/ · MapView, ReportFlow, MyReports"]
        F_OPS["rescue-ops/\nGộp tracking + presence + dispatch\n+ RescueTeam Mission View + guidance"]
        F_GIS["gis-workspace/\nGộp geodata + landslides\n+ drawing + measurement"]
        F_RTE["routing/\nGộp routes + rescueApproachRoutes\n+ route-film + flyover UI"]
        F_IMG["imagery/\nGộp imagery + catalog\n+ comparison"]
        F_BRF["briefing/\nExport PNG/PDF/JSON/GeoJSON/GPKG"]
    end

    subgraph REPOS["repositories/ (Thay publishedGis.ts, drillStore regex & fetch trực tiếp)"]
        direction LR
        R_INC["IncidentRepo (Strict)\nSnapshot + Revisions + hazard_revision"]
        R_PUB["PublicAlertsRepo (Read-Only)\nThay fetch('/api/drill/public')"]
        R_REP["FieldReportRepo · gửi qua outbox, duyệt trực tuyến"]
        R_MED["MediaRepo (Queued Outbox)\nBlob IDB / S3 Presign (0 Base64)"]
        R_LSL["LandslideRepo (Strict)\nPolygons + RoadLinks"]
        R_GIS["GisLayerRepo\nKML/GeoJSON/AOI/SavedRoutes"]
        R_OPS["OpsRepo · DispatchRepository, Work, Guidance"]
        R_TEL["TelemetryRepo · vị trí và thời gian quan sát"]
        R_EO["EoCatalogRepo · metadata ảnh"]
    end

    subgraph MAP["map-engine/ (Không import features/*)"]
        direction LR
        M_CORE["core/\nMapSceneModel, LayerOrder,\nSymbolDeclutter, ImagerySource"]
        M_2D["leaflet/ · workspace, GIS, mission, public, overview và hai bản đồ so sánh"]
        M_3D["three/\nTerrainEngine thuần TS tách từ TerrainViewer.tsx"]
    end

    subgraph CORE["@dear/core (Compile độc lập bằng tsconfig.core.json - 0 DOM/React)"]
        direction LR
        DOMAIN["domain/ · roads, rescue, response, landslides, reports"]
        GEO["geo/ · projection, geometry, vector, terrain, A*"]
        CONTRACTS["contracts/\nTách từ types/dear.ts\nSchema v1/v2 + Ajv/Zod Validators"]
    end

    SHARED["shared/\nUI primitives thuần | hooks | i18n\nstorageKeys.ts (Preferences) | SVG Tree-shaken Icons"]

    APP --> FEATURES
    APP --> UI_STORE
    APP --> REPO_DI
    SHELLS_5 --> CTRL_HOOKS
    CTRL_HOOKS --> REPOS
    CTRL_HOOKS --> DOMAIN

    FEATURES --> REPOS
    FEATURES --> MAP
    FEATURES --> DOMAIN
    FEATURES --> SHARED

    REPO_DI --> REPOS
    REPOS --> CONTRACTS
    REPOS --> GEO

    MAP --> M_CORE
    M_2D --> M_CORE
    M_3D --> M_CORE
    MAP --> GEO
    MAP --> CONTRACTS

    DOMAIN --> GEO
    DOMAIN --> CONTRACTS
    GEO --> CONTRACTS
```

### Quy tắc phụ thuộc trong `architecture.test.ts`

| Thành phần cũ đang có vấn đề | Đích chuyển đổi sau Refactor | Luật khóa mới trong `architecture.test.ts` |
|---|---|---|
| Báo cáo nằm ở ba kho, tuyến lưu trong `GeometryRecord.properties` | Chuyển `useDrillSignals` về `features/field-reports/` và tách báo cáo, media, tuyến theo mục 6 | Cấm `features/*` gọi trực tiếp `localStorage`, `sessionStorage` hoặc `fetch` sau khi chuyển đủ adapter |
| `recordStore.ts` chọn Drill qua regex và URL | `RepositoryProvider` ở `app/` chọn `LocalIDB`, `LocalDrill` hoặc `HttpApi` | Cấm `shared/storage` phụ thuộc URL query hoặc endpoint API cụ thể |
| `householdPath` phụ thuộc `domain/roads`, `analysisTerrain` phụ thuộc kiểu GLTF | Tách theo T03–T04 rồi đổi import, giữ module tương thích trong khi chuyển | `tsconfig.core.json` gồm contracts, geo và domain. Cấm phụ thuộc DOM, React, Three.js và Leaflet kể cả qua kiểu |
| Bảy nơi gọi `L.map` và các lớp vẽ trực tiếp | T11 tách vòng đời chung và adapter theo mục đích | Cấm import Leaflet trực tiếp bên ngoài `map-engine/leaflet/` sau khi chuyển đủ các lớp và công cụ |
| `components/dear/` và các feature import chéo | Chuyển từng panel về nơi sở hữu, chỉ xuất API công khai qua `index.ts` | Cấm import sâu giữa các feature, import vòng và phụ thuộc từ map engine về app, repository hoặc feature |
| CRS cố định và biên xã trong `residentPresence.ts` | `createProjector(manifest.crs)` theo workspace, dùng `packet.aoi` kiểm biên | Kiểm thử v1, v2, EPSG:32648, EPSG:32649 và từ chối CRS không hỗ trợ |

**Quy ước tọa độ.** API, GPS, GeoJSON và PostGIS dùng WGS84 theo thứ tự longitude, latitude. Adapter Leaflet đổi sang latitude, longitude. Mạng đường và phép đo dùng tọa độ phẳng theo mét của sự kiện. DEM giữ CRS gốc, đổi tọa độ trước khi lấy mẫu. Three.js dùng gốc scene cục bộ. Điểm qua ranh giới hai CRS phải có phép biến đổi đã kiểm tra.

**Tương thích.** Giữ schema v1 với EPSG:32648. Adapter v2 đọc CRS từ manifest và đối chiếu packet, mạng đường, metadata DEM và ảnh. Không đổi nhãn CRS để hợp thức hóa tọa độ. Tách test chiều phụ thuộc theo từng bước, kiểm cả import kiểu, re-export và import động.

<a id="kho-cuc-bo"></a>

### Chuyển kho dữ liệu mà vẫn khôi phục được

| Nguồn hiện có | Đích IndexedDB | Điều cần bảo toàn |
|---|---|---|
| `dear.gis.v2` và dữ liệu cũ đọc qua `readPublishedGis` | `gisLayers`, `landslides`, `savedRoutes`, `scenarioEdits`, `fieldReports` | ID, liên kết điểm–vùng, nguồn đã cài, lớp ẩn, lịch sử theo datasetVersion và metadata tuyến |
| `dear.signals.v1:*` | Bản đọc theo phiên Drill | Giữ ranh giới RAM. Gộp theo ID trong view, ưu tiên bản đầy đủ, không nhập bản rút gọn thành báo cáo mới |
| `dear.pending-sos.v1:*` | `fieldReports` và `outbox` | Chủ, phiên, sự kiện, ID báo cáo và khóa chống gửi trùng |
| Preview JPEG, voice và tệp mới | `mediaBlobs` | Tách checksum ảnh gốc và checksum preview. Nếu chỉ còn preview, đánh dấu `preview_only`, không giả lập tệp gốc |
| Work, revision mô phỏng, hướng dẫn và lệnh cục bộ | `localOps` | Đúng mạng, đội và phiên bản. Kiểm lại lệnh trước khi phục hồi, không tự gửi lên API |
| Cache sự kiện và tiến độ chuyển đổi | `incidents`, `migrationState` | Khóa theo nguồn, sự kiện, chủ, phiên bản schema và lần chuyển |

1. Đọc và kiểm tra schema nguồn, lưu dấu phiên bản cùng danh sách ID. Bản ghi lỗi được giữ nguyên và báo rõ. Không tự gán bản ghi thiếu chủ hoặc sự kiện cho tài khoản đang đăng nhập.
2. Tạo bản chuyển đổi riêng theo từng lô với khóa ổn định. Chuẩn bị Blob trước transaction. Ghi tiến độ cùng dữ liệu để chạy lại sau khi đóng tab hoặc mất điện.
3. Điều phối một tab ghi tại một thời điểm. So lại nguồn, ID, liên kết, số lượng, checksum và trạng thái chờ gửi trước khi đổi kho đang dùng. Nếu tab cũ đã ghi thêm, dừng chuyển và đối soát phần thay đổi.
4. Chỉ bật kho mới sau khi xác minh xong. Trước thời điểm này, lỗi quota hoặc lỗi transaction giữ kho cũ hoạt động. Sau khi có dữ liệu mới, phải xuất và đối soát phần chênh trước khi quay về. Không xóa nguồn tự động.
5. `publishGisDraft` ghi geometry, liên kết và nhật ký sửa trong một transaction có kiểm tra phiên bản. Xung đột trả `GIS_CONFLICT`. UI chỉ báo thành công khi commit xong. Dùng thông báo liên tab để đọc lại snapshot sau commit.
6. Một thao tác gửi có một khóa chống trùng ổn định. Chỉ một tab nhận quyền gửi mỗi bản ghi trong khoảng thời gian hữu hạn. Mất xác nhận thì gửi lại cùng khóa. Đổi phiên hoặc chủ phải giữ lại để đối chiếu. Duyệt, công bố, giao, nhận và thu hồi lệnh không vào outbox của client.

<a id="viec-fe"></a>

### Công việc Frontend

Các đường dẫn T02–T12 tính từ `DEM_to_3D/viewer/` trừ khi ghi rõ repo. Giữ trình tự của [lộ trình chung](#lo-trinh).

#### Giai đoạn 0 · Kiểm thử trước khi refactor

- [x] **T02 — Lập mốc hồi quy trước khi sửa code.** Kiểm kê import trong `src/architecture.test.ts`, ghi nhận kết quả của các lệnh mục 8 trên cùng revision. Bổ sung vào `.github/workflows/dear-web.yml` ở gốc repo các bài diễn tập, logic tuyến và giao lệnh còn thiếu. Giữ kiểm tra hiện có. Chạy trên build mới, bao gồm gói offline, và ghi riêng lỗi nền nếu có.

#### Giai đoạn 1 · Core độc lập, sau T02

- [x] **T03 — Tách kiểu và toán địa hình.** Tạo `src/contracts/terrain.ts`, `src/geo/geometry/areaContact.ts` và `src/geo/terrain/{coordinate,elevationGrid,terrainSurface,terrainSampling,pathfinding}.ts`. Tách từ `src/types/terrain.ts`, `src/domain/roads/roadAreaContact.ts` và `src/terrain/`. Giữ `selectAnalysisTerrain` gắn GLTF ở adapter. Đưa `TerrainTile`, `sampleTiles` và phần A* thuần vào `tsconfig.core.json`. Chạy `terrainSurface.test.ts`, `householdPath.test.ts` và kiểm biên tile, NoData, giao cạnh, lỗ polygon. Core không được kéo kiểu DOM hoặc Three.js.
- [x] **T04 — Tách quy tắc cứu hộ.** Từ `src/features/routes/rescueApproachRoutes.ts`, `src/features/tracking/dispatchOrders.ts` và `src/terrain/householdPath.ts`, tách `src/contracts/dispatch.ts` cùng `src/domain/rescue/{rescueApproach,rescueSafety,dispatchLifecycle}.ts`. Giữ `deviceFeed` và đồng hồ mô phỏng ngoài domain. Bảo toàn dữ liệu lệnh v1 hoặc yêu cầu lập lại khi thiếu căn cứ. Mở rộng `rescueSafety.test.ts` và `dispatchOrders.test.ts` với đầu mút bị cấm, chặng DEM ở giữa, xe đi vào chặng bộ, chiều về bị chặn, bàn giao và mất GPS. Ngưỡng 55 m và 30° chỉ thuộc mô phỏng.
- [x] **T05 — Hỗ trợ nhiều CRS.** *(Đã chốt xuyên suốt tại FE-F03)* Thêm `src/geo/projection/projector.ts` với `createProjector(crs: string): Projector`, `toProjected` và `toGeographic`. Giữ API v1 trong `src/geo/projection.ts`. Thêm `incident-v2.schema.json` cho loader và gói public, cập nhật `src/data/{incidentPacket,localNetwork,scenarioManifest}.ts`, `scripts/validate_dataset.py`, `analysisImagery.ts` và `residentPresence.ts`. Thử hai múi chiếu bằng điểm chuẩn độc lập, kiểm phép đổi ngược, overlay, AOI, sai CRS và nạp gói v1 qua cả prepared/API.

#### Giai đoạn 2 · Repository, sau T05

- [x] **T06 — Định nghĩa hợp đồng.** Tạo `src/repositories/contracts/` theo mục 6, tách thao tác đọc, ghi có xác nhận và xếp hàng. Giữ `snapshot()`, `subscribe()` và kết quả `saved | refused | failed` của `RecordStore` trong adapter tương thích. Tách `queued` khỏi `saved` ở lớp báo cáo. Viết `src/repositories/repositoryContract.test.ts` để kiểm snapshot ổn định, cập nhật liên tab, lỗi giải mã và từ chối ghi.
- [x] **T07 — Chọn adapter khi khởi động.** *(Đã chốt khóa offline polling tại FE-F05)* Tạo `src/app/RepositoryProvider.tsx`, `src/repositories/local/` và `src/repositories/drill/`. Chuyển chọn mode từ `src/shared/storage/{recordStore,drillStore}.ts` về `src/App.tsx` và provider. Chuyển các hook work, revision, dispatch, guidance, signals và `DrillPublic` sang hợp đồng tương ứng. Kiểm Local không gọi Drill, Drill mất mạng hoặc nhận 409 không ghi Local, khởi động offline không mở polling. Chạy `recordStore.test.ts`, `test_serve_workspace.py` và `check_rescue_drill.py`.

#### Giai đoạn 3 · IndexedDB và đồng bộ, sau T07

- [x] **T08 — Migration và công bố GIS.** *(Đã chốt IDB nguồn chính duy nhất tại FE-F01 và `localOps` tại FE-F05)* Tạo `src/repositories/local/database.ts` và `src/repositories/migration/migrateLegacy.ts`. Giữ đường đọc cũ trong `src/features/geodata/publishedGis.ts` đến khi đối soát xong. Chuyển `GisEditSession.tsx`, `useGeometrySession.ts` và `src/features/routes/savedRoutes.ts` sang ghi bất đồng bộ. Mở rộng `publishedGis.test.ts`, `publishedGisMerge.test.ts` và thêm `scripts/check_storage_migration.py`. Thử ngắt giữa lô, hết quota, chạy hai lần, xung đột hai tab và khôi phục sau khi ghi mới.
- [x] **T09 — Blob và nhiều báo cáo chờ gửi.** *(Đã chốt khóa phiên gửi SOS tại FE-F02 và retry/lease/discard tại FE-F04)* Tạo `src/repositories/local/{mediaStore,outbox}.ts`, chuyển `src/features/tracking/useDrillSignals.ts` về `src/features/field-reports/`, cập nhật `src/features/observations/{photo,model,voice}.ts` và `CitizenWorkspace.tsx`. Thử nhiều SOS, ảnh cũ chỉ có preview, upload đứt, đổi tài khoản, đổi phiên, gửi trùng từ hai tab. Dùng adapter giả lập cho API tới T13. Test Drill phải giữ media trên máy và chỉ phát bản rút gọn.

#### Giai đoạn 4 · Giao diện và bản đồ, sau T09

- [x] **T10 — Tách năm shell.** Tách `src/app/ResponseWorkspace.tsx` và `src/features/access/CitizenWorkspace.tsx` thành các shell ở mục 2. Giữ `useCommuneResponse`, tái sử dụng `useWorkspaceInteraction`, tách lựa chọn, lớp, công cụ và hành động vào `src/app/controllers/`. Chuyển panel khỏi `src/components/dear/` theo feature sở hữu. Kiểm đổi vai trò, vòng đời bản nháp, focus, Việt/Anh và 320–1440 px bằng `check_workspace.py`, `check_citizen_mobile.py` và `check_ui_layout.py`.
- [x] **T11 — Hợp nhất Leaflet.** *(Đã đóng kín re-export Leaflet tại FE-F06)* Tạo `src/map-engine/core/{MapSceneModel,MapEvents,LayerOrder}.ts` và `src/map-engine/leaflet/LeafletEngine.ts`. Chuyển từng nơi gọi `L.map` trong `Map2D`, `GeometryMap`, `DrillMission`, `DrillPublic`, `MapOverview`, `ImageCompareDialog` và `PreparedImageryComparison`. Di chuyển cả overlay, đo, vẽ và import kiểu trước khi khóa luật. Thử đồng bộ camera, pan/zoom độc lập khi so sánh, attribution, hủy listener, mở lại dialog và chuyển 2D/3D.
- [x] **T12 — Tách Three.js.** *(Đã gỡ sạch phụ thuộc gián tiếp sang `features/` tại FE-F06)* Tách `src/components/TerrainViewer.tsx` thành `src/map-engine/three/{TerrainEngine,TerrainCamera,TerrainLayers,TerrainPicking,TerrainResources}.ts`. Renderer nhận scene cùng revision với 2D, trả sự kiện chọn. Kiểm GLB, BVH, grid, LOD, lớp ảnh, giải phóng tài nguyên và fallback 2D. Chạy `check_terrain_overlays.py`, `check_map_performance.py` và `check_map_layer_order.py` trên build và gói offline. Khóa các hướng import mới trong `src/architecture.test.ts`.

#### Giai đoạn 4b · Ổn định và nghiệm thu Frontend (trước T13)

- [x] **FE-F01 (P0) — Khắc phục mất dữ liệu IndexedDB và `localStorage`.** Sau migration, dùng IndexedDB làm nguồn dữ liệu chính duy nhất cho mọi thao tác đọc/ghi GIS (`writePublishedRecords`, `writePublishedEdits`, `publishGisDraftAsync`, `useGeometrySession`, `useScenarioEdits`), hợp nhất theo phiên bản trong cùng transaction IDB và chỉ phản chiếu best-effort sang `localStorage` mà không bao giờ đọc ngược bản sao cũ để ghi đè IDB.
- [x] **FE-F02 (P0) — Khóa phiên và chủ sở hữu khi gửi SOS.** Kiểm tra lại `sessionId` hiện hành, `ownerId` và `incidentVersion` trước từng bản ghi trong `outbox.flush()`, truyền `expectedSessionId` xuống `drillClient.ts` để từ chối ghi nếu phiên Drill đã đổi giữa hai lần gửi, tránh gửi nhầm SOS sang phiên mới hoặc xóa sai khỏi hàng đợi.
- [x] **FE-F03 (P0) — Hoàn thiện đa CRS xuyên suốt ứng dụng.** Truyền projector/CRS của workspace xuyên suốt luồng tọa độ, mạng đường, bản đồ 2D/3D, điều phối, `DrillMission`, `CitizenWorkspace`, `GeometryMap`, `savedRoutes` và kiểm tra tương thích DEM (`ResponseWorkspace.tsx`), loại bỏ hardcode `EPSG:32648` khỏi đường chạy nghiệp vụ.
- [x] **FE-F04 (P1) — Hoàn thiện retry, lease và trạng thái Outbox.** Lên lịch tự thử lại khi có bản ghi bị bỏ qua do lease còn hạn từ tab đã đóng; `CitizenWorkspace.tsx` phải chờ và kiểm tra kết quả `signals.queue()` trước khi báo đã xếp hàng; tách thao tác bỏ bản chờ cũ (`discardStale`) để không bao giờ xóa SOS thuộc phiên hiện hành khi `queueError` bật.
- [x] **FE-F05 (P1) — Hoàn thiện offline mode và migration `localOps`.** Đọc `workspace-config.json` (`offline: true`) tại bootstrap để chặn tuyệt đối Drill polling kể cả khi URL có `?drill=1`; nối các bản ghi nghiệp vụ cục bộ (`work`, `scenarioRevision`, `dispatch`, `guidance`, `signals`) của `Local` adapter sang IndexedDB store `localOps` kèm migration từ `localStorage`.
- [x] **FE-F06 (P2) — Loại bỏ phụ thuộc còn lại của Map Engine.** Đóng gói các lớp vẽ/adapter còn dùng `leaflet as L` vào `map-engine/leaflet/` và gỡ export `leaflet` thô khỏi API công khai; tách `savedRouteOf` khỏi `features/routes/` để gỡ phụ thuộc gián tiếp `TerrainLayers → terrainReferenceRoads → savedRoutes`, đồng thời khóa luật kiểm phụ thuộc bắc cầu trong `architecture.test.ts`.
- [x] **FE-F07 (P1) — Bổ sung regression tests và nghiệm thu toàn bộ Frontend.** Bổ sung unit test và browser E2E tái hiện đầy đủ các ca P0/P1/P2 (quota `localStorage` → ghi tiếp không mất bản ghi A, đổi phiên Drill giữa 2 SOS, chiếu tọa độ EPSG:32649 end-to-end, `offline:true` + `?drill=1`, lease recovery, `discardStale`, `localOps` IDB, phụ thuộc Map Engine) và chạy toàn bộ bộ kiểm chứng mục 8.

**Nghiệm thu cục bộ FE-F07 ngày 27/12/2026** — Nhánh `refactor/dear-architecture`, mã ứng dụng `e739c93`, Windows 11, Node 22.24.0, Python 3.12 và Chromium 153 qua Playwright 1.63.0.

- `npm ci`, kiểm tra định dạng, TypeScript, build và đóng gói offline đạt. Kiểm tra 112 tài sản dữ liệu đạt. ESLint còn 53 cảnh báo, không có lỗi. `npm audit` ghi nhận 0 lỗ hổng.
- Vitest đạt 907/907 ca trong 169 tệp. Python của viewer đạt 39/39 ca, gồm 5 ca API. Mười nhóm công cụ địa hình đạt 40/40 ca sau khi chạy lại bộ STRIX bằng Python của QGIS với GDAL 3.13.3.

| Phạm vi | Bằng chứng và giới hạn |
|---|---|
| FE-F01 | `check_storage_migration.py` kiểm tra ghi A khi hết quota, ghi tiếp B và nạp lại sau khi tab cũ ghi bản sao lỗi thời. `check_citizen_photos.py` buộc IndexedDB từ chối ghi kết quả kiểm tra, sau đó cho phép lưu lại và mở báo cáo bằng tài khoản người gửi. |
| FE-F02, FE-F04 | `check_gis_storage_sync.py` kiểm tra đổi phiên giữa hai SOS, từ chối xóa SOS đã chuyển sang phiên hiện tại và gửi lại khi hết hạn khóa. Ca này dùng đồng hồ và kênh gửi mô phỏng. `check_rescue_drill.py` kiểm tra riêng luồng Drill trên máy cục bộ. |
| FE-F03 | `check_measurement_tools.py` xác nhận nhãn, kinh vĩ độ và tọa độ phẳng sau sửa phép đo. `check_rescue_dispatch.py` kiểm tra điều đội, vị trí dừng và gọi về trên bản đồ 3D, đối chiếu kinh vĩ độ với dấu đội qua Proj4 ở cả EPSG:32648 và EPSG:32649. Vùng 49 dùng dữ liệu mô phỏng dịch 6° về phía đông, loại các lớp ảnh và dữ liệu thực địa gắn với vùng 48. |
| FE-F05 | `check_gis_storage_sync.py` kiểm tra hai thao tác cùng nhận lệnh và ngăn khôi phục lệnh đã xóa khi không xóa được bản sao. `check_offline_package.py` mở gói offline với `?drill=1` khi trình duyệt báo có mạng và kiểm tra không phát sinh yêu cầu Drill. |
| FE-F06 | `src/architecture.test.ts` kiểm tra giới hạn import Leaflet, Three.js và phụ thuộc bắc cầu của Map Engine. `check_map_layer_order.py`, `check_map_performance.py` và `check_terrain_overlays.py` kiểm tra bản đồ trên trình duyệt. |

**Chromium trên Windows đạt 74/74 bài** trong [workflow DEAR web](../../.github/workflows/dear-web.yml), gồm 44 bài chính, 25 bài mở rộng và 5 bài dùng Vite. Hai bài cần chạy lại.

- `check_warning_emphasis.py` đạt hai lần sau khi kiểm tra biển báo đang hiện và hiệu ứng `closure-sign-breathe` trong cùng khung hình. Kiểm tra GPU và chế độ giảm chuyển động đều đạt.
- `check_flyover.py` hoàn tất sau 823 giây khi chạy riêng bằng script gốc. Lần trước trình chạy tạm dừng ở 650 giây. Video MP4 dài 25 giây, các khung hình có chuyển động và khớp đủ 3 ảnh hiện trường.

**FE-F07 còn chờ xác nhận trên Linux.** Cổng mạng trả HTTP 403 khi đẩy nhánh lên GitHub. Theo [quy trình kiểm chứng](../quality/workspace-review.md), cần kết quả GitHub Actions trên Ubuntu 24.04 cho cả ba job `terrain-tools`, `validate` và `map-fixtures` với `extended=true` trước khi chốt FE-F07 và chuyển sang T13.

#### Giai đoạn 5–6 · Tích hợp client với Backend tự chủ

- [x] **FE-T13 — Kết nối API.** Tạo adapter tại `DEM_to_3D/viewer/src/repositories/api/` theo [hợp đồng tích hợp](#hop-dong). Kiểm đăng nhập, chuyển sự kiện, đọc snapshot, gửi báo cáo có media và hiển thị lỗi phân quyền. So sánh kết quả với fixture đã thống nhất tại T06. Giữ `dataSource: "prepared"` mặc định cho Vercel và gói offline.
- [x] **FE-T14 — Nhận trạng thái điều phối.** Gửi khóa chống trùng và phiên bản khi thao tác. Khi gặp 409, tải lại lệnh và nguy cơ. Khi mất kết nối, hiển thị lần cập nhật cuối, không xác nhận thay đội. Thử mở đồng thời hai cửa sổ và kết nối lại sau khi có lệnh tạm dừng.
- [ ] **FE-T15 — Hiển thị GPS và ảnh EO.** Kiểm tuổi mẫu, độ chính xác, vị trí thiết bị, NoData và lớp ảnh cùng revision trên cả 2D và 3D. Mẫu đến muộn không được thay vị trí mới hơn.
- [ ] **FE-T16 — Mobile và trạm dã chiến.** Đề xuất `apps/mobile/` dùng core đã đóng gói, SQLite, bản đồ offline và ảnh trên thiết bị. Thử mất sóng, khởi động lại, đồng bộ lại, đổi tài khoản và mở gói GeoPackage do Backend xuất.

**Bàn giao** — Bộ schema và fixture v1/v2, hợp đồng repository, trạng thái UI khi offline hoặc xung đột và kết quả [kiểm thử web](#kiem-chung). Chốt riêng kết quả demo tại T12 và kết quả kết nối API sản phẩm từ T13.

---

<a id="backend"></a>

## Phân hệ Backend

**Phạm vi** — API đa người dùng tại `services/api/` và worker EO/DEM tại `pipelines/` ngay trong repo này. Server snapshot và `--drill` tại `DEM_to_3D/viewer/scripts/serve_workspace.py` tiếp tục phục vụ kiểm thử cục bộ. Backend xác thực người dùng, giới hạn truy cập theo sự kiện, kiểm tra lại tuyến từ dữ liệu đã duyệt và điều phối giao dịch qua lớp `services/api/storage/` (Chặng 1: SQLite 3.45 + ổ đĩa; Chặng 2: PostgreSQL/PostGIS + S3/MinIO).

### 3. Báo cáo hiện trường, đồng bộ và duyệt

API nhận báo cáo theo từng sự kiện. Tin nguy cơ mới có thể kích hoạt kiểm tra lại tuyến dù chưa được xác minh. Trang công khai chỉ nhận bản tổng hợp theo chính sách công bố, ghi rõ trạng thái xác minh và không hiển thị tọa độ SOS, danh tính hay media riêng tư.

```mermaid
sequenceDiagram
    autonumber
    actor Resident as Người dân (CitizenShell)
    participant RepRepo as FieldReportRepo + MediaRepo
    participant IDB as Bộ đồng bộ và IndexedDB
    participant API as Backend API (Auth + Report/GIS)
    participant S3 as Media Store (Disk / S3)
    participant PG as DB (SQLite / PostGIS)
    participant WS as Gateway đọc outbox sau commit
    actor Coord as Điều phối viên (CoordinatorShell)

    Note over Resident,IDB: GIAI ĐOẠN 1: Ghi nhận tại hiện trường (Offline-Queueable - hoạt động cả khi mất sóng)
    Resident->>RepRepo: Chụp ảnh / Ghi âm / Gửi SOS hoặc cảnh báo thiên tai
    RepRepo->>RepRepo: Đọc EXIF, tách AppPhotoCapture, tính SHA-256
    RepRepo->>IDB: Ghi cùng transaction báo cáo, Blob, chủ sở hữu, incidentId, sessionId và idempotencyKey
    RepRepo-->>Resident: Hiển thị ngay trong "Ghi nhận của tôi" (Chờ gửi / cảnh báo nếu phiên cũ)

    Note over IDB,PG: GIAI ĐOẠN 2: Đồng bộ nền khi có kết nối mạng (Chống gửi trùng)
    alt Đổi tài khoản, phiên hoặc sự kiện
        IDB-->>Resident: Giữ bản nháp và yêu cầu đối chiếu trước khi gửi
    else Đúng phạm vi và có mạng
        opt Có tệp đính kèm
            IDB->>API: POST /api/v1/media/presign (incidentId, sha256, mime, byteLength)
            API-->>IDB: mediaId và URL PUT có hạn
            IDB->>S3: PUT Blob vào private-media
            IDB->>API: POST /api/v1/media/{id}/complete
            API->>S3: Kiểm tra object, kích thước và checksum
            API-->>IDB: Trạng thái verified hoặc yêu cầu thử lại
        end
        IDB->>API: POST /api/v1/incidents/{id}/submissions (idempotencyKey, geom, mediaIds)
        API->>PG: Kiểm quyền, khóa chống trùng và xác minh media
        API->>PG: Ghi báo cáo, liên kết, thay đổi nguy cơ nếu có và outbox trong cùng transaction
        API-->>IDB: Trả serverId và version đã lưu, kể cả khi gửi lại cùng nội dung
        IDB->>IDB: Chỉ đánh dấu synced sau xác nhận
        PG-->>WS: submission.created sau commit
        WS-->>Coord: Thông báo có báo cáo mới trong phạm vi được phép
    end

    Note over Coord,PG: GIAI ĐOẠN 3: Điều phối viên kiểm tra nguồn, duyệt & khoanh sạt lở
    Coord->>API: GET /api/v1/submissions/{id} (kèm Signed GET URL có hạn cho ảnh gốc/thumb)
    API-->>Coord: Hồ sơ + đối chiếu EXIF vs AppCapture + link ảnh tạm thời
    Coord->>API: PATCH /api/v1/submissions/{id}/review (status=checked, note, ifVersion=1)
    API->>PG: So phiên bản, ghi review, tăng version và ghi outbox cùng transaction
    PG-->>WS: submission.reviewed sau commit
    WS-->>Resident: Báo kết quả về đúng tác giả

    opt Điều phối viên khoanh vùng sạt lở từ bằng chứng đã kiểm tra
        Coord->>API: POST /api/v1/incidents/{id}/landslides (MultiPolygon, state, submissionIds tùy chọn)
        API->>PG: Ghi vùng, liên kết bằng chứng, lý trình đường và thay đổi nguy cơ cùng outbox
        PG-->>WS: landslide.updated kèm hazard_revision sau commit
    end
```

Khi upload bị ngắt, giữ Blob và tiếp tục theo từng tệp. Cho phép gửi SOS tối thiểu không kèm tệp khi media chưa sẵn sàng, rồi gắn tệp đã xác minh bằng thao tác có khóa chống trùng. Server từ chối liên kết sai chủ hoặc sai sự kiện. Khi duyệt gặp xung đột phiên bản, tải lại hồ sơ trước khi quyết định.

<a id="dieu-phoi"></a>

### 4. Công bố revision và điều phối an toàn

Phần này mở rộng [kịch bản diễn tập](../superpowers/plans/2026-12-26-rescue-safety.md) cho sản phẩm. Ba giá trị có nhiệm vụ riêng. `datasetVersion` nhận diện snapshot, `hazard_revision` thay đổi khi thông tin ảnh hưởng an toàn đổi, `dispatch_orders.version` kiểm soát cạnh tranh trên từng lệnh. `revision` chung của server Drill chỉ có ý nghĩa trong phiên mô phỏng.

```mermaid
sequenceDiagram
    autonumber
    actor Coord as Điều phối viên
    participant API as API có phân quyền
    participant PG as DB (SQLite / PostGIS)
    participant WS as Gateway đọc outbox sau commit
    actor Team as Đội cứu hộ

    Coord->>API: POST /api/v1/incidents/{id}/revisions/publish (expectedHazardRevision)
    API->>PG: Khóa sự kiện, kiểm revision, căn cứ, mạng đường và tài sản
    alt Sai phiên bản hoặc thiếu căn cứ
        API-->>Coord: Từ chối công bố và trả lý do
    else Hợp lệ
        API->>PG: Commit snapshot bất biến, manifest, hazard_revision và outbox
        PG-->>WS: revision.published
        WS-->>Coord: Nạp snapshot đồng nhất cho 2D và 3D
    end

    Coord->>API: POST /api/v1/incidents/{id}/dispatch-orders (teamId, targetRef, revisionId, networkVersion, options, expectedHazardRevision, idempotencyKey)
    API->>PG: Khóa sự kiện rồi đội, kiểm nguy cơ và xác thực từng lựa chọn
    alt Đội bận, tuyến không còn hợp lệ hoặc phiên bản cũ
        API-->>Coord: 409 Conflict, tải lại dữ liệu trước khi quyết định
    else Hợp lệ
        API->>PG: Commit lệnh pending, giữ đội, ghi sự kiện và outbox
        PG-->>WS: dispatch.issued
        WS-->>Team: Tuyến chính và phương án dự phòng đã kiểm tra
        Team->>API: PATCH /api/v1/dispatch-orders/{id}/phase (accepted, choiceId, ifVersion, expectedHazardRevision)
        API->>PG: Khóa theo cùng thứ tự, kiểm lệnh và tuyến được chọn
        alt Chọn tuyến cũ, lệnh đã đổi hoặc bị thu hồi
            API-->>Team: 409 Conflict, không cho xuất phát
        else Chấp nhận hợp lệ
            API->>PG: Commit accepted, lựa chọn, version mới và outbox
            PG-->>WS: dispatch.updated
            WS-->>Coord: Đội đã xác nhận
            Team->>API: Xác nhận xuất phát sau khi kiểm lại tuyến
            API->>PG: Commit en_route, version mới và outbox
            loop Khi đội đang di chuyển và có kết nối
                Team->>WS: GPS (deviceId, missionId, recordedAt, lon, lat, accuracyM)
                WS->>API: Kiểm quyền gửi và liên kết nhiệm vụ
                API->>PG: Lưu device_positions
                WS-->>Coord: Vị trí mới nhất kèm thời điểm quan sát
            end
            alt Xuất hiện nguy cơ trên hành trình
                API->>PG: Commit hazard_revision, suspended và outbox
                PG-->>WS: dispatch.suspended
                WS-->>Team: Dừng và liên hệ điều phối
                WS-->>Coord: Yêu cầu đánh giá lại tuyến
            else Đến đích an toàn
                Team->>API: Xác nhận từng bước contact và handover
                API->>PG: Giữ đội bận, kiểm tuyến về trước khi chuyển returning
                Team->>API: Xác nhận về căn cứ và sẵn sàng
                API->>PG: Kiểm trạng thái, commit completed, giải phóng đội và ghi outbox
                PG-->>WS: dispatch.completed
                WS-->>Coord: Đội sẵn sàng
            end
        end
    end
```

**Hợp đồng vòng đời.** `phase` là bước nghiệp vụ, `status` xác định lệnh còn chiếm đội. Mọi thay đổi phải hợp lệ từ trạng thái hiện tại và tăng `version`. Chỉ giải phóng đội khi đã xác nhận từ chối trước xuất phát, hủy an toàn tại căn cứ hoặc đã về và sẵn sàng.

| Tình huống | Chuyển trạng thái | Đội còn bận |
|---|---|---|
| Giao và nhận | `pending → accepted → en_route`, status `active` | Có |
| Từ chối trước khi xuất phát | `pending → declined`, status `declined` | Không |
| Tới đích và bàn giao | `en_route → contact → handover`, status `active` | Có |
| Thu hồi | Status `recalling` đến khi đội xác nhận dừng. Nếu chưa đi và xác nhận ở căn cứ, chuyển `cancelled` | Có đến khi đủ căn cứ |
| Quay về | Kiểm lại tuyến về, chuyển `phase=returning`, `status=returning` | Có |
| Phát sinh nguy cơ trong cả hai chiều | Giữ phase, ghi `status=suspended`, lưu nguyên tuyến và chặng DEM để đối chiếu, dừng di chuyển | Có |
| Tiếp tục | Duyệt lại phương án từ vị trí đã xác nhận, kiểm nguy cơ và yêu cầu đội xác nhận trước khi đi | Có |
| Về tới căn cứ | `phase=arrived`, vẫn giữ `status=returning` đến khi xác nhận sẵn sàng, sau đó `status=completed` | Không sau xác nhận |

**Quy tắc giao dịch tại T14**

1. Kiểm vai trò theo sự kiện, chủ thể và khóa chống trùng. Cùng khóa và cùng nội dung trả kết quả trước đó. Cùng khóa khác nội dung trả 409. Không tự phát lệnh mới sau timeout.
2. Các thao tác đổi nguy cơ, công bố, giao, đổi phase và thu hồi cùng khóa theo thứ tự sự kiện → đội → lệnh, sắp ID khi có nhiều bản ghi. So `expectedHazardRevision` và `ifVersion` ngay trong transaction. Khi cần dừng khẩn cấp vẫn cho phép yêu cầu dừng, không suy ra quyền tiếp tục di chuyển.
3. Xác thực phía server theo snapshot và phiên bản mạng. Kiểm đội, căn cứ, đích, mã đoạn đường, điểm đầu/cuối, vùng cấm, chặng DEM, dốc và NoData của từng lựa chọn. Kiểm lại phương án lúc nhận và chiều về. Dữ liệu thiếu hoặc chưa xác minh phải chặn giao tuyến.
4. Khi nguồn nguy cơ đã được điều phối viên xác nhận thay đổi (cập nhật đánh giá đường, khoanh/duyệt vùng sạt lở) hoặc có lệnh dừng khẩn cấp, tăng `hazard_revision` và đánh dấu tạm dừng (`suspended`) các lệnh bị ảnh hưởng trong cùng transaction. Tin nguy cơ chưa duyệt từ người dân lập tức phát cảnh báo kiểm tra tuyến nổi bật tới điều phối viên qua SSE nhưng không tự động dừng đội đang đi. Nếu chưa xác định được phạm vi sau khi xác nhận nguy cơ, tạm dừng các lệnh có thể bị ảnh hưởng cho tới khi tái kiểm. Không khôi phục di chuyển chỉ vì kết nối trở lại.
5. Ghi lệnh, sự kiện, phân công, kết quả chống trùng và `outbox_events` trước commit. Gateway chỉ phát sau commit, lọc theo quyền và hỗ trợ tiếp tục từ cursor. Khi mất kết nối, hiển thị trạng thái chưa xác nhận và đọc lại snapshot trước khi thao tác. Thiếu GPS không chứng minh đội đã về.

DB phải bảo vệ [ràng buộc một lệnh chiếm đội](#khoa-doi) kể cả khi hai yêu cầu đi qua hai tiến trình API khác nhau.

<a id="viec-be"></a>

### Công việc Backend

- [x] **BE-T13 — API, phân quyền và media.** Triển khai `services/api/app.py`, `services/api/auth/`, `services/api/routers/` và `services/api/services/{incidents,reports,media,gis}.py`. Công bố OpenAPI và ví dụ request/response cho [các endpoint](#hop-dong), hỗ trợ đăng nhập JWT, cấp tài khoản vận hành qua CLI/Admin, người dân tự đăng ký và tham gia sự kiện bằng mã mời/QR, cùng tùy chọn HTTPS cục bộ (cert/`mkcert`) cho kết nối đa thiết bị trong LAN. Dùng quyền theo sự kiện, kiểm URL ký/presign hết hạn, checksum, chủ tệp, public summary và công bố GIS trong một transaction. Thử bằng hai tài khoản ở hai sự kiện, chạy mượt trên Chặng 1 (SQLite + ổ đĩa) và giữ giao diện `storage/` sạch cho Chặng 2.
- [x] **BE-T14 — Điều phối và realtime.** Triển khai `services/api/services/{dispatch,hazards,outbox}.py`, SSE `/api/v1/incidents/{id}/events` (hỗ trợ cursor) và `services/api/tests/test_dispatch_concurrency.py`. Áp dụng mục 4, trả 409 khi xung đột, hỗ trợ gửi lại cùng khóa và tiếp tục từ cursor. Kiểm quyền từng kênh, xác minh giao dịch rollback không phát sự kiện.
- [ ] **BE-T15 — Telemetry và xử lý EO.** Triển khai `services/api/services/telemetry.py` và `pipelines/imagery/` (tái sử dụng `DEM_to_3D/tools/`). Xác minh thiết bị, nhiệm vụ, thời gian và độ chính xác trước khi ghi GPS. Thử chuyển raster sang COG và phục vụ qua TiTiler (Chặng 2). Đo độ trễ đầu cuối và đánh giá nhu cầu Redis với DB.
- [ ] **BE-T16 — Xuất dữ liệu.** Triển khai `services/api/services/export.py` xuất GeoPackage theo sự kiện, phạm vi và quyền. Gắn revision, CRS, nguồn, thời điểm và manifest kiểm tra tệp. Kiểm trường hợp thu hồi quyền trước khi tạo hoặc tải gói.

**Bàn giao** — OpenAPI, schema sự kiện, quyền truy cập, mã lỗi, quy tắc retry và kết quả integration test với DB thật trong môi trường kiểm thử. Frontend dùng cùng hợp đồng để kiểm adapter và hiển thị trạng thái. DB dùng cùng kịch bản để kiểm tính nguyên tử.

---

<a id="database"></a>

## Phân hệ Database (DB)

**Phạm vi** — Quản lý dữ liệu dùng chung qua lớp `services/api/storage/` theo lộ trình 2 chặng trên cùng một lược đồ logic:
- **Chặng 1 (Local Multi-User, không cần Docker):** SQLite 3.45 (`WAL`, `foreign_keys=ON`, `BEGIN IMMEDIATE`) tại `data/dear.sqlite` và kho tệp cục bộ tại `data/media/`. Hình học lưu WGS84 GeoJSON kèm hộp bao `(min_lon, min_lat, max_lon, max_lat)` và kiểm tra tọa độ phẳng theo `incidents.default_crs` phía Python.
- **Chặng 2 (Production nhiều máy):** PostgreSQL 16/17 + PostGIS + Row-Level Security (RLS) + S3/MinIO qua cấu hình môi trường (`DEAR_STORAGE_BACKEND=postgres`, `DEAR_MEDIA_BACKEND=s3`), đi kèm công cụ di chuyển dữ liệu Chặng 1 → Chặng 2 bảo toàn ID, revision và SHA-256.

DB chịu trách nhiệm về cấu trúc, quan hệ, ràng buộc toàn vẹn, phân quyền mức hàng (Chặng 2), migration, chỉ mục, sao lưu và phục hồi. Backend chịu trách nhiệm mở giao dịch, kiểm nghiệp vụ và phát sự kiện đã commit.

### 5. Lược đồ dữ liệu dùng chung (SQLite Chặng 1 & PostgreSQL/PostGIS Chặng 2)

Hình học nghiệp vụ luôn dùng **WGS84 (`SRID 4326`, `[lon, lat]`)**. Ở Chặng 2 (PostGIS), đo khoảng cách và diện tích bằng `geography` hoặc dùng `ST_Transform` sang `incidents.default_crs` đã kiểm tra. Ở Chặng 1 (SQLite), giữ nguyên cấu trúc bảng, khóa ngoại, `idempotency_records`, `outbox_events` và partial unique index `uq_team_occupied`, lưu hình học dạng GeoJSON WGS84 và kiểm tra trên CRS phẳng trong tầng dịch vụ Python.

```mermaid
erDiagram
    users {
        uuid id PK
        text email UK
        text full_name
        text account_status
        text home_community_id
        timestamptz created_at
    }

    incident_memberships {
        uuid incident_id PK, FK
        uuid user_id PK, FK
        text role PK "resident | rescue_team | coordinator | rs_reviewer | admin"
    }
    role_permissions {
        text role PK
        text permission PK
    }
    rescue_teams {
        uuid id PK
        text code UK
        text readiness
    }
    team_members {
        uuid team_id PK, FK
        uuid user_id PK, FK
    }
    team_assignments {
        uuid id PK
        uuid team_id FK
        uuid incident_id FK
        uuid order_id FK
        timestamptz assigned_at
        timestamptz released_at
    }

    incidents {
        uuid id PK
        text code UK "VD: INC-2026-0412"
        jsonb title_i18n "[vi, en]"
        text data_kind "synthetic | historical | operational"
        text default_crs "VD: EPSG:32648 hoặc EPSG:32649"
        bigint hazard_revision "Tăng mỗi khi đường/sạt lở/cảnh báo đổi (chống stale_route)"
        geometry_polygon_4326 aoi_geom "SRID 4326"
        timestamptz triggered_at
        timestamptz created_at
    }

    incident_revisions {
        uuid id PK
        uuid incident_id FK
        int version_no
        text dataset_version UK
        text review_status "draft | reviewed | published"
        timestamptz snapshot_at
        text manifest_hash "SHA-256"
        text manifest_object_key
        bigint hazard_revision
        uuid published_by FK
        timestamptz published_at
    }

    revision_assets {
        uuid revision_id PK, FK
        uuid asset_id PK, FK
        text content_hash
    }
    revision_networks {
        uuid revision_id PK, FK
        text network_version PK
        text network_object_key
        text content_hash
    }

    communities {
        uuid id PK
        uuid incident_id FK
        text code
        text name
        text commune
        int population
        int households
        geometry_point_4326 geom "SRID 4326"
    }

    response_sites {
        uuid id PK
        uuid incident_id FK
        text kind "staging | hlz"
        jsonb name_i18n
        text assessment "candidate | assessed | unavailable"
        geometry_point_4326 geom "SRID 4326"
        timestamptz observed_at
    }

    road_segments {
        uuid id PK
        uuid incident_id FK
        text network_version
        text code
        jsonb name_i18n
        text road_class "primary | secondary | track"
        float8 length_m
        geometry_linestring_4326 geom "SRID 4326 + GiST"
    }

    road_assessments {
        uuid id PK
        uuid road_id FK
        uuid revision_id FK
        text status "open | blocked | uncertain"
        text vehicle_passable "4x4 | motorbike | foot | none"
        text source_kind
        timestamptz observed_at
        uuid reviewer_id FK
        text note
    }

    landslide_areas {
        uuid id PK
        uuid incident_id FK
        int version "Optimistic Lock"
        text name
        text state "potential | occurred"
        text part "source | runout | deposit | undifferentiated"
        text review_status "unreviewed | reviewed | field-checked"
        uuid reviewer_id FK
        timestamptz reviewed_at
        text_array sources "field | imagery | resident | historical | terrain"
        text basis
        text image_reference
        geometry_multipolygon_4326 geom "SRID 4326 + GiST"
        timestamptz updated_at
    }

    landslide_road_links {
        uuid id PK
        uuid landslide_id FK
        uuid road_id FK
        text network_version
        text relation "threatens | affected"
        float8 from_m "Linear Referencing"
        float8 to_m "Linear Referencing"
    }

    landslide_evidence_links {
        uuid landslide_id PK, FK
        uuid submission_id PK, FK
    }
    assessment_evidence {
        uuid assessment_id PK, FK
        uuid submission_id PK, FK
    }

    field_submissions {
        uuid id PK
        uuid incident_id FK
        uuid author_id FK
        text device_id
        text role "resident | coordinator"
        text kind "suspected-landslide | road-damage | water | survey | help | other"
        text location_source "map | device | photo | manual | community"
        float8 accuracy_m
        timestamptz observed_at
        text observed_local_time "Giờ máy ảnh không múi giờ"
        timestamptz submitted_at
        text note
        geometry_point_4326 geom "SRID 4326 + GiST"
        text review_status "pending | checked | needs-info | rejected"
        int version "Optimistic Lock"
        text idempotency_key "unique per incident and author"
        jsonb extra_jsonb "routeProposal, fieldArea..."
    }

    submission_reviews {
        uuid id PK
        uuid submission_id FK
        uuid reviewer_id FK
        text from_status
        text to_status
        text note
        timestamptz reviewed_at
    }

    media_objects {
        uuid id PK
        uuid incident_id FK
        uuid owner_id FK
        text media_type "photo | voice"
        text object_key UK "private-media"
        text thumb_key "private-media"
        text mime
        bigint byte_length
        text sha256
        text verification_status "pending | verified | rejected | preview_only"
        timestamptz created_at
    }
    submission_media {
        uuid submission_id PK, FK
        uuid media_object_id PK, FK
        uuid author_id FK
        jsonb exif_jsonb
        jsonb app_capture_jsonb
        float8 duration_s
    }

    user_gis_layers {
        uuid id PK
        uuid incident_id FK
        uuid owner_id FK
        text layer_kind "kml | geojson | aoi | drawing"
        text name
        bool visible
        geometry_any_4326 geom "SRID 4326"
        jsonb properties_jsonb "source and layer properties"
        int version
        timestamptz updated_at
    }

    saved_routes {
        uuid id PK
        uuid owner_id FK
        uuid incident_id FK
        text network_version
        geometry_linestring_4326 geom
        jsonb route_metadata
        int version
    }
    scenario_edits {
        uuid id PK
        uuid incident_id FK
        uuid actor_id FK
        text dataset_version
        jsonb changes
        timestamptz created_at
    }

    presence_clusters {
        uuid id PK
        uuid incident_id FK
        jsonb name_i18n
        int households
        int people
        int devices
        text contact_encrypted "Bảo vệ PII bằng RLS/mã hóa"
        jsonb need_i18n
        jsonb rescued_jsonb
        geometry_point_4326 geom "SRID 4326"
        timestamptz last_seen_at
    }

    response_work_events {
        uuid id PK
        uuid incident_id FK
        text task_key
        text status "open | in-progress | done | deferred"
        text note
        uuid owner_id FK
        timestamptz created_at
    }

    dispatch_orders {
        uuid id PK
        uuid incident_id FK
        uuid team_id FK
        uuid revision_id FK
        text network_version
        int version "Optimistic lock"
        uuid base_id FK
        text target_ref
        text mode "foot | vehicle"
        text phase "pending | accepted | declined | en_route | contact | handover | returning | arrived"
        timestamptz phase_at
        text status "active | suspended | recalling | returning | completed | declined | cancelled"
        bigint hazard_revision "Khóa với incidents.hazard_revision lúc duyệt tuyến"
        jsonb route_label_i18n "[vi, en]"
        uuid chosen_option_id FK
        float8 gap_m
        timestamptz dispatched_at
        timestamptz recalled_at
    }

    dispatch_options {
        uuid id PK
        uuid order_id FK
        uuid base_id FK
        text mode "foot | vehicle"
        bool is_primary
        text direction "outbound | return"
        geometry_linestring_4326 route_geom
        bigint checked_hazard_revision
    }
    dispatch_route_legs {
        uuid option_id PK, FK
        int sequence_no PK
        text kind "road | terrain"
        uuid road_id FK "null for terrain"
        int from_index
        int to_index
        jsonb terrain_metrics "lengthM, ascentM, descentM, maxGrade, maxSlopeDeg, hazardLengthM"
    }

    dispatch_events {
        uuid id PK
        uuid order_id FK
        uuid actor_id FK
        text event_type "issued | phase_changed | suspended | recalled | resumed | released"
        int order_version
        text from_phase
        text to_phase
        uuid choice_id FK
        text reason
        timestamptz created_at
    }

    resident_guidance {
        uuid id PK
        uuid incident_id FK
        text device_id
        geometry_linestring_4326 route_geom "SRID 4326"
        timestamptz started_at
        timestamptz paused_at
        timestamptz created_at
    }

    idempotency_records {
        uuid incident_id PK, FK
        uuid actor_id PK, FK
        text operation PK
        text request_key PK
        text payload_hash
        jsonb response
    }
    outbox_events {
        uuid event_id PK
        uuid incident_id FK
        bigint cursor
        text event_type
        jsonb payload
        timestamptz published_at
    }
    audit_logs {
        uuid id PK
        uuid incident_id FK
        uuid actor_id FK
        text action
        text resource_ref
        timestamptz created_at
    }

    device_positions {
        text device_id PK
        timestamptz recorded_at PK
        uuid incident_id PK, FK
        text role "rescue | resident"
        uuid mission_id FK
        float8 accuracy_m
        text state
        geometry_point_4326 geom "SRID 4326"
    }

    eo_assets {
        uuid id PK
        uuid incident_id FK
        text asset_kind "optical | sar | dem | glb | grid"
        text sensor "PlanetScope | Sentinel-1 | StriX | SRTM"
        timestamptz acquired_at
        float8 gsd_m
        float8 cloud_pct
        text object_uri "Bucket geospatial-assets (COG/GLB)"
        text sha256
        geometry_polygon_4326 footprint "SRID 4326 + GiST"
    }

    users ||--o{ incident_memberships : "joins"
    incidents ||--o{ incident_memberships : "authorizes"
    users ||--o{ team_members : "serves"
    rescue_teams ||--o{ team_members : "includes"
    incidents ||--o{ team_assignments : "assigns"
    rescue_teams ||--o{ team_assignments : "serves"
    dispatch_orders ||--o| team_assignments : "occupies"
    incident_memberships }o--o{ role_permissions : "grants via role"
    incidents ||--o{ incident_revisions : "has versions"
    incident_revisions ||--o{ revision_assets : "pins"
    eo_assets ||--o{ revision_assets : "identifies"
    incident_revisions ||--o{ revision_networks : "pins"
    incidents ||--o{ saved_routes : "stores"
    incidents ||--o{ scenario_edits : "records"
    incidents ||--o{ audit_logs : "audits"
    incidents ||--o{ outbox_events : "emits"
    incidents ||--o{ idempotency_records : "deduplicates"
    incidents ||--o{ communities : "contains"
    incidents ||--o{ response_sites : "has"
    incidents ||--o{ road_segments : "has network"
    incidents ||--o{ landslide_areas : "maps"
    incidents ||--o{ field_submissions : "receives"
    incidents ||--o{ user_gis_layers : "holds"
    incidents ||--o{ presence_clusters : "tracks huts"
    incidents ||--o{ response_work_events : "logs work"
    incidents ||--o{ dispatch_orders : "issues"
    incidents ||--o{ resident_guidance : "sends"
    incidents ||--o{ eo_assets : "catalogs"
    incidents ||--o{ device_positions : "streams"

    incident_revisions ||--o{ road_assessments : "snapshots"
    road_segments ||--o{ road_assessments : "assessed by"
    landslide_areas ||--o{ landslide_road_links : "links"
    road_segments ||--o{ landslide_road_links : "affected by"

    users ||--o{ field_submissions : "submits"
    field_submissions ||--o{ submission_reviews : "audit trail"
    field_submissions ||--o{ submission_media : "attaches"
    media_objects ||--o{ submission_media : "backs"
    incidents ||--o{ media_objects : "scopes"
    field_submissions ||--o{ landslide_evidence_links : "documents"
    landslide_areas ||--o{ landslide_evidence_links : "can reference"
    field_submissions ||--o{ assessment_evidence : "documents"
    road_assessments ||--o{ assessment_evidence : "can reference"
    users ||--o{ submission_reviews : "reviews"
    users ||--o{ landslide_areas : "approves"
    response_sites ||--o{ dispatch_orders : "dispatches from"
    rescue_teams ||--o{ dispatch_orders : "receives"
    incident_revisions ||--o{ dispatch_orders : "grounds"
    dispatch_orders ||--|{ dispatch_options : "offers"
    dispatch_options o|--o{ dispatch_events : "selected in"
    dispatch_options ||--|{ dispatch_route_legs : "orders"
    road_segments o|--o{ dispatch_route_legs : "supports"
    dispatch_orders ||--o{ dispatch_events : "audit trail"
    dispatch_orders o|--o{ device_positions : "tracks"
    users ||--o{ dispatch_events : "acts on"
```

**Ràng buộc bổ sung cho migration SQL**

- Snapshot đã công bố là bất biến. Đặt unique trên `(incident_id, version_no)`. Manifest khóa phiên bản packet, giả định định tuyến, mạng, ảnh, DEM, bằng chứng và checksum. Lưu đối tượng có phiên bản để có thể tái dựng sau khi dữ liệu hiện hành đổi.
- Kiểm quyền theo `incident_memberships`, `role_permissions`, đội và chủ dữ liệu tại API lẫn RLS. Ánh xạ vai trò demo `manager` sang DTO tương thích, không dùng tên vai trò từ client để cấp quyền. Kiểm các khóa ngoại cùng sự kiện, kể cả lựa chọn phải thuộc lệnh. Áp dụng cho REST, WebSocket và cấp URL.
- Tệp có thể chưa gắn báo cáo. Chỉ dùng nội dung đã xác minh trong đúng phạm vi được cấp quyền. SHA-256 kiểm toàn vẹn, không dùng làm định danh duy nhất của báo cáo hay làm bằng chứng quyền sở hữu. Giữ riêng metadata từng lần đính kèm.
- Mỗi lựa chọn có thứ tự chặng riêng. Giữ chỉ số đỉnh trên polyline gốc, mã đường theo phiên bản và số liệu DEM. Kiểm chặng liên tục, đúng đầu cuối, không chồng lấn. Không tự suy diễn đường bị chặn từ khoảng cách tới polygon. Đổi tỷ lệ `ST_LineLocatePoint` thành mét theo chiều dài đường trong CRS phẳng.
- Đặt unique trên `(incident_id, cursor)` và `(order_id, order_version)` cho sự kiện tương ứng. Consumer loại trùng theo `event_id`. Bắt đầu với `device_positions` trên PostgreSQL, đánh giá hypertable tại T15.

<a id="khoa-doi"></a>

### Ràng buộc một lệnh chiếm đội

`team_id` định danh đội trên toàn hệ thống. Cả `team_id` và `status` bắt buộc có giá trị. Giới hạn trạng thái theo [vòng đời lệnh ở mục 4](#dieu-phoi). Kiểm dữ liệu hiện hữu và xử lý từng trường hợp trùng trước khi tạo chỉ mục. Chỉ mục một phần dưới đây chạy đồng nhất trên cả **SQLite 3.45 (Chặng 1)** và **PostgreSQL 16/17 (Chặng 2)**.

```sql
CREATE UNIQUE INDEX uq_team_occupied
ON dispatch_orders (team_id)
WHERE status IN ('active', 'suspended', 'returning', 'recalling');
```

<a id="viec-db"></a>

### Công việc Database

- [x] **DB-T13 — Schema, Storage Adapter Chặng 1 (SQLite + ổ đĩa) và giao diện cho Chặng 2.** Tạo giao diện `services/api/storage/base.py`, migration Chặng 1 tại `services/api/migrations/sqlite/` và lưu tệp cục bộ `media_local.py` (URL ký HMAC có hạn, tách kho media riêng tư và tài sản GIS). Tạo đủ bảng, khóa ngoại và ràng buộc cùng sự kiện theo mục 5; thử tạo mới, nâng cấp, sao lưu/khôi phục và kiểm tra cô lập giữa các sự kiện bằng bộ contract test độc lập DB. *(Migration PostgreSQL/PostGIS/RLS tại `migrations/postgres/` và `storage/postgres/` + `media_s3.py` được kích hoạt riêng ở đợt nâng cấp Chặng 2).*
- [x] **DB-T14 — Toàn vẹn giao dịch.** Áp dụng `uq_team_occupied`, khóa chống trùng và ràng buộc phiên bản trên SQLite 3.45 (`BEGIN IMMEDIATE`). Dùng hai kết nối DB độc lập cùng giao một đội để xác minh chỉ một lệnh chiếm đội, rollback không để lại phân công hay outbox, nhiệm vụ đang về vẫn giữ đội bận. Khi lên Chặng 2, chạy lại đúng bộ kiểm thử này trên PostgreSQL (`FOR UPDATE` + RLS).
- [ ] **DB-T15 — GPS và dữ liệu EO.** Đo tốc độ ghi, truy vấn theo thiết bị và thời gian, dung lượng, thời hạn giữ mẫu và chi phí chỉ mục. Thử mẫu trùng, đến muộn và khác sự kiện. Chỉ đề xuất TimescaleDB ở Chặng 2 khi kết quả đo cho thấy lợi ích. Kiểm metadata, footprint và checksum của COG trong kho lưu trữ.
- [ ] **DB-T16 — Snapshot, nâng cấp Chặng 2 (PostGIS/S3) và phục hồi.** Cung cấp dữ liệu nhất quán theo revision cho dịch vụ export. Hoàn thiện adapter `storage/postgres/` (PostGIS + GiST + RLS), `media_s3.py`, `migrations/postgres/` và kiểm chứng lệnh di chuyển dữ liệu `cli migrate-storage` từ SQLite + đĩa cục bộ sang PostgreSQL/PostGIS + S3/MinIO cùng quy trình phục hồi trong môi trường tách biệt. Đối chiếu ID, số đối tượng, liên kết, checksum và phạm vi truy cập trước khi dùng dữ liệu phục hồi.

**Bàn giao** — Migration có phiên bản, hướng dẫn phục hồi, bộ dữ liệu kiểm thử, kết quả kiểm khóa đồng thời và RLS, cùng bằng chứng tái dựng snapshot. Backend chỉ sử dụng schema tương thích với phiên bản API đang triển khai.

---

<a id="hop-dong"></a>

## 6. Hợp đồng tích hợp giữa Frontend, Backend và Database

Chọn adapter một lần tại bootstrap. Chính sách áp dụng theo **thao tác**. Local mô phỏng chỉ được chọn rõ ràng. Drill giữ giao thức RAM hiện tại, không tự đồng bộ báo cáo diễn tập vào sản phẩm. Trong chế độ API, cache offline chỉ đọc trừ hàng đợi được cho phép.

| Frontend Repository (`src/repositories/`) | Chính sách ghi | Bản Demo / Offline (`local/` hoặc `drill/`) | Backend Endpoint (`api/`) | Bảng DB / Storage tương ứng |
|---|---|---|---|---|
| `IncidentRepo` | Strict (Fail-Closed) | `preparedRepository` (JSON + SHA-256) | `GET /api/v1/incidents/{id}/workspace`<br>`GET /api/v1/incidents/{id}/revisions`<br>`POST /api/v1/incidents/{id}/revisions/publish` | `incidents` (`hazard_revision`), `incident_revisions`, `communities`, `road_segments`, `road_assessments`, `response_sites` |
| `PublicAlertsRepo` *(mới — thay `DrillPublic` fetch)* | Read-Only (Ẩn PII) | Tổng hợp cục bộ hoặc `/api/drill/public` | `GET /api/v1/incidents/{id}/public-summary` | View/Query ẩn PII từ `field_submissions` + `road_assessments` |
| `FieldReportRepo` | Gửi báo cáo và SOS qua outbox. Duyệt trực tuyến với `ifVersion` | `fieldReports`, `outbox`, Drill gửi bản rút gọn | `GET/POST /api/v1/incidents/{id}/submissions` và `PATCH /api/v1/submissions/{id}/review` | `field_submissions`, `submission_reviews`, `idempotency_records` |
| `MediaRepo` | Blob xếp hàng theo chủ và sự kiện | `mediaBlobs`, Drill không phát ảnh hay voice | `POST /api/v1/media/presign`, `POST /api/v1/media/{id}/complete`, `GET /api/v1/media/{id}/url`, `POST /api/v1/submissions/{id}/media` | `media_objects`, `submission_media`, `private-media` (Disk Chặng 1 / S3 Chặng 2) |
| `LandslideRepo` | Ghi có version, kiểm nguy cơ tại server | `landslides` | `GET/POST /api/v1/incidents/{id}/landslides`, `PATCH/DELETE /api/v1/landslides/{id}` | `landslide_areas`, `landslide_road_links`, `landslide_evidence_links` |
| `GisLayerRepo` | Bản nháp cục bộ, công bố trực tuyến nguyên tử | `gisLayers`, `savedRoutes`, `scenarioEdits` | `GET/POST /api/v1/incidents/{id}/gis-layers`, `GET/POST /api/v1/incidents/{id}/saved-routes`, `POST /api/v1/incidents/{id}/gis-publications` | `user_gis_layers`, `saved_routes`, `scenario_edits` |
| `OpsRepo` gồm `DispatchRepository` | Chỉ ghi khi có xác nhận của adapter đã chọn. API kiểm version và nguy cơ | Local mô phỏng hoặc Drill | `POST /api/v1/incidents/{id}/dispatch-orders`, `PATCH /api/v1/dispatch-orders/{id}/phase`, `POST /api/v1/dispatch-orders/{id}/recall`, `POST /api/v1/incidents/{id}/work-events`, `POST/PATCH /api/v1/incidents/{id}/guidance` | `dispatch_orders`, `dispatch_options`, `dispatch_route_legs`, `dispatch_events`, `team_assignments`, `response_work_events`, `resident_guidance`, `presence_clusters` |
| `TelemetryRepo` | Gửi vị trí khi có kết nối, ghi rõ độ chính xác và tuổi mẫu | `deviceFeed` mô phỏng | `WSS /ws/v1/incidents/{id}/telemetry` | `device_positions`, Redis tùy tải |
| `EoCatalogRepo` *(thay fetch cứng `catalog/che-tao.json`)* | Read-Only | Prepared `imagery.json` & `catalog/*.json` | `GET /api/v1/incidents/{id}/eo-assets?bbox=...` | `eo_assets` + Local Disk / S3/MinIO (COG/GLB) + TiTiler (Chặng 2) |
| `PreferencesStore` *(giữ lại `storageKeys.ts`)* | Local Only | `localStorage` / `sessionStorage` | *(Không lên server — thuộc riêng thiết bị)* | Không lưu DB |

---

<a id="lo-trinh"></a>

## 7. Lộ trình T01–T16 theo phân hệ

File đích mới là đề xuất. Mỗi công việc có thể kiểm tra độc lập. Trước khi đổi hành vi, thêm test tái hiện lỗi và xác nhận nguyên nhân. Với refactor giữ hành vi, chạy cùng test trước và sau. Chỉ đánh dấu hoàn thành khi có bằng chứng theo mục 8. Tách commit theo công việc khi triển khai.

| Giai đoạn | Mã | Phân hệ thực hiện | Điều kiện chuyển bước |
|---|---|---|---|
| 0 · Phạm vi và kiểm thử | T01–T02 | Tài liệu chung và [Frontend](#viec-fe) *(đã xong)* | Có mốc hồi quy của build hiện tại |
| 1 · Lõi GIS và cứu hộ | T03–T05 | Frontend *(đã xong, chốt tại FE-F03)* | Core độc lập, tương thích v1 và đa CRS xuyên suốt |
| 2 · Repository | T06–T07 | Frontend *(đã xong, chốt tại FE-F05)* | Local và Drill qua cùng hợp đồng, chặn polling khi offline |
| 3 · Lưu trữ cục bộ | T08–T09 | Frontend *(đã xong, chốt tại FE-F01/F02/F04/F05)* | IndexedDB là nguồn chính duy nhất, Outbox khóa phiên/lease |
| 4 · UI và bản đồ | T10–T12 | Frontend *(đã xong, chốt tại FE-F06)* | Demo chạy độc lập, Map Engine không rò phụ thuộc |
| 4b · Ổn định Frontend | FE-F01–FE-F07 | Frontend *(đã xong & nghiệm thu cục bộ; chờ xác nhận Linux)* | Khắc phục toàn bộ P0/P1/P2 và đạt nghiệm thu regression tests trước T13 |
| 4c · Chuẩn hóa CI/CD | T12.6 | Hạ tầng kiểm thử (`scripts/ci*.py`, `.github/`) | Runner chung Windows/Linux, sharding E2E, `nightly.yml` và `quality-gate` nghiêm ngặt |
| 5 · Backend & lưu trữ tự chủ | T13–T14 | [DB](#viec-db), [Backend](#viec-be), [Frontend](#viec-fe) *(Chặng 1 đã xong & nghiệm thu cục bộ)* | Chặng 1 (SQLite/Disk + API Client) đạt toàn bộ kiểm thử liên phân hệ & Chromium E2E; Chặng 2 (PostGIS/S3) chuyển sang đợt nâng cấp T16/Stage 2 |
| 6 · Mở rộng có điều kiện | T15–T16 | Cả ba phân hệ | Có số đo, kiểm tra thực địa và kết quả đối soát gói xuất |

- [x] **T01 — Đồng bộ tài liệu kiến trúc.** Cập nhật `docs/architecture/architecture-blueprint.md` và [thiết kế nền tảng tự chủ](../superpowers/specs/2026-12-27-self-contained-platform-design.md) với kiến trúc monorepo tự chủ, sơ đồ 2 chặng lưu trữ, ERD, lộ trình và tiêu chí. Kiểm tra liên kết nội bộ và render cả năm khối Mermaid. Phạm vi hoàn thành chỉ là tài liệu.

<a id="nghiem-thu"></a>

### Nghiệm thu tích hợp T13–T16

Các hạng mục sau triển khai trực tiếp trong repo này (`services/api/`, `DEM_to_3D/viewer/src/repositories/api/`, `pipelines/`) sau khi Frontend T02–T12 đã hoàn tất. Giữ bản demo Vercel, gói offline và `--drill` hoạt động độc lập. Thống nhất hợp đồng trước, kiểm DB và Backend trên cùng schema (Chặng 1 trên SQLite 3.45 + đĩa cục bộ ngay trên máy; Chặng 2 trên PostgreSQL/PostGIS + S3/MinIO), rồi kiểm client với API thật. Chỉ đánh dấu mốc chung khi cả ba phần việc cùng mã đã đạt. Ví dụ, T14 cần đủ FE-T14, BE-T14 và DB-T14.

- [x] **T13 — API, phân quyền và lưu trữ (Chặng 1 SQLite + ổ đĩa).** Triển khai ERD mục 5 trên `migrations/sqlite/` qua `storage/base.py`, endpoint mục 6, kiểm quyền theo sự kiện, kiểm media (URL ký HMAC cục bộ), snapshot và public summary. Chạy integration test trên SQLite thật. Thử đọc chéo sự kiện, URL hết hạn, sai checksum, gửi lại, công bố GIS nguyên tử và tái dựng revision cũ. Không đưa vào vận hành điều phối ở T13. *(Adapter PostgreSQL/PostGIS/RLS + S3/MinIO tái sử dụng cùng contract test ở đợt nâng cấp Chặng 2).*
- [x] **T14 — Điều phối và realtime.** Thực thi mục 4 trên hai kết nối DB độc lập. Hai người giao cùng đội chỉ một giao dịch thành công. Thử đổi nguy cơ khi giao, phương án dự phòng hết an toàn, nhận và thu hồi đồng thời, timeout sau commit, rollback, mất GPS, chặn chiều về, phát lại sự kiện trùng và kết nối lại từ cursor SSE/WS. Xác minh cả phản hồi HTTP, dữ liệu đã commit và thông báo đúng đối tượng.

**Biên bản nghiệm thu Chặng 1 (T13–T14, 2026-12-28, cập nhật đợt sửa cuối 2026-12-29 · Windows, Python 3.12.4, Node v24.19.0, npm 11.17.0, nền commit `8d257d9`, các bản sửa tích hợp `c76b279`, `6625e15`, `bea9a1a` & `bb28138`):**
- `pytest services/api/tests -v`: `68 passed, 1 skipped` (symlink escape skipped trên Windows; +3 ca hồi quy cho `terrainMetrics` theo từng chặng địa hình, giới hạn độ dài mật khẩu trong `login()` và `allow_credentials=False` khi `DEAR_CORS_ORIGINS=*`).
- `npm --prefix DEM_to_3D/viewer run format:check` · `lint` (`0 errors, 55 warnings ≤ 60`) · `typecheck` · `typecheck:core`: đạt `exit 0`.
- `npm --prefix DEM_to_3D/viewer test`: `171 passed (171)` tệp, `954 passed (954)` bài test (gồm 9 bài test hồi quy qua hai đợt sửa: `apiAssetHeaders` origin check, dọn dẹp SSE `signalsStore`, lọc `403` theo vai trò chỉ `resident`, phân biệt `queued` vs `failed`/`refused` trong `useDrillSignals.send()`, round-trip `terrainMetrics` 6 khóa, `apiSubmitStatusMessage`, từ chối sửa/xóa tại chỗ trong `opsRepo.work().update()`, `resolveBootFallback` giữ chế độ `api` khi có `VITE_DEAR_API_BASE`, và bỏ qua `GET /gis-layers` đối với `resident`/`rescue_team`).
- `npm --prefix DEM_to_3D/viewer run test:api`: `5 tests OK`; `python -m unittest discover -s DEM_to_3D/viewer/scripts -p "test_*.py"`: `39 tests OK`.
- `npm --prefix DEM_to_3D/viewer run build`: đạt (`112 verified assets`, Vite build sạch).
- `python DEM_to_3D/viewer/scripts/check_api_integration.py`: đạt đủ `7/7` tiêu chí đa trình duyệt (`0` `pageerror`, không rơi về `localStorage`):
  - *Qua điều khiển UI Chromium:* Public Alerts (không có `.demo-role-options`/nút demo, ẩn PII/tọa độ SOS/media URL), đăng nhập Coordinator (`ApiSignIn`), xem ảnh đã xác minh qua URL ký HMAC và duyệt `checked`, trạng thái sau reload; Resident tự đăng ký, nhập mã mời, upload ảnh PNG 3 bước `presign → PUT → complete`, gửi báo cáo nguy cơ và SOS; Rescue Team đăng nhập và hoàn tất toàn bộ vòng đời lệnh qua SSE trực tuyến (`pending → accepted → en_route → suspended → resumed → returning → arrived (busy) → completed`).
  - *Qua HTTP có xác thực dùng token phiên trình duyệt:* các thao tác ghi phía Coordinator (`POST /invites`, `POST /gis-publications`, `POST /dispatch-orders`, `POST /road-assessments`, `POST /resume`, và đua đồng thời hai phiên Coordinator `[201, 409 team_busy]`).
- Hồi quy giữ nguyên: `check_rescue_drill.py` đạt (`FE-F05` offline guard đạt); `package_workspace.py` (`241 files`) + `check_offline_package.py` đạt.
- *Lưu ý còn lại (không chặn Chặng 1):* tài nguyên phụ trợ tùy chọn (`imagery.json`, `che_tao_v2_tex.image.png`, `field-photos/*.thumb.webp`) chưa đính kèm `Authorization` trong chế độ `api`; Chặng 2 (PostgreSQL/PostGIS/RLS + S3/MinIO) và xác nhận CI Linux (FE-F07) tiếp tục theo lộ trình.

**Giai đoạn 6** chỉ bắt đầu sau khi T14 đạt.

- [ ] **T15 — Telemetry và dữ liệu EO.** Đo tốc độ ghi, thời gian truy vấn, độ trễ phát sự kiện, dung lượng và thời hạn giữ GPS. Đánh giá TimescaleDB và Redis theo số đo. Thử COG/TiTiler với raster tham chiếu, kiểm CRS, NoData, giá trị pixel, phạm vi và nguồn ảnh. Ghi quyết định triển khai cho từng dịch vụ.
- [ ] **T16 — Mobile và trạm dã chiến.** Kiểm bằng QGIS, thử mất sóng, khởi động lại, đồng bộ trùng, thay đổi quyền và xác nhận không phát lệnh ngoại tuyến. Nghiệm thu dữ liệu, tuyến và khả năng sử dụng thực địa riêng với người phụ trách nghiệp vụ.

<a id="kiem-chung"></a>

## 8. Kiểm chứng và bàn giao

### Frontend và bản demo

Tại gốc repo, chạy bộ kiểm thử thống nhất khớp hoàn toàn với [workflow web](../../.github/workflows/dear-web.yml) và [scripts/ci_suites.json](../../scripts/ci_suites.json) (đầu ra lưu trong `artifacts/` đã được `.gitignore`):

```powershell
python scripts/ci.py validate-suites
python -m unittest discover -s scripts/tests -p "test_*.py"
python scripts/ci.py frontend --mode pr
python scripts/ci.py terrain-tools --mode pr
python scripts/ci.py build
python scripts/ci.py e2e --mode pr --shard rescue
python scripts/ci.py e2e --mode pr --shard vite
python scripts/ci.py e2e --mode pr --shard drill-offline
```

Hoặc chạy trực tiếp từng lệnh tại `DEM_to_3D/viewer` với Node 22, Python và Playwright:

```powershell
node --version
npm ci
npm run lint
npm run format:check
npm run typecheck
npm run typecheck:core
npm test
npm run test:api
python -m unittest discover -s scripts -p "test_*.py"
npm run build
python scripts/check_rescue_drill.py
```

Bài Drill tự mở server localhost dùng bản build vừa tạo. Để chạy các bài web tĩnh, mở một terminal trong viewer và chạy `python -m http.server 5213 --bind 127.0.0.1 --directory dist`. Trong terminal thứ hai chạy các lệnh sau với cùng thư mục làm việc.

```powershell
python scripts/check_gis_draft_publish.py --url http://127.0.0.1:5213
python scripts/check_households.py --url http://127.0.0.1:5213
python scripts/check_route_logic.py --url http://127.0.0.1:5213
python scripts/check_rescue_dispatch.py --url http://127.0.0.1:5213
python scripts/check_map_layer_order.py --url http://127.0.0.1:5213
python scripts/check_overview_navigation.py --url http://127.0.0.1:5213
```

- Kiểm gói bàn giao theo [hướng dẫn offline](../operations/offline.md), chặn Internet và kiểm cả prepared/API theo [hợp đồng dữ liệu](data-contract.md). Không hạ ngưỡng hoặc bỏ bài kiểm tra để làm xanh CI.

### Backend và Database

- **Backend (`services/api/`)** — Chạy `pytest services/api/tests` kiểm OpenAPI, đăng nhập/JWT, phân quyền theo sự kiện, HTTP 409, gửi lại theo `idempotencyKey`, upload/xác minh SHA-256 media, kết nối SSE/WebSocket sau gián đoạn và nội dung `public-summary` ẩn PII. Đối chiếu phản hồi với sự kiện thực sự được phát.
- **Database (`services/api/storage/` & `migrations/`)** — Chặng 1 chạy bộ kiểm thử migration, quyền đọc/ghi, hai kết nối đồng thời (`uq_team_occupied`), tính nguyên tử của `outbox_events` và sao lưu/khôi phục trên SQLite 3.45 thật. Chặng 2 chạy lại cùng bộ contract & concurrency test trên PostgreSQL/PostGIS + RLS + S3/MinIO cùng kiểm thử di chuyển dữ liệu từ Chặng 1. Đối chiếu từng revision với kho tệp.
- **Tích hợp** — Dùng chung ID yêu cầu, ID sự kiện và revision để đối chiếu trạng thái UI (`DEM_to_3D/viewer/` ở chế độ `api`), phản hồi API, bản ghi DB và sự kiện realtime. Chạy cả đường thành công, xung đột và gián đoạn kết nối.

### Ghi nhận kết quả

- Lưu revision, lệnh, môi trường, kết quả, phần bỏ qua và lỗi còn mở cùng PR hoặc CI. Kiểm thử mock, Drill, backend thật và nghiệm thu nghiệp vụ là bốn loại bằng chứng riêng.
- Khi hồi quy, dừng chuyển giai đoạn, phục hồi adapter hoặc bản build tương thích và đối soát dữ liệu theo [quy trình chuyển kho](#kho-cuc-bo) hoặc phương án phục hồi DB tương ứng. Không đổi kết nối sản phẩm sang kho demo. Chỉ tiếp tục sau khi chạy lại ca lỗi và nhóm hồi quy liên quan.
