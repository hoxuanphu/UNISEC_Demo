# Thiết kế nền tảng tự chủ (Self-Contained Monorepo) cho DEAR

Ngày lập: 2026-12-27 · Trạng thái: Đã triển khai và nghiệm thu Chặng 1 (T13–T14, SQLite + Disk + API Client); Chặng 2 (PostGIS + S3) giữ cho đợt nâng cấp tiếp theo  
Tham chiếu chính: [Kiến trúc ba phân hệ](../../architecture/architecture-blueprint.md)

## 1. Mục đích và bối cảnh (Intent & Why)

Tài liệu trước đây giả định phần Frontend demo (`DEM_to_3D/viewer/`) sẽ bàn giao giai đoạn T13–T16 sang một kho mã ngoài tên `vsp-eo-platform`. Trên thực tế, kho ngoài này không tồn tại trên máy phát triển và không phục vụ quy trình hiện tại.

Thiết kế này **loại bỏ hoàn toàn phụ thuộc vào `vsp-eo-platform`** và chuyển toàn bộ lộ trình Backend, Lưu trữ dữ liệu và tích hợp Client về **ngay trong repo hiện tại (`UNISEC_Demo_refactor`)** theo mô hình **2 chặng liền mạch trên cùng một hợp đồng API**:

1. **Chặng 1 — Đa người dùng cục bộ ngay trên máy này (Zero-DB-Friction):** Khởi chạy bằng một lệnh Python/FastAPI trên máy hiện có, không cần Docker hay cài đặt PostgreSQL/MinIO phức tạp; phục vụ nhiều người dùng/thiết bị đồng thời (nhiều tab hoặc nhiều máy trong mạng nội bộ) với dữ liệu bền vững trên ổ đĩa, upload ảnh/voice thật, đăng nhập/phân quyền theo sự kiện, chống xung đột điều phối (HTTP 409) và đồng bộ realtime.
2. **Chặng 2 — Vận hành thực tế nhiều máy / nhiều người dùng:** Chuyển sang máy chủ thực tế dùng **PostgreSQL/PostGIS + S3/MinIO** ngay trong cùng repo bằng cấu hình môi trường (`DEAR_STORAGE_BACKEND=postgres`, `DEAR_MEDIA_BACKEND=s3`), giữ nguyên 100% REST API, quy tắc nghiệp vụ, cơ chế xác thực/RBAC và mã Frontend `DEM_to_3D/viewer/src/repositories/api/`.

---

## 2. Mục tiêu, ngoài phạm vi và điều cấm (Goals, Non-Goals, Anti-Goals)

### Mục tiêu (Goals)
- **Một repo tự chủ hoàn chỉnh:** Giữ nguyên web frontend tại `DEM_to_3D/viewer/` (đã hoàn thành giai đoạn Frontend T02–T12), bổ sung Backend `services/api/` (FastAPI + Storage Adapter 2 chặng) và giữ chỗ `pipelines/` cho worker EO/DEM (T15+).
- **Giữ nguyên 100% năng lực demo/offline hiện có:** Không làm hỏng CI (`.github/workflows/dear-web.yml`), triển khai tĩnh trên Vercel (`Root Directory: DEM_to_3D/viewer`, `dataSource: "prepared"`), gói offline portable (`package_workspace.py`), hay chế độ diễn tập localhost (`scripts/serve_workspace.py --drill`).
- **Tính nhất quán nghiệp vụ giữa Chặng 1 và Chặng 2:** Mọi bất biến an toàn cứu hộ (tối đa 1 lệnh chiếm đội `uq_team_occupied`, khóa lạc quan `hazard_revision` + `version`, chống gửi trùng `idempotency_records`, giao dịch nguyên tử với `outbox_events`, tách biệt dữ liệu công khai ẩn PII và media riêng tư) phải được thực thi nhất quán ở cả SQLite (Chặng 1) và PostgreSQL/PostGIS (Chặng 2).
- **Xóa sạch tham chiếu gãy:** Toàn bộ tài liệu và skill trong repo chỉ dẫn tới tài liệu thực có trong repo này.

