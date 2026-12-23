# Cấu trúc mã và trách nhiệm

Phạm vi: `DEM_to_3D/viewer`. Công nghệ ở [kiến trúc GIS](../../../vsp-eo-platform/docs/architecture/geospatial-platform.md), thứ tự triển khai ở [lộ trình platform](../../../vsp-eo-platform/docs/plans/roadmap.md).

## Ranh giới hiện tại

| Phần | Trách nhiệm |
|---|---|
| `app/` | Khởi động, cấu hình, preferences, điều hướng/công cụ và ghép panel/map/dialog. Không đặt thuật toán mới tại shell |
| `domain/roads`, `domain/response`, `domain/landslides` | Quy tắc tình trạng đường, tìm tuyến, tiếp cận, ưu tiên, công việc, nhật ký sửa và vùng sạt lở. Không dùng React, storage hoặc engine map |
| `features/incident`, `features/routes` | Hook, panel và thao tác trên kết quả của domain |
| `features/map` | Contract chung cho renderer, lớp, chọn đối tượng và điều khiển map |
| `features/measurement`, `comparison`, `briefing`, `geodata` | State và thao tác của từng công cụ; CSS nằm cạnh feature |
| `features/catalog` | Repository metadata prepared, tìm theo AOI, kiểm cặp và bộ chọn. Phép tính/validation độc lập React; không sở hữu lớp ứng phó hoặc job raster |
| `geo/` | CRS dữ liệu (`projection.ts`), chiều dài, diện tích, kiểu hình học và validation; không phụ thuộc DOM/React/Leaflet |
| `terrain/`, `components/TerrainViewer.tsx` | Địa hình và renderer cũ, đang chuyển dần sang ranh giới geo/adapter |
| `data/`, `types/` | Manifest, schema, loader và contract hiện tại; kiểm payload/checksum trước khi hiển thị |
| `shared/`, `styles/` | UI/hook không hiểu nghiệp vụ, kho bản ghi `storage/recordStore.ts`, khóa lưu trữ `storage/storageKeys.ts`, dịch `i18n/translate.ts`; token và điều khiển dùng chung |

`components/dear/` còn chứa panel của nhiều feature. Khi sửa lớn, chuyển về feature sở hữu thay vì tạo thêm wrapper. Không chia file theo một giới hạn dòng tùy ý.

## Hướng refactor frontend demo

Đây là cấu trúc chuyển dần, chưa phải các thư mục đã triển khai hết.

```text
src/
  app/                 # shell, cấu hình, điều hướng, composition
  contracts/           # DTO, schema, phiên bản và adapter v1/v2
  domain/response/     # tuyến, khả năng tiếp cận, ưu tiên, căn cứ
  geo/                 # CRS, geometry, DEM, profile; không phụ thuộc React
  data/                # repository, catalog, asset loading và cache
  features/            # incident, map, measurement, comparison, briefing...
  map/adapters/        # API renderer và triển khai 2D/3D
  shared/ui/           # button, icon, dialog, field, status, typography
  shared/hooks/        # focus, floating panel, responsive behavior
  styles/              # token, reset, shell; CSS feature ở cạnh feature
```

Luồng phụ thuộc đích:

```mermaid
flowchart TD
  A[App: ghép workspace] --> F[Features: thao tác và trình bày]
  F --> D[Domain: tính kết quả]
  F --> R[Data: đọc bộ đã kiểm tra]
  F --> M[Map adapter: hiển thị và chọn]
  F --> U[Shared UI]
  D --> G[Geo: tọa độ và hình học]
  D --> C[Contracts]
  R --> C
  M --> G
  M --> C
```

| Quy tắc | Kiểm tra khi sửa code |
|---|---|
| Domain và geo không import React, DOM hoặc engine map | Unit test chạy không cần trình duyệt. Hằng số kỹ thuật có đơn vị và phạm vi áp dụng |
| Contracts không import feature hoặc renderer | Schema kiểm payload ở ranh giới. Phiên bản cũ đi qua adapter rõ ràng |
| Renderer không tính ưu tiên hoặc cập nhật report | Map nhận kết quả và trả sự kiện chọn. Map 2D/3D dùng cùng revision |
| State nghiệp vụ và state hiển thị tách nhau | Đổi lớp, zoom, panel hoặc công cụ không thay kết quả phân tích |
| Một nơi sở hữu chế độ tương tác | Browse, inspect, measure, edit có chuyển trạng thái rõ. Không để nhiều boolean cùng nhận pointer |
| Kết quả dẫn về dữ liệu và phương pháp | Có input revision, method version, nguồn, thời gian và giới hạn. Không tính lại từ câu mô tả UI |
| Giao diện shared không mang ngữ nghĩa incident | Feature chọn mức cảnh báo và hành động. Shared chỉ hiển thị trạng thái được truyền vào |

`src/architecture.test.ts` kiểm hướng phụ thuộc của domain, geo, data và shared, và không cho import vòng. Phụ thuộc giữa các feature và `terrain/` với `features/map` còn cần chuyển theo từng đợt có kiểm thử.

### Bản ghi nghiệp vụ và backend

Công việc, lần cập nhật đánh giá, lệnh điều đội và hướng dẫn người dân đọc/ghi qua `RecordStore`. Lệnh ghi bất đồng bộ, trả `saved`, `refused` hoặc `failed`; bản ghi hiện nằm trong localStorage và API chỉ thay phần cài đặt của kho.

