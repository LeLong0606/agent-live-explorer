# Antigravity Live Explorer (Orca Plugin)

Plugin chính thống cho **Orca Desktop** (`orca-plugin.json`, Manifest v2, `trusted-worker`) giúp theo dõi trực quan theo thời gian thực khi **Antigravity agent** đọc, tạo mới hoặc chỉnh sửa file trong workspace.

## Tính năng chính

1. **Tab `Files` — Review Cockpit & Fluid Motion (`v0.4.0`, phong cách Claude Code Minimalist):**
   * **Zero-CLS Pinned Bar & Smart Smooth Auto-Scroll:** Thanh ghim file đang chạy khóa cố định chiều cao `32px` (1 hàng ngang không nhảy layout); tự động cuộn mượt (`smooth`, cooldown `350ms`) chỉ khi dòng nằm ngoài khung nhìn và tự nhường quyền cuộn `3s` khi bạn lăn chuột.
   * **Micro-animation mượt mà:** Chevron xoay spring, chuyển trạng thái `240ms`, tab fade `140ms`, tôn trọng `prefers-reduced-motion`.
   * **Review Cockpit (`Changed Only` + `+A -D` + `Copy Changed`):** Tự động đọc `git status --porcelain` + `git diff --numstat` (throttled `400ms`) để lọc nhanh `Changed (N)`, hiển thị `+added -removed` và trạng thái Git (`M` / `A` / `D` / `?`) ở mép phải, kèm nút `Copy Changed` (`Click`: Relative, `Shift+Click`: Absolute).
   * **Đang ĐỌC (`read_file`, `grep_search`, `Select-String`):** Tên file shimmer mượt + ký hiệu `· read`.
   * **Đang GHI / TẠO MỚI (`edit_file`, `write_file`):** Nền ấm mỏng **Claude Terracotta (`#d97757`)** + vạch trái `2px` + biểu tượng xoay `✽ edit` / `✽ new`.
   * **Đường dẫn nhạy cảm (`Guarded Paths`):** Vạch trái đỏ + nhãn `guarded` khi đụng vào `.env*`, `migrations/**`, `package.json`, `*.pem`, `*.key`.
   * **Click mở file & Copy Path:** Click file để mở thẳng trong **Orca Editor**; hover hiện nút **Copy Path** (`Click`: Relative Path, `Shift+Click`: Absolute Path) và chuột phải để mở menu ngữ cảnh (`Copy Relative/Absolute Path`, `Open in Orca`, `View Diff in Agents`).
2. **Tab `Agents` (Theo dõi `1..N` Subagent & Follow Code):**
   * Hiển thị **1 khung Follow Code riêng cho mỗi Agent** (`Main Agent`, `Subagent #1`, `Subagent #2`, ..., `Subagent #N`) kèm **tên Model**, đèn LED trạng thái (`Working` / `Idle`), tóm tắt `thinking`, và log lệnh PowerShell gần nhất.
   * **Lưới tự động co giãn:** `1` agent tự phóng full khung; `2` agents chia 2 cột; `3..N` agents xếp lưới `auto-fill` cuộn dọc mượt.
   * **Auto-Follow xuôi xuống đáy:** Mỗi khung code tự gõ stream và cuộn thẳng xuống cuối file; hỗ trợ nút `Copy`, `Diff/Full`, `Open`, và `Revert` xác nhận 2 nhịp.
   * **Lazy Shiki Syntax Highlighting (`v0.4.0`):** Nạp Shiki core và 15 bộ ngữ pháp theo yêu cầu (`dynamic import()`), giúp bundle khởi tạo ban đầu nhẹ và mở panel tức thì.
3. **An toàn & Hiệu năng:**
   * Lọc đường dẫn chuẩn hóa Windows (`isInsideWorkspace`) chống rò rỉ dữ liệu từ workspace khác.
   * Mặc định **che nội dung** các file `.env*` / secret ở tầng Worker cho tới khi bấm mở khóa.
   * Tự động bỏ qua tính diff cho file nhị phân và file `> 500KB`.
   * Tự giải phóng trạng thái sau tối đa `15s` nếu agent bị dừng đột ngột.
4. **Tab `Timeline`, Quick Settings (`⚙`) & Context Alert (`v0.4.0`):**
   * **Token & Context Ribbon + `/compact` Alert:** Thanh đo ngữ cảnh trực tiếp dưới topbar (`Ctx`, `Cache`, `Out`, `Turns`) tự đổi màu theo tỷ lệ ngữ cảnh (`< 60%` dịu → `60–80%` hổ phách → `>= ngưỡng cảnh báo` đỏ Terracotta + nhãn `/compact` và thông báo 1 lần).
   * **Quick Settings Popover (`⚙`):** Chỉnh trực tiếp và lưu vào `orca.storage`: bật/tắt thông báo Windows, bật/tắt âm thanh Web Audio 2 nốt (kèm nút thử âm), ngưỡng tác vụ dài (`15s / 20s / 45s`), ngưỡng cảnh báo Context (`120k / 160k / 180k`), và danh sách `Guarded Paths`.
   * **Tab `Timeline`:** Hiển thị thẻ thống kê từng agent (Main & Subagents: số turn, số file đã chạm, token, model, trạng thái) và luồng sự kiện theo thời gian thực (`file`, `tool`, `thinking`, `status`).
   * **Orca Status Bar Live & Smart Notifications:** Cập nhật trạng thái realtime ở thanh đáy Orca (`live-status`, `<= 64` ký tự) và bắn thông báo Windows + âm thanh nhẹ (nếu bật) khi agent chạm `Guarded Paths` (cooldown `10s`), vượt ngưỡng Context, hoặc hoàn thành tác vụ dài.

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