### Ngoài phạm vi ở Chặng 1 (Non-Goals)
- Không yêu cầu cài Docker, PostgreSQL, PostGIS, Redis, MinIO, TiTiler hay Martin để chạy và kiểm thử Chặng 1.
- Không triển khai ứng dụng di động (`apps/mobile/`, T16) hay pipeline xử lý ảnh vệ tinh tự động (T15) trước khi T13–T14 đạt nghiệm thu tích hợp.
- Không gộp Backend FastAPI vào dự án triển khai tĩnh Vercel của bản demo.
- Không gỡ bỏ hoặc thay đổi hành vi của `scripts/serve_workspace.py` (vẫn phục vụ snapshot chỉ đọc và diễn tập RAM cục bộ).

### Điều cấm (Anti-Goals — thất bại dù chạy được)
- **Không nâng cấp tạm `serve_workspace.py` (stdlib HTTP) thành backend vận hành** dẫn đến phải đập đi viết lại ở Chặng 2.
- **Không cho phép rò rỉ lối tắt cục bộ vào API/Frontend:** Không lưu ảnh/voice dạng Base64 trong dòng DB; không bỏ qua `idempotencyKey` hay `expectedHazardRevision`; không trả PII/tọa độ SOS chính xác ở endpoint công khai; không dùng bộ chọn vai trò demo để vượt qua xác thực trong chế độ API.
- **Không phá quy tắc Fail-Closed:** Khi chạy chế độ `api`, mất kết nối mạng hoặc nhận `409 Conflict` tuyệt đối không tự rơi về kho `local` hoặc ghi lệnh điều phối/duyệt vào bộ nhớ trình duyệt.
- **Không commit dữ liệu runtime:** Thư mục dữ liệu vận hành cục bộ `data/` (SQLite `.db`, `-wal`, `-shm`, tệp media người dùng tải lên) phải nằm trong `.gitignore`.

---

## 3. Ràng buộc kỹ thuật (Constraints)

- **Môi trường phát triển đã xác minh trên máy:** Python 3.12+, SQLite 3.45+ (hỗ trợ WAL, `FOREIGN KEYS`, `BEGIN IMMEDIATE`, partial unique index `WHERE ...`), FastAPI, Uvicorn, Pydantic v2, SSE/WebSocket; Frontend dùng Node 22 (`.nvmrc`), Vite, React 18, TypeScript strict.
- **Hệ tọa độ và kiểm tra không gian:** API, GeoJSON và lưu trữ hình học dùng **WGS84 (`SRID 4326`, thứ tự `[lon, lat]`)**. Phép đo chiều dài/diện tích, cắt tuyến và kiểm tra vùng cấm thực hiện trên hệ tọa độ phẳng theo mét khai báo tại `incidents.default_crs` (ví dụ `EPSG:32648`, `EPSG:32649`), không tính khoảng cách bằng Web Mercator.
- **Tệp nhị phân tách khỏi DB:** Ảnh hiện trường, thumbnail và ghi âm luôn đi theo quy trình 3 bước (`presign` → `PUT` nhị phân → `complete` kiểm tra kích thước & SHA-256). Chỉ dữ liệu đã xác minh (`verified`) mới được phép gắn vào báo cáo và cấp URL tải có thời hạn.
- **Tương thích hợp đồng Frontend T06:** Mọi adapter `DEM_to_3D/viewer/src/repositories/api/` phải bám sát các interface hiện hữu trong `DEM_to_3D/viewer/src/repositories/contracts/` và giữ tách biệt rõ giữa `QueuedMutationResult` (báo cáo/SOS/media qua outbox offline) với `SaveResult` (điều phối, duyệt, công bố phải trực tuyến fail-closed).

---

## 4. Các phương án đã cân nhắc (Approaches)

