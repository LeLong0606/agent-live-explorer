# Antigravity Live Explorer (Orca Plugin)

Plugin chính thống cho **Orca Desktop** (`orca-plugin.json`, Manifest v2, `trusted-worker`) giúp theo dõi trực quan theo thời gian thực khi **Antigravity agent** đọc, tạo mới hoặc chỉnh sửa file trong workspace.

## Tính năng chính

1. **Cây thư mục sống (Live File Tree):**
   * **Đang ĐỌC (`read_file`, `grep_search`, `find_by_name`):** File sáng màu **xanh dương dịu**.
   * **Đang GHI / TẠO MỚI (`edit_file`, `write_file`):** File sáng rực màu **vàng/cam** kèm **hiệu ứng loading & shimmer**.
   * **Đường dẫn nhạy cảm (`Guarded Paths`):** Cảnh báo viền **đỏ nhấp nháy** khi đụng vào `.env*`, `migrations/**`, `package.json`, `*.pem`, `*.key`.
   * **Pinned Active Bar:** Ghim tối đa 8 file đang hoạt động/vừa chạm ở đỉnh panel để quan sát nhanh.
   * **Thư mục cha thu gọn:** Hiển thị chấm màu báo hiệu khi có file bên trong đang hoạt động.
2. **Khung Live Code / Diff (Split View):**
   * Tự động đổi bố cục dọc (`< 480px`) hoặc ngang (`>= 480px`).
   * **Auto-Follow thông minh:** Chỉ tự nhảy và cuộn mượt tới vùng code thay đổi khi có `write_file` / `edit_file` / `fs_change` — **không** nhảy khi agent chỉ đọc file (`read_file`).
   * Tự động tạm dừng `Auto-Follow` khi bạn click xem thủ công một file khác.
   * **Focused Hunk Diff (`±10` dòng ngữ cảnh)** + chế độ **Full File** tô màu cú pháp bằng Shiki.
3. **An toàn & Hiệu năng:**
   * Lọc đường dẫn chuẩn hóa Windows (`isInsideWorkspace`) chống rò rỉ dữ liệu từ workspace khác.
   * Mặc định **che nội dung** các file `.env*` / secret ở tầng Worker cho tới khi bấm mở khóa.
   * Tự động bỏ qua tính diff cho file nhị phân và file `> 500KB`.
   * Tự giải phóng spinner sau tối đa `15s` nếu agent bị dừng đột ngột.
4. **Subagent Tracker & Mini Agent Desktop:**
   * Nhận diện `invoke_subagent` và gắn badge màu/Role riêng cho từng subagent trên cây thư mục, Pinned Bar và Taskbar.
   * Tab **Mini Desktop**: tự động bật **cửa sổ Code mini** (gõ live `▎`) khi sửa/tạo file và **cửa sổ PowerShell mini** khi gọi `run_command` (tự thu gọn xuống Taskbar sau `10s` khi chạy xong), giới hạn tối đa `6` cửa sổ nổi.
   * **Native Windows PowerShell Popups:** Tự động bật cửa sổ PowerShell rời (nền đen chữ xanh/vàng/cyan) chạy dòng code đang sửa hoặc lệnh đang thực thi, khóa cứng tối đa `4` cửa sổ cùng lúc và tự đóng gọn sau vài giây. Trên thanh topbar có nút **Popups: ON/OFF**, **Test Popup**, và **Kill Popups** để đóng toàn bộ ngay lập tức.
5. **Mission Control Suite (`v0.2.0`):**
   * **Token & Context Ribbon:** Thanh đo ngữ cảnh trực tiếp dưới topbar (`Ctx`, `Cache`, `Out`, `Turns`) kèm ticker hiển thị tóm tắt `thinking` mới nhất của agent (`<= 120` ký tự).
   * **Tab `Timeline`:** Hiển thị thẻ thống kê từng agent (Main & Subagents: số turn, số file đã chạm, token, model, trạng thái) và luồng sự kiện theo thời gian thực (`file`, `tool`, `thinking`, `status`).
   * **1-Click `Open` & 2-Step `Revert`:** Mở thẳng file đang xem trong Orca Editor hoặc hoàn tác nhanh thay đổi bằng `git checkout -- <file>` (có xác nhận 2 nhịp tự hủy sau `4s` và khóa bảo vệ ngoài workspace / `.git/**`).
   * **Orca Status Bar Live & Smart Notifications:** Cập nhật trạng thái realtime ở thanh đáy Orca (`live-status`, `<= 64` ký tự) và bắn thông báo Windows khi agent chạm `Guarded Paths` (cooldown `10s`) hoặc hoàn thành tác vụ dài (`>= 20s`).

## Cài đặt & Chạy trên Windows

```powershell
# 1. Cài dependencies và build
npm install
npm run build

# 2. Kiểm tra tính hợp lệ của manifest
orca plugin validate F:\Mod_antigravity

# 3. Nạp plugin vào Orca Desktop ở chế độ phát triển
orca plugin dev load F:\Mod_antigravity
orca plugin open local.antigravity-live-explorer --panel live-explorer
```

*(Lưu ý: khi nạp lần đầu, Orca sẽ in ra fingerprint và yêu cầu xác nhận `--approve <fingerprint>` cho quyền `trusted-worker`.)*

## Kiểm thử & Phát triển

```powershell
npm run typecheck   # Kiểm tra kiểu TypeScript (strict)
npm run test        # Chạy bộ unit test Vitest
npm run build       # Build dist/panel.html và dist/worker.js
```

## Khắc phục sự cố trên Windows

* **Không thấy file sáng khi Antigravity chạy:** Đảm bảo workspace đang mở trong Orca trùng với thư mục làm việc của Antigravity CLI, và thư mục `%USERPROFILE%\.gemini\antigravity-cli\brain` tồn tại.
* **Không thấy tab panel:** Chạy `orca plugin list` để kiểm tra `local.antigravity-live-explorer` đã được `enable` và `approve` chưa.
