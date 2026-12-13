# Antigravity Live Explorer (Orca Plugin)

Plugin chính thống cho **Orca Desktop** (`orca-plugin.json`, Manifest v2, `trusted-worker`) giúp theo dõi trực quan theo thời gian thực khi **Antigravity agent** đọc, tạo mới hoặc chỉnh sửa file trong workspace.

## Tính năng chính

1. **Tab `Files` — Review Cockpit, Claude Code CRUD & Active Files Dock (`v0.4.1`):**
   * **Active Files Dock cố định ở đáy tab `Files` (Zero-CLS):** Liệt kê dọc các file đang hoạt động theo thời gian thực kèm badge **`C` / `R` / `U` / `D` / `M`**, đường dẫn cha rút gọn, tên Agent và hiệu ứng loading; hỗ trợ kéo giãn chiều cao mượt (`64px`–`50%`).
   * **Hiệu ứng Claude Code Clean CRUD & Icon đơn sắc kiểu Orca:** Toàn bộ icon dùng nét mảnh đơn sắc (`1.4px`, `fill="none"`), đồng bộ hoàn chỉnh cho cả **Orca Light Theme** và **Dark Theme**:
     * **`C` (Create):** Nền xanh lá dịu + vạch trái xanh lá + shimmer + `✽ Create`.
     * **`R` (Read):** Nền xanh dương dịu + vạch trái xanh dương + thanh quét mảnh `1.5px` + `Read`.
     * **`U` (Update/Edit):** Nền **Claude Terracotta** dịu + vạch trái Terracotta + shimmer + `✽ Edit`.
     * **`D` (Delete):** Nền đỏ dịu + vạch trái đỏ + tên file gạch ngang + `Del`.
   * **Smart Smooth Auto-Scroll & Micro-animation:** Chỉ cuộn mượt (`smooth`, cooldown `350ms`) khi dòng nằm ngoài khung nhìn, tự nhường quyền cuộn `3s` khi bạn lăn chuột; chevron xoay spring, tôn trọng `prefers-reduced-motion`.
   * **Review Cockpit (`Changed Only` + `+A -D` + `Copy Changed`):** Tự động đọc `git status --porcelain` + `git diff --numstat` (và theo dõi `.git/HEAD`, `.git/index` để cập nhật ngay sau `git commit`) để lọc `Changed (N)`, hiển thị `+added -removed` + trạng thái Git (`M` / `A` / `?`), kèm nút `Copy Changed` (`Click`: Relative, `Shift+Click`: Absolute).
   * **Đường dẫn nhạy cảm (`Guarded Paths`):** Vạch trái đỏ + nhãn `guarded` + thông báo/âm thanh khi đụng vào `.env*`, `migrations/**`, `package.json`, `*.pem`, `*.key`.
   * **Click mở file & Copy Path:** Click file để mở thẳng trong **Orca Editor**; hover hiện nút **Copy Path** (`Click`: Relative Path, `Shift+Click`: Absolute Path) và chuột phải để mở menu ngữ cảnh (`Copy Relative/Absolute Path`, `Open in Orca`, `View Diff in Agents`).
2. **Tab `Agents` (Theo dõi `1..N` Subagent & Follow Code):**
   * Hiển thị **1 khung Follow Code riêng cho mỗi Agent** (`Main Agent`, `Subagent #1`, `Subagent #2`, ..., `Subagent #N`) kèm **tên Model**, đèn LED trạng thái (`Working` / `Idle`), tóm tắt `thinking`, và log lệnh PowerShell gần nhất.
   * **Lưới tự động co giãn:** `1` agent tự phóng full khung; `2` agents chia 2 cột; `3..N` agents xếp lưới `auto-fill` cuộn dọc mượt.
   * **Auto-Follow xuôi xuống đáy & khóa file khi tạm dừng:** Mỗi khung code tự gõ stream và cuộn thẳng xuống cuối file; tắt `Follow` sẽ khóa cứng file đang xem; hỗ trợ `Copy`, `Diff/Full`, `Open`, và `Revert` xác nhận 2 nhịp.
   * **Lazy Shiki Syntax Highlighting (`github-light-default` / `github-dark-default`):** Nạp Shiki core và 15 bộ ngữ pháp theo yêu cầu (`dynamic import()`), tự đồng bộ tức thì theo Light/Dark Theme của Orca qua `MutationObserver` + `orca.on('theme')`.
3. **An toàn & Hiệu năng:**
   * Lọc đường dẫn chuẩn hóa Windows (`isInsideWorkspace`) và cô lập telemetry theo từng workspace (`workspaceAffinity` + `hydrateForWorkspace`), chống trộn lẫn token/agent giữa các dự án.
   * Mặc định **che nội dung** các file `.env*` / secret ở tầng Worker cho tới khi bấm mở khóa.
   * Tự động bỏ qua tính diff cho file nhị phân và file `> 500KB`, tối ưu đọc tail `transcript_full.jsonl` chỉ khi `tool_calls` bị cắt.
   * Tự giải phóng trạng thái sau tối đa `15s` nếu agent bị dừng đột ngột.