| Phương án | Mô tả ngắn | Đánh đổi (Trade-offs) | Kết luận |
|---|---|---|---|
| **Phương án 1: Monorepo tự chủ + FastAPI + Storage Adapter 2 chặng (`SQLite+Disk` → `PostGIS+S3`)** | Giữ `DEM_to_3D/viewer/`, thêm `services/api/` dùng FastAPI với lớp `storage/` có thể hoán đổi SQLite+Disk (Chặng 1) sang PostgreSQL/PostGIS+S3 (Chặng 2) qua biến môi trường. | Cần duy trì giao diện `storage/base.py` và 2 thư mục migration (`sqlite/`, `postgres/`), đồng thời chạy bộ contract test chung cho cả 2 backend. | **ĐƯỢC CHỌN.** Đáp ứng cả nhu cầu chạy đa người dùng ngay trên máy (1 lệnh, không Docker) lẫn đường nâng cấp lên server + PostGIS/S3 thật mà không sửa REST API hay Frontend. |
| **Phương án 2: Mở rộng `scripts/serve_workspace.py` (Python stdlib + SQLite)** | Viết thêm endpoint ghi và SQLite trực tiếp vào script demo hiện có. | Nhanh nhất trong ngày đầu, nhưng `http.server` đơn luồng, không có ASGI/SSE/WS chuẩn, không OpenAPI/Pydantic, không đường nâng cấp sang PostgreSQL/S3 — buộc phải viết lại toàn bộ ở Chặng 2. | **Loại.** Trái yêu cầu vận hành thực tế lâu dài trong repo này. |
| **Phương án 3: Dựng sẵn Docker Compose với PostgreSQL/PostGIS + MinIO + TiTiler từ đầu** | Dùng thẳng hạ tầng sản phẩm ngay ngày đầu. | Đòi hỏi cài/chạy Docker Desktop, quản lý container/volume/port ngay trên máy cá nhân khi chưa cần DB phức tạp. | **Loại.** Nặng nề cho Chặng 1; phần PostGIS/MinIO sẽ kích hoạt ở Chặng 2 khi cần vận hành thật. |

---

## 5. Kiến trúc và các quyết định thiết kế

### 5.1 Phạm vi phân kỳ: Chặng 1 (T13–T14) và Chặng 2 (Chuyển lên vận hành thực tế)

Để giữ đúng mục tiêu *"có ngay hệ thống nhiều người dùng trên máy này, chưa cần DB phức tạp vội"* và vẫn đảm bảo đường nâng cấp sạch sang vận hành thực tế, kế hoạch triển khai được tách thành hai đợt rõ ràng trên cùng một hợp đồng `services/api/storage/base.py`:

- **Đợt Chặng 1 (T13–T14 — triển khai ngay sau khi duyệt thiết kế):** Triển khai đầy đủ `services/api/` với `storage/base.py`, `storage/sqlite/` (SQLite 3.45 WAL + `BEGIN IMMEDIATE` + `uq_team_occupied`), `storage/media_local.py`, `migrations/sqlite/`, bộ contract & concurrency test độc lập DB, cùng adapter Frontend `DEM_to_3D/viewer/src/repositories/api/` (FE-T13, FE-T14). Toàn bộ kiểm chứng chạy trực tiếp trên máy hiện tại, không cần Docker/PostgreSQL/MinIO.
- **Đợt Chặng 2 (Nâng cấp hạ tầng vận hành — tách riêng sau khi Chặng 1 ổn định):** Triển khai `storage/postgres/` (PostGIS + GiST + RLS), `storage/media_s3.py` (S3/MinIO), `migrations/postgres/`, lệnh chuyển dữ liệu `cli migrate-storage`, và chạy lại cùng bộ contract & concurrency test với container PostgreSQL/PostGIS + MinIO trong CI — không cần sửa REST API hay Frontend.

### 5.2 Cấu trúc thư mục trong repo (`UNISEC_Demo_refactor`)

