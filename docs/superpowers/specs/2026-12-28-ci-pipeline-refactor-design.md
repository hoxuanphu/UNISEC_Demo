# Thiết kế refactor quy trình CI/CD và bộ runner kiểm thử chung (T12.6)

Ngày lập: 2026-12-28 · Trạng thái: Đã chốt phương án, sẵn sàng triển khai  
Tham chiếu chính: [Kiến trúc ba phân hệ](../../architecture/architecture-blueprint.md) · [Thiết kế nền tảng tự chủ](2026-12-27-self-contained-platform-design.md) · [Kiểm tra workspace](../../quality/workspace-review.md)

---

## 1. Bối cảnh và mục tiêu

Workflow hiện hành ([.github/workflows/dear-web.yml](../../../.github/workflows/dear-web.yml)) được xây dựng cho giai đoạn demo đầu tiên với 3 job (`terrain-tools`, `validate`, `map-fixtures`):
- Job `validate` chạy tuần tự 44–69 script Playwright (`timeout-minutes: 120`), còn `map-fixtures` phải cài lại Node.js + Playwright và chạy bài xuất MP4 [check_flyover.py](../../../DEM_to_3D/viewer/scripts/check_flyover.py) (từng tốn 823 giây) trên mọi push/PR.
- Một số bài hồi quy quan trọng (như `check_measurement_tools.py` cho đa CRS FE-F03) đang nằm ở nhánh `extended`.
- Chưa có runner chung chạy đồng nhất trên Windows local và Linux GitHub Actions (workflow dùng cú pháp bash `trap`/`&`).
- Có 12 file kiểm thử hiện tồn tại trong repo nhưng chưa nằm trong workflow (10 file `DEM_to_3D/viewer/scripts/check_*.py` và 2 file `DEM_to_3D/tests/test_*.py`).

### Mục tiêu (Goals)
1. **Giữ nguyên cấu trúc thư mục monorepo đã chốt** (`DEM_to_3D/viewer/`, `DEM_to_3D/tools/`, `DEM_to_3D/tests/`, chuẩn bị mở rộng `services/api/` ở T13 và `pipelines/` ở T15). **Bỏ T12.5** (không di chuyển `DEM_to_3D/viewer/` để bảo toàn Vercel, gói offline, `--drill` và đường dẫn tài sản DEM).
2. **Giữ nguyên tên file workflow `.github/workflows/dear-web.yml`** để bảo toàn lịch sử Actions và liên kết tài liệu; bổ sung `.github/workflows/nightly.yml` gọi lại `dear-web.yml` qua `workflow_call`.
3. **Một nguồn sự thật duy nhất (`scripts/ci_suites.json`) + một runner chung (`scripts/ci.py`)** cho Windows local và Linux CI, kiểm soát đầy đủ toàn bộ 96 file kiểm thử (84 `check_*.py` + 12 `DEM_to_3D/tests/test_*.py`) cùng bộ kiểm tra Frontend (`lint`, `format`, `typecheck`, `vitest`, `unittest`, `npm audit`, `build`, `package_workspace`).
4. **Build một lần, dùng chung artifact, song song hóa E2E theo shard** có xét đủ phụ thuộc runtime (`dist/`, `viewer/public` đã chạy `validate_dataset.py --prepare`, `node_modules`/`proj4`, Vite dev server, Drill server, Offline ZIP).
5. **Quality Gate chặt chẽ:** Không hạ ngưỡng `npm audit --audit-level=moderate`; không để `skipped` ngoài dự kiến hoặc thiếu báo cáo shard lọt qua; phân biệt rõ lỗi chức năng, flaky test và lỗi hạ tầng.

