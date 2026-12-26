# Luồng trình diễn DEAR

## Diễn tập đồng bộ bốn phiên

Trong `DEM_to_3D/viewer` dùng Node 22 và Python của dự án. Chạy `npm run build` rồi `python scripts/serve_workspace.py --port 5212 --drill`. Mở bốn hồ sơ trình duyệt độc lập trên cùng máy.

| Vai trò | Đường dẫn | Thao tác |
|---|---|---|
| Người dân | [Cảnh báo cộng đồng](http://127.0.0.1:5212/?drill=1&workspace=public&lang=vi) | Xem sơ đồ, tin nguy cơ chưa xác minh và tổng số báo cáo cầu cứu. Trang này chỉ lấy bản tổng hợp từ API diễn tập. |
| Người gặp nạn | [Người dân](http://127.0.0.1:5212/?drill=1&lang=vi) | Chọn người dân, vào ứng dụng và cầu cứu. Kiểm tra xác nhận, hướng dẫn và trạng thái kết nối. |
| Trực ban | [Điều phối](http://127.0.0.1:5212/?drill=1&demoRole=manager&lang=vi) | Mở thiết bị cầu cứu, chọn điều đội, so sánh các tuyến và gửi lệnh. Khi đội từ chối, rà soát lại trước khi điều tiếp. |
| Đội 05 | [Bàn nhận lệnh](http://127.0.0.1:5212/?drill=1&workspace=team&demoRole=manager&lang=vi) | Xem tuyến trung tâm chọn hoặc chọn tuyến khác trong danh sách đủ điều kiện. Nhận hoặc từ chối lệnh. Khi tới nơi, xác nhận tiếp xúc rồi bàn giao. Trực ban thu hồi đội. |

Chỉ dùng dữ liệu giả lập trên máy tin cậy. Chế độ này dùng một điện thoại kịch bản GPS-AP01 và một đội nhận lệnh CH-05. Các hồ sơ chia sẻ lệnh, hướng dẫn, báo cáo mới không kèm tệp, công việc và lần áp dụng tin qua bộ nhớ máy chủ. Phiên diễn tập kiểm tra thay đổi mỗi giây. Tắt máy chủ sẽ mất bản ghi chung. Những thay đổi GIS cục bộ, ảnh và tệp ghi âm vẫn nằm trong trình duyệt. Tránh sửa riêng dữ liệu địa hình hoặc mạng đường giữa các phiên.

Sau lần kết nối đầu tiên, nếu mất mạng, một SOS có thể chờ trong trình duyệt theo tài khoản và bộ dữ liệu. Khi cùng phiên kết nối lại, ứng dụng gửi lại với cùng mã và chỉ báo đã gửi khi có phản hồi. Khi máy chủ khởi động lại, cần kiểm tra bản chờ cũ và tạo yêu cầu mới với vị trí hiện tại. Các lệnh điều đội không tự gửi lại.

Vị trí đội do đồng hồ mô phỏng tính. Các vai trò là chế độ hiển thị, chưa có xác thực hay phân quyền máy chủ. Không mở dịch vụ này ra Internet. Chạy mặc định không có `--drill` vẫn giữ API dữ liệu chỉ đọc. Bản tĩnh và offline giữ điều phối mô phỏng trong cùng hồ sơ trình duyệt.

## Trình diễn Chế Tạo trong sáu phút

Mở đầu tiếng Việt: “Đây là tình huống mô phỏng để trình diễn cách đánh giá tác động, ưu tiên địa bàn và kiểm tra phương án tiếp cận.”

Tiếng Anh: “This prepared incident demonstrates how an operator reviews impacts, prioritises communities and checks access routes.”

| Thời gian | Thao tác | Ý chính để trình bày bằng tiếng Anh |
|---|---|---|
| 00:00–00:40 | Mở Sự kiện, xem thời điểm và AOI | This is the assessment area and the information available at 09:31. |
| 00:40–01:30 | Chọn Nậm Khắt | A blocked road and lost contact make Nậm Khắt a priority for follow-up. |
| 01:30–02:30 | Trong Tiếp cận, chọn từng **Phương án tiếp cận** để so đường chính với đường vòng | The main road is blocked. The bypass needs a crossing check. Its travel estimate assumes the crossing is passable. |
| 02:30–03:20 | Chọn đoạn vượt khe, mở bản ghi | Here is the observation behind the road status, including its source and time. |
| 03:20–04:20 | Chuông, Xem chi tiết, Cập nhật bản đồ | The new report blocks the crossing. Applying it updates roads, access and priorities together. No mapped route is now available, so there is no travel estimate. |
| 04:20–05:10 | Mở mốc dữ liệu, xem bản ban đầu rồi trở về bản mới | We can compare the situation before and after the report without losing the update. |
| 05:10–06:00 | Lưu đánh giá, xuất PNG hoặc in/lưu PDF | The output records the map, assessment, sources and data time for coordination. |

Người xem cần nắm được: **địa bàn nào cần xử lý, đường nào cản trở, cần kiểm tra gì, tin mới làm thay đổi phương án thế nào**. Giữ Tiếp cận làm màn hình chính. Chọn tuyến và mở đoạn cần kiểm tra ngay trong Tiếp cận; dùng Căn cứ để đối chiếu nguồn.

## Đối chiếu proposal

| Giai đoạn | Phần trình diễn | Phần chưa tích hợp |
|---|---|---|
| Chuẩn bị | Ảnh nền, địa hình, mạng đường | SAR tham chiếu, bản đồ nhạy cảm sạt lở |
| Kích hoạt | Sự kiện và thời điểm trigger | GPM, yêu cầu ảnh DMC |
| Phân tích | Tác động đường, ưu tiên, tuyến và căn cứ | Xử lý SAR/AI, Community Isolation Score |
| Quyết định | Bản đồ ưu tiên, H đề xuất, bản xuất online/offline | Dữ liệu duyệt, điểm số rủi ro/ưu tiên chuẩn hóa, GeoPackage |

Demo chứng minh luồng ứng phó trên web. Chưa chứng minh pipeline vệ tinh hoặc thời gian xử lý 3–6 giờ.

## Khi cần xem thêm

| Nội dung | Thao tác |
|---|---|
| Địa hình | Chọn đường hoặc địa bàn, mở mặt cắt, đọc độ cao/dốc tại vị trí rồi chuyển 3D/2D. Đây là độ dốc DEM, không phải khảo sát mặt đường |
| Điểm và ảnh khảo sát | Mở GIS trên toolbar. Thêm tọa độ hoặc chọn điểm KML, lưu Ghi nhận thực địa và ảnh, rồi Xem trên bản đồ ứng phó. Điểm hiện ở 2D với nhãn Chưa xác minh, không tự cập nhật trạng thái tuyến |
| Nguồn dữ liệu | Trong Lớp bản đồ, mở thông tin của lớp. Phân biệt ngày ảnh với thời điểm tổng hợp |
| So ảnh | Chỉ trình diễn với cặp trước/sau đã được RS duyệt. Bỏ bước này nếu chưa có ảnh phù hợp |
| Bãi đáp | Tìm “bãi đáp”, mở H. Đây là vị trí đề xuất, chưa khảo sát |
| Dự phòng | Nếu 3D lỗi, dùng 2D. Nếu mất mạng, dùng gói offline |
| Lặp lại | Trong Cài đặt, mở Phiên làm việc rồi chọn Đặt lại phiên làm việc |

Trước buổi demo: duyệt nội dung với RS/PO, thử đúng máy trình chiếu và URL Vercel, chuẩn bị gói offline/video. Xem [cách chạy offline](offline.md), [cách tính tuyến và ưu tiên](../architecture/response-analysis.md).

## Chuẩn bị và chạy

Cài/build theo [README](../../README.md), sau đó chạy `npm run serve:workspace` trong `DEM_to_3D/viewer` và mở `http://127.0.0.1:5212`. Có thể trình diễn gói prepared với `npm run dev` mà không có API riêng. Tập trên đúng máy/browser, thử mất mạng và lỗi 3D, xuất bản đánh giá rồi đặt lại phiên để chạy lượt thứ hai.

Mã NR-18/PR-7/T-5 là mã mô phỏng, không phải số hiệu đường chính thức. H là vị trí đề xuất chưa khảo sát. Nếu rút ngắn, giữ địa bàn, so tuyến, tin mới và bản xuất; chỉ mở mặt cắt/3D khi cần. So ảnh cần cặp được duyệt; GeoPackage chưa triển khai.

Trình diễn KML/AOI/catalog là phần mở rộng sau luồng ứng phó, tại [workspace GIS](../product/geodata-workspace.md). Import không sửa tình huống hoặc công bố kết quả phân tích. [Kế hoạch và công việc](../tasks/sic-2026.md) giữ các điều kiện bàn giao còn thiếu.

## Trình diễn điểm và ảnh thực địa

1. Mở **GIS**, nhập KML hoặc **Thêm điểm tọa độ**. Chọn điểm để mở hồ sơ.
2. Chọn **Thêm ghi nhận thực địa**, gắn ảnh JPEG/PNG/WebP. Kiểm tra giờ chụp, máy ảnh và GPS hiện ngay; ảnh không có metadata vẫn xem được. Xác định múi giờ nếu nguồn không có.
3. Lưu ghi nhận. Chọn **Vẽ vùng nghi ảnh hưởng**, khoanh polygon trên bản đồ rồi **Kết thúc**. Có thể thêm nhiều vùng và sửa đỉnh. AOI đã có giữ nguyên.
4. Chọn **Xem trên bản đồ ứng phó** để xem điểm, ảnh và vùng trên 2D. Ghi nhận vẫn chưa xác minh; trạng thái đường/ưu tiên không tự thay.
5. Xuất GeoJSON/KML làm bản sao hồ sơ. Tệp gốc ảnh giữ riêng; preview trong demo không thay tệp phục vụ phân tích.

Nút **?** cạnh Cài đặt mở hướng dẫn theo tác vụ, có tiếng Việt và tiếng Anh. Luồng người dân gửi ảnh, lưu bản gốc trên server và xét duyệt chưa thuộc demo hiện tại.