```text
UNISEC_Demo_refactor/
├── DEM_to_3D/
│   ├── viewer/                          # Web Frontend (giữ nguyên cho CI, Vercel, offline, --drill)
│   │   └── src/repositories/
│   │       ├── contracts/               # Hợp đồng T06 (đã có)
│   │       ├── local/                   # Demo Vercel & Offline IDB (đã có)
│   │       ├── drill/                   # Diễn tập localhost RAM (đã có)
│   │       └── api/                     # [FE-T13..T15] Adapter REST + SSE/WS kết nối services/api
│   └── tools/                           # Công cụ xử lý DEM/EO hiện có
├── services/
│   └── api/                             # [BE/DB-T13..T16] Backend FastAPI tự chủ
│       ├── app.py                       # FastAPI factory, CORS, health, tùy chọn phục vụ static dist
│       ├── config.py                    # Đọc cấu hình từ biến môi trường (Chặng 1 / Chặng 2)
│       ├── cli.py                       # Seed sự kiện/tài khoản, migrate, xuất/nhập dữ liệu giữa 2 chặng
│       ├── auth/                        # Xác thực JWT, hash mật khẩu, RBAC theo sự kiện & đội
│       ├── routers/                     # REST /api/v1/*, SSE /events, WS /telemetry
│       ├── services/                    # Nghiệp vụ & giao dịch: incidents, reports, media, gis, dispatch, hazards, outbox, telemetry, export
│       ├── storage/
│       │   ├── base.py                  # Protocol/Interface kho dữ liệu & kho tệp
│       │   ├── sqlite/                  # Chặng 1: SQLite 3.45 WAL + BEGIN IMMEDIATE + uq_team_occupied
│       │   ├── postgres/                # Chặng 2: PostgreSQL/PostGIS + GiST + RLS
│       │   ├── media_local.py           # Chặng 1: Lưu đĩa data/media/ + URL ký HMAC có thời hạn
│       │   └── media_s3.py              # Chặng 2: S3 / MinIO Presigned PUT/GET URL
│       ├── migrations/
│       │   ├── sqlite/                  # SQL migration Chặng 1
│       │   └── postgres/                # SQL migration Chặng 2 (PostGIS + RLS)
│       └── tests/                       # Unit, contract, concurrency (2 kết nối song song) & RBAC tests
├── pipelines/                           # [T15+] Worker xử lý ảnh EO/DEM/media (tái sử dụng DEM_to_3D/tools/)
├── data/                                # (.gitignore) Dữ liệu runtime Chặng 1: dear.sqlite + media/
└── docs/                                # Tài liệu kiến trúc, sản phẩm, vận hành và specs
```

### 5.3 Ma trận tương đương Chặng 1 (SQLite + Ổ đĩa) và Chặng 2 (PostGIS + S3)

Mọi dịch vụ trong `services/api/services/` và mọi mã Frontend trong `DEM_to_3D/viewer/src/repositories/api/` chỉ làm việc qua hợp đồng chung, không rẽ nhánh theo loại DB.

| Bất biến / Chức năng | Chặng 1 — Local Multi-User (Hiện tại) | Chặng 2 — Production (Tương lai) |
|---|---|---|
| **Cơ sở dữ liệu** | SQLite 3.45 (`PRAGMA journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`) tại `data/dear.sqlite` | PostgreSQL 16/17 + PostGIS qua `DEAR_DATABASE_URL` |
| **Khóa 1 lệnh chiếm đội (`uq_team_occupied`)** | Partial unique index trên `dispatch_orders(team_id) WHERE status IN ('active','suspended','returning','recalling')` + giao dịch `BEGIN IMMEDIATE` | Cùng partial unique index + khóa hàng `SELECT ... FOR UPDATE` theo thứ tự cố định `incident → team → order` |
| **Chống tuyến cũ & ghi đè** | Kiểm `expected_hazard_revision` và `ifVersion` trong transaction; trả `409 Conflict` | Giống hệt Chặng 1 |
| **Chống gửi trùng (`idempotency`)** | Bảng `idempotency_records(incident_id, actor_id, operation, request_key)` so sánh SHA-256 payload | Giống hệt Chặng 1 |
| **Hình học & kiểm tra CRS** | Lưu WGS84 GeoJSON + hộp bao `(min_lon, min_lat, max_lon, max_lat)` để lọc nhanh; kiểm tra hình học/cắt tuyến trong Python theo `incidents.default_crs` | Cột PostGIS `geometry(..., 4326)` + chỉ mục GiST + `ST_Transform` theo `incidents.default_crs` |
| **Lưu tệp ảnh & ghi âm** | `media_local.py`: lưu ở `data/media/{private,geo}/`, cấp URL ký HMAC-SHA256 có hạn trỏ về `/api/v1/media/{upload,download}/{token}`; xác minh kích thước + SHA-256 ở `/complete` | `media_s3.py`: cấp Presigned PUT/GET URL trỏ thẳng bucket `private-media` / `geospatial-assets` (MinIO/S3/R2); xác minh ở `/complete` |
| **Realtime & Outbox** | Bảng `outbox_events` ghi trong cùng transaction; phát sự kiện sau commit qua SSE (`/api/v1/incidents/{id}/events?afterCursor=...`) và bộ phát trong tiến trình (hỗ trợ nối lại từ cursor) | Cùng bảng `outbox_events` + SSE/WebSocket; bổ sung PG `LISTEN/NOTIFY` hoặc Redis Pub/Sub khi chạy nhiều tiến trình API |
| **Xác thực & Phân quyền** | JWT Bearer + kiểm quyền theo `incident_memberships`, `role_permissions`, thành viên đội và chủ sở hữu tại tầng API | Giống Chặng 1 **cộng thêm** PostgreSQL Row-Level Security (RLS) ở tầng DB |
| **Trang công khai ẩn PII** | `GET /api/v1/incidents/{id}/public-summary` chỉ đọc số đếm/tọa độ làm tròn đã kiểm duyệt | Giống hệt Chặng 1 |