### Ngoài phạm vi T12.6 (Non-Goals)
- Không tạo workflow rỗng/stub cho `services/api/`, `pipelines/` hay `release.yml` khi mã nguồn tương ứng chưa tồn tại. Từ T13 sẽ bổ sung 3 job trong cùng workflow: `backend-api` (API + Auth/RBAC), `backend-db` (schema, migration, transaction, concurrency, backup-restore trên SQLite 3.45 và mở rộng matrix PostgreSQL/PostGIS ở Chặng 2), và `integration` (Viewer chế độ `api` + FastAPI thật).
- Không ghi cứng số lượng bài test theo thời điểm vào tài liệu sản phẩm hay điều kiện pass cứng (tổng hợp động từ manifest và JSON report).

---

## 2. Cấu trúc tệp mục tiêu (T12.6)

```text
UNISEC_Demo_refactor/
├── .github/
│   ├── actions/
│   │   ├── setup-node/action.yml
│   │   ├── setup-python/action.yml
│   │   └── setup-playwright/action.yml
│   └── workflows/
│       ├── dear-web.yml          # Điều phối chính (push, pull_request, workflow_dispatch, workflow_call)
│       └── nightly.yml           # Lịch hằng đêm (cron 17 18 * * * UTC = 01:17 GMT+7) gọi dear-web.yml (mode=full)
├── scripts/
│   ├── ci.py                     # CLI điều phối chung (Windows + Linux)
│   ├── ci_manifest.py            # Đọc, kiểm tra tính đầy đủ và lọc danh sách test từ ci_suites.json
│   ├── ci_changes.py             # Phát hiện thay đổi (git diff + fallback fail-safe) và tính required_jobs
│   ├── ci_reporting.py           # Báo cáo JSON từng bài, phân loại lỗi/flaky, Quality Gate và Step Summary
│   ├── ci_suites.json            # Nguồn duy nhất khai báo toàn bộ suite, shard, mode và phụ thuộc runtime
│   └── tests/
│       ├── test_ci_manifest.py   # Kiểm thử validate-suites và chọn kịch bản
│       ├── test_ci.py            # Kiểm thử changes, audit classifier, retry/flaky, server lifecycle, quality-gate
│       └── test_ci_workflows.py  # Kiểm thử cấu trúc YAML của workflow và composite actions
├── artifacts/                    # (.gitignore) reports/, screenshots/, logs/, packages/
└── data/                         # (.gitignore) chuẩn bị sẵn cho T13
```

---

## 3. Luồng thực thi và quy tắc GitHub Actions

```mermaid
flowchart TD
    A[Push / PR / Manual] --> C
    B[Nightly schedule / manual] -->|workflow_call mode=full| C
    C[changes + validate-suites]
    C --> D[frontend-checks]
    C --> E[terrain-tools]
    C --> F[build-package]
    C --> G[e2e-vite]
    F --> H[e2e-static matrix]
    F --> I[e2e-drill-offline]
    F --> J[e2e-media conditional]
    C --> K[quality-gate]
    D --> K
    E --> K
    F --> K
    G --> K
    H --> K
    I --> K
    J --> K
    K --> L[Step Summary + Reports Artifact]
```

### Quy tắc bắt buộc trên GitHub Actions
1. **Không đặt `paths:` ở cấp trigger `on.push` / `on.pull_request` của `dear-web.yml`** để tránh treo Required Status Check `quality-gate` khi PR chỉ sửa `docs/`. Mọi path-filtering chạy trong job `changes`.
2. **Job `changes` dùng `actions/checkout@v7` với `fetch-depth: 0` và `persist-credentials: false`:**
   - Luôn chạy `python scripts/ci.py validate-suites` kể cả khi PR chỉ sửa tài liệu.
   - Chạy `python scripts/ci.py changes` để xuất `effective_mode`, các cờ phân hệ (`run_frontend`, `run_terrain_tools`, `run_e2e_vite`, `run_e2e_media`, `include_extended`), danh sách shard matrix (`static_shards_json`) và `required_jobs_json`.
   - Khi không xác định được base diff hợp lệ (nhánh mới `before=0000...`, force-push, `workflow_dispatch`, `schedule`, `workflow_call`) → **fail-safe bật toàn bộ phân hệ**.