4. **Tab `Timeline`, Quick Settings (`⚙`) & Model-Aware Context Alert (`v0.4.3`):**
   * **Token & Context Ribbon theo đúng giới hạn Model:** Tự động nhận diện giới hạn Context Window theo họ model (`Gemini 2.0/2.5/3/4` = `1M`, `Gemini 1.5 Pro` = `2M`, `Claude` = `200k` / `1M`, `GPT-5/Codex` = `400k`), hiển thị gọn `Ctx 302k/1M` kèm 2 vạch mốc vàng/đỏ trên thanh progress và tooltip đầy đủ `%`, model, ngưỡng `/compact`.
   * **Chế độ cảnh báo `Auto` chống báo động giả:** Mặc định cảnh báo thông minh trước mốc auto-compact thực tế (`Gemini`: Vàng `250k`, Đỏ `/compact` `450k` trước mốc tự nén `~500k`; `Claude 200k`: Vàng `120k`, Đỏ `160k`), đồng bộ thống nhất trên `TokenRibbon`, `StatusBar`, thông báo Windows và âm thanh.
   * **Quick Settings Popover (`⚙`):** Chỉnh trực tiếp và lưu vào `orca.storage`: `Auto-Expand Active Folders`, thông báo Windows, âm thanh Web Audio 2 nốt (kèm nút thử âm), ngưỡng tác vụ dài (`15s / 20s / 45s`), ngưỡng `/compact` (`Auto` hoặc `200k / 350k / 450k / 750k`), ghi đè trần model (`Auto / 200k / 1M / 2M`), và danh sách `Guarded Paths`.
   * **Tab `Timeline` & `Agents` theo từng Agent:** Hiển thị `Ctx/Max` riêng cho Main Agent và từng Subagent `1..N` theo đúng model của agent đó, cùng số turn, file đã chạm, `Out` và luồng sự kiện thời gian thực (`file`, `tool`, `thinking`, `status`).
   * **Orca Status Bar Live & Smart Notifications:** Cập nhật trạng thái realtime ở thanh đáy Orca (`live-status`, `<= 64` ký tự) và bắn thông báo Windows + âm thanh nhẹ (nếu bật) khi agent chạm `Guarded Paths` (cooldown `10s`), vượt ngưỡng Context, hoặc hoàn thành tác vụ dài.

## Cài đặt tự động 1-Click (Khuyên dùng — không cần Node.js)

Tải mã nguồn về (Download ZIP trên GitHub hoặc `git clone`), giải nén rồi chạy đúng **1 file** theo hệ điều hành của bạn. Trình cài đặt sẽ **tự quét tìm Orca IDE** (`PATH`, thư mục cài chuẩn, Registry), tự bật Orca nếu chưa mở, dùng sẵn bản build `dist/` (không cần cài Node.js/npm), hiển thị rõ danh sách quyền `trusted-worker` để bạn xác nhận `[Y/n]`, cài thẳng vào Orca và mở sẵn panel **Antigravity Live**:

* **Windows:** Click đúp vào **[`install.bat`](./install.bat)** (hoặc chạy `install.bat` trong PowerShell/CMD).
* **macOS / Linux:** Mở Terminal trong thư mục vừa tải và chạy:
  ```bash
  chmod +x install.sh && ./install.sh
  ```

### Các tùy chọn dòng lệnh của trình cài đặt

| Cờ (Windows / macOS / Linux) | Tác dụng |
|---|---|
| *(mặc định, không cờ)* | Cài đặt chuẩn vào Orca (`orca plugin install`) — **xóa thư mục tải về plugin vẫn chạy bình thường**. |
| `--dev` | Nạp chế độ phát triển (`orca plugin dev load`) — liên kết trực tiếp thư mục source để tự reload khi sửa code. |
| `--uninstall` | Gỡ sạch plugin khỏi Orca (tự nhận diện bản chuẩn hay `--dev`). |
| `--check-only` | Chỉ quét tìm Orca IDE và kiểm tra môi trường (`dist/`, Orca Runtime), không ghi thay đổi. |
| `--orca-path <path>` | Chỉ định thủ công đường dẫn cài đặt Orca nếu bạn cài vào ổ đĩa tùy chỉnh (vd. `D:\Apps\Orca`). |
| `--help` | Hiển thị hướng dẫn các cờ hỗ trợ. |

> **Mẹo cài nhanh 1 dòng (nếu đã có `orca` trong `PATH` và quyền truy cập repo):**
> ```powershell
> orca plugin install LeLong0606/antigravity-live-explorer
> ```

## Cài đặt thủ công cho lập trình viên (Dev)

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