### 5.4 Các quyết định nghiệp vụ & vận hành đã chốt cùng chủ sản phẩm

Các quyết định sau được chốt trực tiếp cho quá trình triển khai T13–T14:

1. **Kết nối nhiều thiết bị trong mạng nội bộ Chặng 1 (HTTPS cục bộ + `localhost`):**
   - Hỗ trợ chạy đồng thời trên `localhost` (mặc định là Secure Context của trình duyệt) và **HTTPS cục bộ** (cấp chứng chỉ tự sinh/`mkcert` qua biến môi trường `DEAR_TLS_CERTFILE`, `DEAR_TLS_KEYFILE` và script tạo cert cục bộ trong `services/api/`) kèm tùy chọn `DEAR_SERVE_STATIC=true` phục vụ trực tiếp `DEM_to_3D/viewer/dist/` trên cùng origin.
   - Nhờ đó điện thoại và laptop khác trong cùng Wi-Fi truy cập `https://<IP-may-chu>:8443` vẫn giữ đầy đủ Secure Context của trình duyệt (`crypto.subtle` SHA-256, `crypto.randomUUID`, GPS trực tiếp, camera và micro ghi âm) chỉ sau 1 lần tin cậy chứng chỉ cục bộ, không phải hạ cấp hay viết fallback cắt bớt chức năng thực địa.
2. **Chính sách tạm dừng lệnh cứu hộ khi có tin nguy cơ mới (T14):**
   - Báo cáo nguy cơ **chưa duyệt** từ người dân (`suspected-landslide`, `road-damage`, `water`) lập tức ghi nhận vào `field_submissions` và phát sự kiện cảnh báo kiểm tra tuyến nổi bật tới điều phối viên qua SSE (`submission.created` kèm đánh dấu ảnh hưởng tuyến tiềm năng), **không** tự động dừng các đội đang di chuyển để tránh gián đoạn do tin báo chưa kiểm chứng.
   - Chỉ tự động tăng `incidents.hazard_revision` và đánh dấu `suspended` cho các `dispatch_orders` bị ảnh hưởng trong cùng giao dịch khi **điều phối viên xác nhận đánh giá đường / khoanh vùng sạt lở đã duyệt**, hoặc khi điều phối viên bấm **tạm dừng / thu hồi khẩn cấp** trực tiếp trên lệnh.
3. **Mô hình cấp tài khoản và tham gia sự kiện ở chế độ API (T13):**
   - **Đội ngũ vận hành (`coordinator`, `rescue_team`, `rs_reviewer`, `admin`):** Được cấp tài khoản, gán vào đội (`team_members`) và sự kiện (`incident_memberships`) chặt chẽ qua `services/api/cli.py` (seed/quản trị cục bộ) và bộ endpoint quản trị (`POST /api/v1/admin/users`, quản lý thành viên sự kiện/đội chỉ dành cho `admin`).
   - **Người dân (`resident`):** Được phép tự đăng ký tài khoản (`POST /api/v1/auth/register`) và tham gia sự kiện bằng **mã mời / mã QR của sự kiện** (`POST /api/v1/incidents/join` dùng mã mời có thời hạn / có thể thu hồi do `coordinator`/`admin` tạo, tự cấp vai trò `resident` trong `incident_memberships`). Bộ chọn vai trò demo vẫn bị vô hiệu hóa hoàn toàn ở chế độ `api`.

### 5.5 Các quyết định kỹ thuật mặc định (đề xuất của thiết kế — mời kiểm tra khi duyệt)

