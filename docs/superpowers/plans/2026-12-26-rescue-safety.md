# Rescue safety implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline.

**Goal** &nbsp; Khắc phục lỗi định tuyến, phát lệnh và đồng bộ diễn tập.
**Architecture** &nbsp; Kiểm tra từng chặng theo đúng thứ tự. Tách lệnh, xác nhận của đội, thông tin công dân và trạng thái kết nối.
**Tech stack** &nbsp; TypeScript, React, Vitest, Python, Playwright.
**Spec** &nbsp; [Hành trình](../../product/road-journey.md) và [kiến trúc đích](../../architecture/architecture-blueprint.md), mục 4.

## Global constraints
Giữ dữ liệu giả lập, ngôn ngữ Việt/Anh, bản offline, mã nguồn đang sửa. Chạy tại DEM_to_3D/viewer với Node 22.

## Review focus
Kiểm tra vùng cấm chứa điểm cuối, đường chưa xác minh, chặng địa hình xen kẽ, thay đổi nguy cơ sau giao lệnh, xung đột phiên.

## 1. Đường và địa hình
- [x] Tái hiện vùng cấm, 160 m chưa xác minh, chặng giữa 40 m trong src/features/routes/rescueSafety.test.ts với vitest run rescueSafety.
- [x] Cập nhật src/terrain/householdPath.ts và src/features/routes/rescueApproachRoutes.ts. Chỉ cho chọn lệnh qua kiểm tra đường, vùng cấm và dốc. Duy trì thứ tự chặng.
- [x] Kiểm tra restoreDispatch, dispatchPosition và dispatchOrderRoute trong src/features/tracking/dispatchOrders.ts cho cả chiều về.
## 2. Phát lệnh và bản đồ
- [x] Kiểm tra lại tại src/features/tracking/useRescueDispatch.ts trước khi ghi, hiển thị lý do từ chối trong src/features/routes/RoadJourneyPanel.tsx.
- [x] Chạy scripts/check_route_logic.py, check_households.py và check_rescue_dispatch.py với Chrome. Xác minh trên HH-03.
## 3. Diễn tập nhiều phiên
- [x] Thử hai phiên ghi cùng phiên bản, từ chối bản cũ. Tách dịch vụ diễn tập trong scripts/serve_workspace.py khỏi snapshot chỉ đọc.
- [x] Kiểm tra giao nhận, chờ, mất kết nối và cập nhật liên phiên. Chạy npm test, npm run typecheck, npm run test:api và build.
