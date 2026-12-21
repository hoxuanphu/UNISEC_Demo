import type { GuideContent } from './index';

export const vi: GuideContent = {
  "title": "Hướng dẫn sử dụng",
  "topicsLabel": "Chủ đề",
  "close": "Đóng hướng dẫn",
  "fullImage": "Xem ảnh hướng dẫn đầy đủ",
  "previous": "Chủ đề trước",
  "next": "Chủ đề tiếp",
  "stepOf": "Chủ đề {n}/{total}",
  "topics": [
    {
      "id": "response",
      "audience": "manager",
      "title": "Đọc tình huống",
      "image": "guide/response.jpg",
      "steps": [
        {
          "icon": "history",
          "title": "Kiểm tra vùng và thời điểm",
          "text": "Bấm tên sự kiện ở đầu màn hình để xem vùng, nguồn và thời điểm dữ liệu. Ngày ảnh vệ tinh và giờ gửi ghi nhận có thể khác nhau."
        },
        {
          "icon": "people",
          "title": "Mở việc cần xử lý",
          "text": "Trong Sự kiện, chọn ghi nhận sạt lở, hộ dân hoặc thiết bị để xem hồ sơ. Các mục Đường, Địa bàn và Cứu hộ mở danh sách công việc tương ứng."
        },
        {
          "icon": "route",
          "title": "Đánh giá đường tiếp cận",
          "text": "Chọn địa bàn hoặc đoạn đường để xem tình trạng, căn cứ và đường liên quan. Chưa ghi nhận bị chặn không có nghĩa đường đã được xác nhận an toàn."
        },
        {
          "icon": "settings",
          "title": "Tài khoản và cài đặt",
          "text": "Mục Tài khoản trên đầu màn hình chứa thông tin người dùng và Đổi vai trò. Cài đặt chứa ngôn ngữ, giao diện sáng/tối, kiểu chữ và hướng dẫn này."
        }
      ]
    },
    {
      "id": "map",
      "audience": "manager",
      "title": "Bản đồ và tìm đường",
      "image": "guide/map.jpg",
      "steps": [
        {
          "icon": "fit",
          "title": "Mở bản đồ 2D",
          "text": "Ứng dụng mở 2D mặc định. Kéo để di chuyển, dùng nút phóng to/thu nhỏ hoặc cuộn chuột. Xem toàn khu vực đưa dữ liệu về khung nhìn."
        },
        {
          "icon": "area",
          "title": "Dùng bản đồ tổng quan",
          "text": "Mở Tổng quan ở góc dưới. Khung nét liền là vùng đang xem trên bản đồ chính. Bấm trong tổng quan để chuyển tâm và giữ mức zoom. Mở rộng bảng chỉ đổi kích thước bảng. Khi thiếu dữ liệu ở nơi chọn, ứng dụng giữ vùng nhìn và báo rõ."
        },
        {
          "icon": "route",
          "title": "Tìm đường giữa hai điểm",
          "text": "Mở Tìm đường, chọn nơi đi và nơi đến hoặc chọn trực tiếp trên bản đồ. Bật Tránh đoạn bị chặn. Nét chấm nối điểm vào mạng đường chưa xác nhận có lối đi; quãng đường hiển thị tính phần theo mạng đường."
        },
        {
          "icon": "layers",
          "title": "Chọn lớp cần xem",
          "text": "Trong Lớp bản đồ, các nhóm được xếp từ điểm và đường đến vùng, ảnh phủ và nền. Chọn ảnh quang học hoặc SAR trong Ảnh phủ; Nền nằm dưới. Kiểm tra ngày và nguồn trước khi đối chiếu."
        },
        {
          "icon": "ruler",
          "title": "Đo và xem địa hình",
          "text": "Mở Công cụ để đo khoảng cách, diện tích, xem tọa độ hoặc vẽ đối tượng GIS trên 2D. Chọn 3D khi cần xem địa hình; giữ Ctrl và kéo để nghiêng hoặc xoay."
        },
        {
          "icon": "people",
          "title": "Đọc thông tin cứu hộ",
          "text": "Vùng sáng quanh vị trí đội là phần hiển thị theo vị trí và lộ trình đã ghi nhận. Nó chưa xác nhận toàn vùng đã được kiểm tra hoặc đường đã thông. Chọn đội hay hộ dân để xem hồ sơ cụ thể."
        }
      ]
    },
    {
      "id": "reports",
      "audience": "manager",
      "title": "Ảnh và kiểm tra ghi nhận",
      "image": "guide/reports.jpg",
      "steps": [
        {
          "icon": "image",
          "title": "Mở ghi nhận gửi đến",
          "text": "Bấm Ghi nhận trên đầu màn hình. Chọn một ghi nhận để xem mô tả, ảnh và vị trí. Bấm ảnh để xem lớn; Escape đóng ảnh trước khi đóng hồ sơ."
        },
        {
          "icon": "location",
          "title": "Đối chiếu vị trí và giờ chụp",
          "text": "Nếu có, thông tin ngày chụp và GPS của ảnh được hiển thị để đối chiếu. GPS ảnh có thể là nơi đứng chụp, không phải vị trí sạt lở. Thiếu thông tin ảnh thì kiểm tra với người gửi."
        },
        {
          "icon": "check",
          "title": "Lưu kết quả kiểm tra",
          "text": "Trong Kiểm tra ghi nhận, chọn kết quả và lưu. Ghi rõ nội dung cần bổ sung khi thông tin chưa đủ. Duyệt ghi nhận không tự đổi tình trạng đường."
        },
        {
          "icon": "area",
          "title": "Liên kết với vùng và đường",
          "text": "Mở Sửa trong GIS khi cần khoanh vùng hoặc bổ sung liên kết. Giữ riêng điểm ghi nhận, ranh vùng sạt lở và đánh giá khả năng đi lại của đoạn đường."
        }
      ]
    },
    {
      "id": "gis",
      "audience": "manager",
      "title": "Dữ liệu GIS",
      "image": "guide/gis.jpg",
      "steps": [
        {
          "icon": "polygon",
          "title": "Mở đúng nhóm công việc",
          "text": "Mở Công cụ rồi GIS. Dữ liệu quản lý điểm, tệp nhập và địa điểm. Vùng sạt lở quản lý ranh giới và ghi nhận. Đường dùng để xem và cập nhật tình trạng đoạn đường."
        },
        {
          "icon": "plus",
          "title": "Nhập và quản lý dữ liệu",
          "text": "Trong Dữ liệu, dùng Thêm điểm hoặc Nhập dữ liệu để đọc KML, GeoJSON, WKT. Tìm theo tên, lọc tệp nguồn và chọn nhiều khi cần. Điểm tham chiếu chưa phải sự cố đã xác minh."
        },
        {
          "icon": "area",
          "title": "Khoanh vùng sạt lở",
          "text": "Chọn Khoanh vùng nguy cơ hoặc Khoanh vết sạt lở. Vẽ ranh giới, ghi nguồn, căn cứ và mức rà soát. Liên kết đường liên quan; có thể chọn đầu và cuối phần đường bị ảnh hưởng."
        },
        {
          "icon": "edit",
          "title": "Sửa đối tượng và tình trạng đường",
          "text": "Chọn đối tượng từ danh sách hoặc bản đồ. Sửa tên, tọa độ, ranh giới hoặc liên kết theo hồ sơ. Trong Đường, cập nhật tình trạng riêng sau khi kiểm tra căn cứ; khoanh vùng không tự kết luận đường bị chặn."
        },
        {
          "icon": "layers",
          "title": "Giữ bản đồ gọn",
          "text": "Trong Hiển thị, chọn gom điểm hoặc hiện từng điểm và bật tắt lớp đường, điểm điều phối. Chọn nhóm để xem từng thành viên. Các tùy chọn này không đổi tọa độ gốc."
        },
        {
          "icon": "check",
          "title": "Áp dụng toàn bộ bản nháp",
          "text": "Thao tác Lưu ở từng đối tượng mới lưu vào bản nháp GIS. Bấm Áp dụng thay đổi, đọc đầy đủ danh sách rồi xác nhận. Hoàn tác/Làm lại hỗ trợ sửa nhầm; Bỏ bản nháp trả về dữ liệu đã áp dụng."
        }
      ]
    },
    {
      "id": "imagery",
      "audience": "manager",
      "title": "Tìm ảnh vệ tinh",
      "image": "guide/imagery.jpg",
      "steps": [
        {
          "icon": "search",
          "title": "Mở tìm ảnh",
          "text": "Trong GIS, vào Dữ liệu rồi bấm Tìm ảnh vệ tinh. Vùng tìm ảnh, bộ lọc và kết quả nằm cùng một màn; nút quay lại đưa về Dữ liệu và giữ lựa chọn trong phiên."
        },
        {
          "icon": "polygon",
          "title": "Chọn vùng tìm ảnh",
          "text": "Dùng vùng có sẵn hoặc Vẽ vùng tìm ảnh/Vẽ hình chữ nhật. Xác nhận khi đổi vùng đang dùng. Nút bút chì đổi tên; Sửa ranh giới chỉnh vùng. Trên điện thoại, vẽ xong tự trở lại phần tìm ảnh."
        },
        {
          "icon": "image",
          "title": "Lọc và chọn ảnh",
          "text": "Chọn bộ sản phẩm và khoảng ngày UTC rồi bấm Tìm ảnh. Giới hạn mây chỉ có với ảnh quang học. Bấm kết quả để xem thông tin; đánh dấu các ảnh cần đối chiếu."
        },
        {
          "icon": "area",
          "title": "Hiểu phạm vi ảnh",
          "text": "Lưu phạm vi vào lớp thêm ranh phủ của ảnh, không tự tải ảnh raster. Kiểm tra độ phủ cho biết phần vùng nằm trong footprint, chưa loại mây hoặc pixel thiếu dữ liệu."
        },
        {
          "icon": "layers",
          "title": "Hiển thị ảnh quang học hoặc SAR",
          "text": "Để xem raster đã có, chọn Ảnh phủ trên thanh GIS hoặc trong Lớp bản đồ của màn điều phối. Chọn đúng nguồn, ngày và kênh SAR có sẵn. Không dùng riêng màu ảnh để kết luận đường bị chặn."
        }
      ]
    },
    {
      "id": "save",
      "audience": "manager",
      "title": "Lưu và xuất",
      "image": "guide/save.jpg",
      "steps": [
        {
          "icon": "check",
          "title": "Phân biệt lưu và áp dụng",
          "text": "Sửa đối tượng trong GIS chưa đổi bản đồ điều phối cho đến khi áp dụng toàn bộ bản nháp. Khi rời GIS còn thay đổi, chọn áp dụng, bỏ bản nháp hoặc quay lại sửa."
        },
        {
          "icon": "download",
          "title": "Xuất dữ liệu GIS",
          "text": "Mở Xuất dữ liệu ở cuối bảng GIS, chọn tất cả đối tượng hoặc vùng quan tâm, rồi chọn GeoJSON/KML. Kiểm tra số đối tượng và bấm Tải tệp. Tệp GIS không thay bản sao ảnh gốc."
        },
        {
          "icon": "download",
          "title": "Xuất đánh giá",
          "text": "Trong hồ sơ địa bàn có phương án tiếp cận, dùng Xuất đánh giá để xem trước và tải kết quả. Kiểm tra thời điểm và căn cứ trước khi chia sẻ."
        },
        {
          "icon": "info",
          "title": "Dùng khi mất mạng và sao lưu",
          "text": "Gói offline chỉ có dữ liệu đã chuẩn bị; không tự có cảnh báo mới khi mất mạng. Bản web hiện lưu ghi nhận và thay đổi trên trình duyệt này. Giữ riêng ảnh gốc và xuất dữ liệu trước khi xóa dữ liệu trình duyệt hoặc đổi thiết bị."
        }
      ]
    },
    {
      "id": "residentRoads",
      "audience": "resident",
      "title": "Xem thông tin đường",
      "image": "guide/resident-roads.jpg",
      "steps": [
        {
          "icon": "map",
          "title": "Mở bản đồ hoặc tìm đường",
          "text": "Thanh dưới có Bản đồ, Tìm đường, Gửi ghi nhận và Đã gửi. Vào Tìm đường để chọn nơi đi và nơi đến. Trong xã xem đường và địa điểm; Đường chính xem tuyến đến thôn, bản."
        },
        {
          "icon": "route",
          "title": "Xem tuyến đề xuất",
          "text": "Chọn nơi đi và nơi đến, hoặc Vị trí của bạn. Bấm Xem trên bản đồ. Đường xanh là tuyến đang chọn. Nét chấm chỉ là phần nối chưa có thông tin đường đi."
        },
        {
          "icon": "blocked",
          "title": "Đọc cảnh báo trên đường",
          "text": "Biển tròn đỏ có vạch trắng là đoạn bị chặn. Tam giác vàng là cảnh báo cần kiểm tra. Chạm ký hiệu hoặc vùng sạt lở để xem thông tin. Nếu có cảnh báo, hỏi lại cán bộ hoặc đội cứu hộ trước khi đi."
        },
        {
          "icon": "fit",
          "title": "Xem vừa tuyến và vị trí",
          "text": "Chụm hai ngón để phóng bản đồ. Nút Vừa bản đồ đưa tuyến về khung nhìn; nút vị trí lấy vị trí thiết bị khi bạn cho phép. Chạm bảng thông tin dưới bản đồ để xem chi tiết tuyến."
        }
      ]
    },
    {
      "id": "residentReport",
      "audience": "resident",
      "title": "Gửi ảnh và ghi nhận",
      "image": "guide/resident-report.jpg",
      "steps": [
        {
          "icon": "image",
          "title": "Thêm ảnh",
          "text": "Vào Gửi ghi nhận. Chụp ảnh nếu thiết bị hỗ trợ hoặc chọn ảnh trong máy, tối đa 3 ảnh. Chụp rõ tình trạng đường và cảnh vật xung quanh khi có thể đứng ở nơi an toàn."
        },
        {
          "icon": "location",
          "title": "Kiểm tra nơi xảy ra",
          "text": "Kiểm tra vị trí và ngày giờ đọc được từ ảnh. Nếu ảnh thiếu thông tin hoặc vị trí chưa đúng, dùng Vị trí của tôi, chọn trên bản đồ hoặc chọn thôn, bản. Vị trí chụp có thể khác nơi xảy ra."
        },
        {
          "icon": "edit",
          "title": "Mô tả điều đã thấy",
          "text": "Ghi ngắn gọn: có đất đá, nước hay cây đổ, xe hoặc người đi bộ có qua được không. Có thể ghi âm khi thiết bị hỗ trợ. Kiểm tra thời điểm quan sát trước khi gửi."
        },
        {
          "icon": "check",
          "title": "Lưu ghi nhận",
          "text": "Bấm Gửi ghi nhận rồi kiểm tra trong Đã gửi. Bản web hiện lưu trên thiết bị này; chưa có xác nhận điều phối đã nhận chỉ từ thông báo lưu thành công."
        }
      ]
    },
    {
      "id": "residentMine",
      "audience": "resident",
      "title": "Theo dõi ghi nhận",
      "image": "guide/resident-mine.jpg",
      "steps": [
        {
          "icon": "history",
          "title": "Xem lại nội dung",
          "text": "Mở Đã gửi rồi chạm ghi nhận để xem ảnh, mô tả và vị trí đã lưu. Danh sách này thuộc tài khoản đang dùng trên trình duyệt này."
        },
        {
          "icon": "check",
          "title": "Đọc kết quả kiểm tra",
          "text": "Xem nhãn Chờ kiểm tra, Đã kiểm tra, Cần bổ sung hoặc Không sử dụng và ghi chú nếu có. Đã kiểm tra ghi nhận chưa có nghĩa đường đã thông."
        },
        {
          "icon": "edit",
          "title": "Bổ sung khi cần",
          "text": "Nếu hồ sơ còn cho sửa, mở Sửa ghi nhận, bổ sung ảnh hoặc mô tả rồi lưu. Ghi nhận sửa lại sẽ chờ kiểm tra. Giữ ảnh gốc trong máy; không xóa dữ liệu trình duyệt khi chưa sao lưu."
        }
      ]
    }
  ]
};