Các điểm sau được thiết kế chốt sẵn theo kiến trúc hiện có của repo và `architecture-blueprint.md` để giai đoạn lập kế hoạch không phải đoán mò:

1. **Mở rộng hợp đồng Frontend & nối lại shell cho chế độ `api` (Đề xuất):**
   - Trong `DEM_to_3D/viewer/src/repositories/contracts/`, giữ tương thích ngược 100% với adapter `local/` và `drill/`, đồng thời **bổ sung mở rộng (additive)** cho `api` mode: phiên bản v2 của `DispatchOrder` đủ 8 `phase`, 7 `status`, `version`, `hazardRevision`, nhiều `teamId`; các phương thức ngữ nghĩa cho duyệt báo cáo, công bố GIS/revision, danh sách sự kiện và phiên đăng nhập.
   - Đấu nối lại các hook/shell tiêu thụ (`useGeometrySession`, `GisEditSession`, `features/field-reports/`, `useRescueDispatch`, `RescueTeamShell`, `RepositoryProvider`, thêm luồng đăng nhập & chọn sự kiện) đi qua `WorkspaceRepositories` khi chạy ở chế độ `api`, đồng thời mở rộng định tuyến vai trò cho đủ 5 vai trò (`resident`, `rescue_team`, `coordinator`, `rs_reviewer`, `admin`). Các chế độ `local` và `drill` không bị đổi hành vi.
2. **Hợp đồng tọa độ cho `/workspace` và cấp phát tài sản địa hình theo sự kiện (Đề xuất):**
   - Giữ `GET /api/v1/incidents/{id}/workspace` trả về đúng cấu trúc `IncidentPacket` có tọa độ phẳng `{x, y}` theo `incidents.default_crs` để đi qua bộ kiểm tra Ajv nghiêm ngặt (`validateIncidentPacket`) và giữ nguyên lõi tính tuyến/2D/3D mà không đổi hệ tọa độ lặp lại. Thông tin phiên bản (`hazardRevision`, `defaultCrs`, `datasetVersion`, danh sách sự kiện) đọc qua `GET /api/v1/incidents` và `GET /api/v1/incidents/{id}/revisions`.
   - Toàn bộ các endpoint CRUD/nghiệp vụ mới của T13–T14 (`submissions`, `landslides`, `gis-layers`, `saved-routes`, `dispatch-orders`, `public-summary`) trao đổi bằng **WGS84 GeoJSON (`[lon, lat]`)**. Khi công bố revision mới, Backend chiếu từ WGS84 sang `default_crs` để kết xuất snapshot `IncidentPacket` bất biến.
   - Ở Chặng 1, `services/api/` phục vụ tài sản sự kiện (`manifest.json`, `local-network.json`, `.glb`, `.grid.bin`, `.terrain.json`, `imagery.json`, `resident-presence.json`) qua endpoint cùng origin `/api/v1/incidents/{id}/assets/...` (được `cli seed` sao chép/liên kết từ gói prepared `che-tao` vào `data/media/geo/`). `scenarioManifest.ts` cho phép tiền tố `/api/v1/incidents/.../assets/...` chỉ khi ở chế độ `api`, còn chế độ tĩnh `prepared` vẫn khóa chặt `/scenarios/...` và `/terrain/...`.
3. **Kiểm tra an toàn cứu hộ phía server tại T14 (Đề xuất):**
   - Mỗi sự kiện lưu cấu hình ngưỡng an toàn tại `incidents.safety_policy_json` (giá trị mặc định tách rõ khỏi hằng số mô phỏng `55 m` / `30°` của demo).
   - Khi giao lệnh, nhận lệnh hoặc lập tuyến chiều về (T14), `services/api/` tự đọc bộ lưới độ cao `.grid.bin` + `.terrain.json` của revision (bộ đọc nhị phân float32 gọn bằng thư viện chuẩn Python, cache chỉ đọc ngoài khóa ghi `BEGIN IMMEDIATE`) để tự kiểm tra lại độ dốc, NoData, chặng DEM, đoạn đường bị chặn và vùng cấm trên `default_crs` — không tin mù quáng số liệu từ client.