Báo cáo của người dân, lớp GIS và nhật ký sửa đi qua `features/geodata/publishedGis.ts`, còn ghi đồng bộ và nằm chung một bản ghi tối đa 5 MB kể cả ảnh, giọng nói. Khi có API cần đổi phần này: ghi theo từng bản ghi có phiên bản, tải ảnh và giọng nói riêng, và cho `useGeometrySession` chờ kết quả. Nội dung báo cáo đã lập ở `features/access/residentReports.ts`, không phụ thuộc màn hình.

`storageKeys.ts` tách tùy chọn của từng máy khỏi bản ghi sẽ chuyển lên backend.

### Phần lõi dùng lại được

`domain/`, `geo/` và kiểm tra gói sự kiện biên dịch riêng bằng `npm run typecheck:core`, không có kiểu của trình duyệt. Môi trường chạy chỉ cần `crypto.randomUUID` và `TextEncoder`. App mobile và contract backend lấy từ phần này.

## Quy tắc bảo trì

| Thay đổi | Nơi sửa |
|---|---|
| Màu/font/kích thước dùng chung | `styles/tokens.css` |
| Bố cục thành phần | CSS feature; không thêm override vào cuối stylesheet chung |
| Công cụ/panel | Feature và composition `app/`; dùng lại focus/floating panel, nhận pointer qua reducer tương tác |
| Xã hoặc sự kiện khác | `workspace-config.json` chọn manifest; manifest khai báo gói sự kiện, địa hình, ảnh và `roadNetwork`. Không có `roadNetwork` thì app ẩn phần đường trong xã |
| Ảnh vệ tinh | Chạy `scripts/prepare_imagery_overviews.mjs` để tạo bản xem nhanh. App tải bản này trước, ảnh gốc khi phóng gần |
| Nguy cơ sạt trên đường | Trường `landslide` của đoạn đường. `hazardIds` chỉ giữ mã sự cố, đọc qua `roadHazardIds` |
| Thuật toán/dữ liệu | Hàm domain/geo và repository/contracts; không tính từ câu chữ trong JSX |

Phần còn cần tách: phân tích địa hình khỏi shell, toán địa lý khỏi renderer và vòng đời scene/camera. Kiểm phụ thuộc chưa được lint toàn bộ; mỗi đợt cần giữ kiểm tra tương tác, fallback và tài nguyên.

Giữ đường dẫn web hiện tại cho CI/Vercel. Backend và monorepo sản phẩm thuộc [platform](../../../vsp-eo-platform/docs/architecture/source-structure.md), không xây tại repo demo. Kế thừa code theo [handoff](../../../vsp-eo-platform/docs/plans/handoff.md); không import source qua hai repo.

Không duy trì danh sách từng file, số dòng hoặc nhật ký refactor ở đây. Git giữ lịch sử; tài liệu chỉ đổi khi trách nhiệm hoặc hướng phụ thuộc đổi.

### Hồ sơ GIS và ghi nhận thực địa

- `features/geodata/GeometryLayers.tsx` chỉ quản lý danh sách; `GeometryInspector.tsx` chỉ quản lý hồ sơ lựa chọn. `geometry-inspector.css` giữ quy tắc dock/phản hồi theo kích thước màn.
- `features/observations/captureMetadata.ts` phân biệt giờ máy ảnh với thời điểm có múi giờ; `photo.ts` đọc EXIF, tạo preview và checksum tệp gốc. `PhotoGallery` trình bày metadata chính; `PhotoPreview` dùng native dialog.
- `features/observations/fieldAreas.ts` giữ contract, liên kết điểm–polygon, xóa cùng điểm và ánh xạ ID khi nhập lại. `FieldAreaList.tsx` trình bày tác vụ vùng; drawing dùng editor hình học sẵn có và bản nháp riêng.
- `features/help/` giữ UI hướng dẫn và catalog chữ `locales/vi.ts`, `en.ts`; không có logic nghiệp vụ hoặc trang web riêng.

### Vai trò và tiếp nhận thực địa

`features/access/` sở hữu phiên vai trò demo, màn người dân, tiếp nhận/kiểm tra và tên hiển thị của tình huống. `features/observations/` sở hữu ảnh, EXIF, ghi nhận và vùng gắn điểm. `domain/roads/selectedRoadJourney.ts` tính đường giữa hai vị trí trên mạng prepared; panel chỉ nhận kết quả. `features/map/imagerySource.ts` giữ cấu hình nguồn ảnh và attribution dùng chung cho 2D, GIS và nền ngữ cảnh 3D. Chữ mới của phần vai trò/hành trình có catalog Việt/Anh cạnh feature. Chưa có backend auth hoặc API ghi.

Ranh giới Workbench/DEAR được ghi tại [nền tảng EO và DEAR](../../../vsp-eo-platform/docs/architecture/platform-and-dear.md). Hiện demo chưa dùng package EO hoặc adapter `reference-handoff/v1`; không coi Reference Viewer là app DEAR. Inbox chỉ sở hữu lựa chọn; `ReportReviewForm` giữ bản nháp kiểm tra. `photoSummary` so sánh metadata ảnh với thông tin đã trình bày, giữ sai khác và thời gian thiếu múi giờ để đối chiếu.