3. **Chế độ thực thi (`mode`):**
   - `workflow_dispatch` nhận `inputs.mode` dạng `choice`: `pr` (mặc định), `extended`, `full`, `release`.
   - `workflow_call` nhận `inputs.mode` dạng `string` (`required: true`).
   - `push` / `pull_request` mặc định `pr`. `ci.py` kiểm tra chặt `mode ∈ {pr, extended, full, release}`.
4. **Concurrency chỉ khai báo tại `dear-web.yml` (không khai báo ở `nightly.yml`):**
   ```yaml
   concurrency:
     group: dear-web-${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}
     cancel-in-progress: ${{ github.event_name == 'pull_request' }}
   ```
   Tách bạch hoàn toàn giữa PR, Push, Manual `DEAR web`, Manual `DEAR Nightly` và Schedule `DEAR Nightly`, không hủy nhầm nhau.
5. **Phụ thuộc runtime của các shard E2E:**
   - `e2e-static` matrix: tải artifact `dist/`; chỉ chạy `python scripts/validate_dataset.py --prepare` cho shard có `needs_prepared_public: true` (`zone49_fixture.py` dùng bởi `check_rescue_dispatch.py` và `check_measurement_tools.py`); chỉ cài Node.js + `npm ci` cho shard có `needs_node: true` (`check_rescue_dispatch.py` gọi `node` + `proj4`).
   - `e2e-drill-offline`: tải `dist/` + `dear-offline.zip`, chạy `check_rescue_drill.py` (`mode: drill`) và `check_offline_package.py` (`mode: offline`).
   - `e2e-vite`: cài Node.js + `npm ci` + `prepare:dataset`, khởi chạy Vite dev server cho 4 bài import `/src/` hoặc `/node_modules/.vite/deps/` (`check_map_group_selection.py`, `check_analysis_imagery.py`, `check_surface_lines.py`, `check_gis_storage_sync.py`) và các kịch bản tham số `--heic` của `check_simplified_gis.py` nếu được cấu hình.
   - `e2e-media`: chạy `check_flyover.py` trên môi trường đã xác nhận thực nghiệm ở T12.6.1 (dự kiến static `dist/`; fallback Vite nếu thực nghiệm yêu cầu). Chạy khi `mode ∈ {full, release}` hoặc PR chạm mã liên quan flyover/route-film/3D export.

---

## 4. Chính sách bảo mật, retry, flaky và Quality Gate

### 4.1. Kiểm tra bảo mật (`npm audit`)
- Giữ nguyên ngưỡng chặn: `npm audit --audit-level=moderate`.
- `scripts/ci.py` chạy `npm audit --audit-level=moderate --json` để phân tách chính xác:
  - **Lỗi hạ tầng / registry** (không có trường `metadata.vulnerabilities` kèm mã lỗi mạng/5xx như `ENOTFOUND`, `EAI_AGAIN`, `ETIMEDOUT`, `ECONNRESET`, `E5xx`): retry có giới hạn (tối đa 2 lần với backoff ngắn) và ghi nhận `failure_class: "infra"`.
  - **Phát hiện lỗ hổng ≥ moderate:** fail ngay lập tức (`failure_class: "functional"`, 0 retry).

### 4.2. Chính sách retry và phân định lỗi

| Tiêu chí | `pr` | `extended` | `full` (Nightly) | `release` |
|---|:---:|:---:|:---:|:---:|
| Retry mặc định cho lỗi chức năng | `0` | `0` | `1` | `0` |
| Retry lỗi hạ tầng có xác định | Có (≤ 2) | Có (≤ 2) | Có (≤ 2) | Có (≤ 2) |
| Ghi nhận lịch sử từng attempt | Có | Có | Có | Có |
| Đánh dấu `flaky` | Có | Có | Có | Có |
| `flaky` được tính là đạt hoàn toàn | **Không** | **Không** | **Không** | **Không** |