4. **Cơ chế phiên đăng nhập & khởi tạo cục bộ (Đề xuất):**
   - Dùng `POST /api/v1/auth/login` trả Access JWT (ký HS256 với `DEAR_JWT_SECRET`, hết hạn ngắn) và Refresh token; mật khẩu băm bằng `hashlib.scrypt` của thư viện chuẩn Python (không cần biên dịch C-extension trên Windows).
   - Cung cấp lệnh CLI `python -m services.api.cli seed` để nạp dữ liệu sự kiện mẫu (từ gói prepared `che-tao` hiện có trong repo), tạo mã mời sự kiện mẫu và các tài khoản thử nghiệm cục bộ (`coordinator`, `rescue_team`, `resident`, `rs_reviewer`, `admin`) với mật khẩu cấu hình qua biến môi trường hoặc sinh ngẫu nhiên khi chạy local — tuyệt đối không tạo tài khoản mặc định khi chạy `DEAR_ENV=production`.
   - Trong chế độ `api`, bộ chọn vai trò demo (`demo` identity switcher) bị vô hiệu hóa; mọi yêu cầu đều dựa trên phiên đăng nhập thật từ server.
5. **Cách bật chế độ API trên Frontend mà không ảnh hưởng Vercel/Offline (Đề xuất):**
   - Mặc định `workspace-config.json` giữ `dataSource: "prepared"` và `VITE_DEAR_API_BASE` rỗng → bản Vercel và gói offline giữ nguyên 100% hành vi hiện tại.
   - Khi chạy với `services/api`, Frontend nhận `VITE_DEAR_API_BASE` (hoặc `dataSource: "api"` kèm `apiBaseUrl` trong `workspace-config.json`) tại bootstrap trong `RepositoryProvider` để tiêm bộ adapter `src/repositories/api/`. Khi đang dev (`npm run dev`), Vite proxy `/api` và `/ws` về `http://127.0.0.1:8000`.
6. **Quy trình di chuyển dữ liệu Chặng 1 → Chặng 2 (Đề xuất):**
   - Ở đợt nâng cấp Chặng 2, cung cấp lệnh `python -m services.api.cli migrate-storage --from sqlite --to postgres` (kèm kiểm tra SHA-256 cho toàn bộ tệp media sang S3/MinIO) để mọi sự kiện, báo cáo, vùng sạt lở và nhật ký điều phối đã tạo ở Chặng 1 chuyển nguyên vẹn sang Chặng 2 mà không mất ID, revision hay checksum.

---

## 6. Phần để ngỏ cho giai đoạn lập kế hoạch & triển khai (Left to the Builder)

Các chi tiết kỹ thuật dưới đây sẽ được cụ thể hóa trong kế hoạch triển khai (`writing-plans`) cho từng cột mốc T13–T16 mà không cần quay lại thay đổi thiết kế gốc:

- Cấu trúc chi tiết các bảng SQL trong `services/api/migrations/sqlite/001_initial.sql` và `services/api/migrations/postgres/001_initial.sql` (đối chiếu đúng ERD mục 5 của [architecture-blueprint.md](../../architecture/architecture-blueprint.md)).
- Khớp tên trường DTO/JSON giữa Pydantic schema phía `services/api/` và các TypeScript interface trong `DEM_to_3D/viewer/src/repositories/contracts/`.
- Ngưỡng kích thước upload (giữ đồng nhất với giới hạn 8 MB/ảnh, định dạng ảnh/audio trong [geodata-workspace.md](../../product/geodata-workspace.md)), rate-limit cơ bản, thời hạn ký URL media (mặc định đề xuất 5–15 phút) và thời hạn JWT.
- Cấu trúc test tự động (pytest cho unit/concurrency/RBAC trên SQLite ngay ở Chặng 1; mở rộng ma trận CI với PostgreSQL container khi triển khai adapter `postgres/` ở Chặng 2; bổ sung Playwright E2E chạy chế độ `api` thật chống hồi quy toàn luồng).
- Lựa chọn thư viện kiểm tra hình học phía Python (`shapely`/`pyproj` khi cài thêm hoặc bộ kiểm thuần tối thiểu cho Chặng 1 trước khi bật PostGIS ở Chặng 2) — miễn giữ nguyên quy tắc không đo khoảng cách trên Web Mercator và kiểm đúng `default_crs`.
