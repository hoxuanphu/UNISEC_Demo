# UNISEC_Demo

Repo tự chủ cho DEAR (web ứng phó, bộ công cụ địa hình và lộ trình backend đa người dùng). Web tại `DEM_to_3D/viewer/` build/deploy độc lập cho demo SIC, Vercel tĩnh và gói offline; backend đa người dùng và kho lưu trữ 2 chặng (`services/api/`, `pipelines/`) được phát triển tách lớp ngay trong cùng repo theo [kiến trúc ba phân hệ](docs/architecture/architecture-blueprint.md) và [thiết kế nền tảng tự chủ](docs/superpowers/specs/2026-12-27-self-contained-platform-design.md).

## Chạy web DEAR

Cần Node.js dòng 22, từ 22.13 trở lên, npm và Python 3.11 trở lên:

```powershell
cd DEM_to_3D/viewer
npm ci
npm run dev
```

Dev dùng gói prepared, không cần API riêng. Các lệnh dev/test/build tự kiểm gói và chuẩn bị địa hình/ảnh từ bản nguồn trong Git; không commit asset sinh ra trong `public/terrain/` hoặc `dist/`.

```powershell
npm run typecheck
npm test
npm run test:dataset
npm run test:api
npm run build
npm run serve:workspace
```

Lệnh cuối phục vụ bản build và API snapshot chỉ đọc tại `http://127.0.0.1:5212`. Nền Esri/EOX cần Internet; dữ liệu khu vực nằm tại máy. 2D không cần WebGL; lỗi GLB/GPU có thể chuyển về 2D. Đây là dữ liệu mô phỏng, chưa phải phương án ứng phó được duyệt.

## Phần giữ trong demo

| Phần | Mục đích | Hướng dẫn |
|---|---|---|
| DEAR | Trình diễn sự kiện → địa bàn → tuyến/căn cứ → tin mới → bản xuất | [Walkthrough](docs/operations/walkthrough.md) |
| KML/AOI/catalog prepared | Thử công cụ GIS, kiểm hình học và đầu vào viễn thám; không thay đánh giá sự kiện | [Workspace GIS](docs/product/geodata-workspace.md) |
| DEM exporter và asset contract | Tạo địa hình, thử viewer/mặt cắt và kế thừa kỹ thuật | [Công cụ địa hình](DEM_to_3D/README.md) |
| Offline/online | Bàn giao SIC độc lập | [Gói offline](docs/operations/offline.md), [Vercel](docs/operations/vercel.md) |

Giữ nguyên các công cụ GIS/KML/AOI đã thử trong `DEM_to_3D/viewer/`. Backend đa người dùng (`services/api/`) và worker EO (`pipelines/`) triển khai tách lớp ngay trong repo này theo [kiến trúc ba phân hệ](docs/architecture/architecture-blueprint.md) để không ảnh hưởng bản demo tĩnh Vercel hay gói offline.

[Tài liệu](docs/README.md), [kế hoạch và công việc SIC](docs/tasks/sic-2026.md). Dữ liệu lớn, capture/log và tài sản sinh ra không commit; danh mục nguồn địa hình ở README của công cụ. [Context chung](../docs/README.md) và references được cấp riêng, không tham gia build.