- Mỗi lần chạy lưu `attempt_history` với `failure_class ∈ {"none", "functional", "infra"}`.
- Một bài chỉ bị đánh dấu `flaky = true` khi trong **cùng phiên chạy CI** (cùng commit, cấu hình, môi trường), kết quả cuối là `passed` nhưng có ít nhất một attempt trước đó thất bại với `failure_class == "functional"`. Retry do lỗi hạ tầng được ghi nhận riêng qua `infra_retries`, không tính là `flaky`.
- **Chính sách exit code Quality Gate (Phương án A — chặt):** Vì GitHub Actions chỉ có trạng thái xanh (`0`) hoặc đỏ (`1`), và `flaky` không được tính là đạt hoàn toàn ở mọi chế độ, `quality-gate` trả **`exit 1` (đỏ)** nếu có bất kỳ bài nào `failed`, `missing`, hoặc `flaky`, đồng thời tách bảng thống kê riêng giữa `Failed`, `Flaky`, `Infra-Retried` và `Passed` trong Step Summary để dễ xử lý.

### 4.3. Luật kiểm tra của `quality-gate`
`quality-gate` chạy với `if: always()` và chỉ trả `exit 0` khi thỏa mãn **đồng thời** tất cả điều kiện:
1. Job `changes` có trạng thái `success`.
2. Mọi job nằm trong `required_jobs_json` có trạng thái `success` (bất kỳ job bắt buộc nào bị `failure`, `cancelled`, hoặc `skipped` đều **FAIL**).
3. Chỉ các job **không** nằm trong `required_jobs_json` mới được phép `skipped`; mọi job không bắt buộc nhưng vẫn chạy thì không được `failure`/`cancelled`.
4. Đối chiếu báo cáo JSON từ tất cả các job đã chạy với `ci_suites.json`:
   - 0 bài bắt buộc bị thiếu trong báo cáo thực tế.
   - 0 bài bị chạy trùng không hợp lệ.
   - 0 shard bắt buộc chạy 0 bài.
   - 0 bài `failed` và 0 bài `flaky`.

### 4.4. Chuẩn báo cáo JSON mỗi bài

```json
{
  "name": "check_rescue_dispatch",
  "suite": "e2e-static",
  "shard": "rescue",
  "mode": "static",
  "status": "passed",
  "duration_ms": 57000,
  "attempts": 1,
  "flaky": false,
  "infra_retries": 0,
  "required": true,
  "attempt_history": [
    {
      "attempt": 1,
      "exit_code": 0,
      "duration_ms": 57000,
      "failure_class": "none",
      "error_summary": ""
    }
  ]
}
```

---

## 5. Kết quả kiểm kê T12.6.1 (12 tệp ngoài CI và xác minh phụ thuộc)

### 5.1. Phân loại 10 tệp `DEM_to_3D/viewer/scripts/check_*.py` ngoài CI

| Tệp | Kết quả chạy thử trên `dist/` | Phân loại trong `ci_suites.json` | Lý do |
|---|---|---|---|
| `check_map_tools.py` | **Đạt** (`12.5s`) | Đưa vào CI (`extended`, `full`, `release`, shard `routing`) | Kiểm tra đo đạc, 3D↔2D, dark/EN/font; trước đây chỉ bị mock ở `test_browser_cli.py` |
| `check_response_surfaces.py` | **Đạt** (`8.5s`) | Đưa vào CI (`extended`, `full`, `release`, shard `ui`) | Kiểm tra thẻ điều phối, nhóm điểm và thông báo thống nhất |
| `check_demo_package.py` | Không chạy trực tiếp trên `dist/` | `excluded` (`platform_windows_helper`) | Yêu cầu gói portable Windows (`runtime/python.exe`); helper `check_english_startup` đã được `check_offline_package.py` gọi |
| `check_adaptive_basemap.py` | Lỗi 404 `/offline-map/imagery/12/3230/1793.webp` | `excluded` (`requires_offline_tiles`) | Yêu cầu bộ tile offline-map không đi kèm trong `dist/` tĩnh tiêu chuẩn |
| `check_map_sources.py` | Không chạy đa nền tảng | `excluded` (`legacy_windows_hardcoded_chrome`) | Cố định đường dẫn `C:/Program Files/Google/Chrome/Application/chrome.exe` |
| `check_mobile_surface_layout.py` | Không có entrypoint CLI | `excluded` (`legacy_no_cli_entrypoint`) | Thiếu khối `if __name__ == '__main__':` |
| `check_coordination_guidance.py` | Timeout (>120s) | `excluded` (`legacy_superseded`) | Selector cũ trước refactor shell; luồng hướng dẫn/điều phối hiện được phủ bởi `check_rescue_dispatch.py`, `check_rescue_drill.py` |
| `check_map_labels.py` | Fail trên `dist/` (`38.2s`) | `excluded` (`legacy_superseded`) | Kỳ vọng DOM nút chú giải/nguồn bản đồ cũ; phủ hiện tại bởi `check_map_symbol_consistency.py` và `check_map_layer_order.py` |
| `check_overlay_coordination.py` | Fail trên `dist/` (`29.9s`) | `excluded` (`legacy_superseded`) | Assertion chồng lấn overview cũ; phủ hiện tại bởi `check_panel_fit.py` và `check_overview_navigation.py` |
| `check_rescue_overview.py` | Timeout (>120s) | `excluded` (`legacy_superseded`) | Kịch bản overview cũ trước tách shell; phủ hiện tại bởi `check_overview_navigation.py` và `check_workspace.py` |

### 5.2. Phân loại 2 tệp `DEM_to_3D/tests/test_*.py` ngoài CI

| Tệp | Kết quả chạy thử | Phân loại trong `ci_suites.json` | Ghi chú phụ thuộc |
|---|---|---|---|
| `test_exporter.py` | **Đạt** (2/2 ca, `18.4s`) | Đưa vào CI (`pr`, `extended`, `full`, `release`) | Cần bổ sung `trimesh` vào danh sách cài pip của job `terrain-tools` |
| `test_phase7_benchmark.py` | **Đạt** (1/1 ca, `44.0s`) | Đưa vào CI (`extended`, `full`, `release`) | Chỉ dùng `numpy` + stdlib; chạy ở `extended`/`full`/`release` để giữ job `terrain-tools` trên PR gọn |

### 5.3. Phụ thuộc runtime đặc biệt đã xác minh
- **5 tệp dùng `import('/src/...')` hoặc `/node_modules/.vite/deps/...`:** `check_analysis_imagery.py`, `check_gis_storage_sync.py`, `check_map_group_selection.py`, `check_surface_lines.py` (luôn cần Vite) và `check_simplified_gis.py` (chỉ cần Vite khi truyền `--heic`).
- **`needs_node` trong static shard:** `check_rescue_dispatch.py` gọi `node` + `proj4`.
- **`needs_prepared_public` trong static shard:** `check_rescue_dispatch.py` và `check_measurement_tools.py` dùng `zone49_fixture.py` đọc `viewer/public/terrain/*.terrain.json` (tệp bị `.gitignore`, cần chạy `python scripts/validate_dataset.py --prepare`).
- **`check_flyover.py` trên static `dist/`:** **Đã xác minh thực nghiệm đạt (`rc=0`, `916.6s`)** — xuất MP4 25 giây, các khung địa hình có chuyển động và khớp đủ 3 ảnh hiện trường (`IMG_0926`, `IMG_0850`, `IMG_0830`, sai số < 4.0) mà không cần Vite hay `node_modules`. Chốt `shard: "media"` dùng `mode: "static"`.

