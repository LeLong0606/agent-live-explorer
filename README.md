# Agent Live Explorer (Orca Plugin — Antigravity · Claude Code · Codex CLI)

Plugin chính thống cho **Orca Desktop** (`orca-plugin.json`, Manifest v2, `trusted-worker`) giúp theo dõi trực quan theo thời gian thực khi **Antigravity**, **Claude Code**, hoặc **OpenAI Codex CLI** đọc, tạo mới, chỉnh sửa hoặc xóa file trong workspace — hỗ trợ chạy song song nhiều CLI và `1..N` Subagents.

## Ma trận hỗ trợ đa-CLI (`v0.5.0`)

| Tính năng | Antigravity CLI | Claude Code | OpenAI Codex CLI |
|---|---|---|---|
| **Nguồn đọc dữ liệu cục bộ** | `~/.gemini/antigravity-cli/brain/` + Orca Hooks | `~/.claude/projects/` + Orca Hooks | `~/.codex/sessions/YYYY/MM/DD/` + Orca Hooks |
| **Cây thư mục CRUD (`C/R/U/D`) & Active Files Dock** | Đầy đủ | Đầy đủ (`Read/Edit/Write/...`) | Đầy đủ (`apply_patch` Add/Update/Delete) |
| **Live Diff & Follow Code (`1..N` Agents)** | Đầy đủ | Đầy đủ | Đầy đủ |
| **Công thức Context Window chuẩn hãng** | `Input + Cache Read` (`1M`/`2M`) | `Input + Cache Read + Cache Create` (`200k`/`1M`) | `Input` (`cached` là tập con, `200k`/`400k`) |
| **Thinking Ticker & Terminal Logs** | Đầy đủ | Đầy đủ (`thinking` + `Bash`) | Đầy đủ (`agent_reasoning` + `shell_command`) |
| **Hoạt động khi không cài CLI khác** | Im lặng `0` lỗi | Im lặng `0` lỗi | Im lặng `0` lỗi |

## Tính năng chính

1. **Tab `Files` — Review Cockpit, Claude Code Clean CRUD & Active Files Dock:**
   * **Active Files Dock cố định ở đáy tab `Files` (Zero-CLS):** Liệt kê dọc các file đang hoạt động theo thời gian thực kèm badge **`C` / `R` / `U` / `D` / `M`**, đường dẫn cha rút gọn, tên Agent và hiệu ứng loading; hỗ trợ kéo giãn chiều cao mượt (`64px`–`50%`).
   * **Hiệu ứng Claude Code Clean CRUD & Icon đơn sắc kiểu Orca:** Toàn bộ icon dùng nét mảnh đơn sắc (`1.4px`, `fill="none"`), đồng bộ hoàn chỉnh cho cả **Orca Light Theme** và **Dark Theme**:
     * **`C` (Create):** Nền xanh lá dịu + vạch trái xanh lá + shimmer + `✽ Create`.
     * **`R` (Read):** Nền xanh dương dịu + vạch trái xanh dương + thanh quét mảnh `1.5px` + `Read`.
     * **`U` (Update/Edit):** Nền **Claude Terracotta** dịu + vạch trái Terracotta + shimmer + `✽ Edit`.
     * **`D` (Delete):** Nền đỏ dịu + vạch trái đỏ + tên file gạch ngang + `Del`.
   * **Review Cockpit (`Changed Only` + `+A -D` + `Copy Changed`):** Tự động đọc `git status --porcelain` + `git diff --numstat` (và theo dõi `.git/HEAD`, `.git/index`) để lọc `Changed (N)`, hiển thị `+added -removed` + trạng thái Git (`M` / `A` / `?`), kèm nút `Copy Changed` (`Click`: Relative, `Shift+Click`: Absolute).
   * **Đường dẫn nhạy cảm (`Guarded Paths`):** Vạch trái đỏ + nhãn `guarded` + thông báo/âm thanh khi đụng vào `.env*`, `migrations/**`, `package.json`, `*.pem`, `*.key`.
2. **Tab `Agents` (Theo dõi đồng thời Antigravity / Claude Code / Codex & `1..N` Subagents):**
   * Hiển thị **1 khung Follow Code riêng cho mỗi Agent** kèm badge nhà cung cấp đơn sắc (`Antigravity` / `Claude` / `Codex`), **tên Model**, tỷ lệ `Ctx/Max` riêng, đèn LED trạng thái, tóm tắt `thinking`, và log lệnh terminal gần nhất.
   * **Lazy Shiki Syntax Highlighting (`github-light-default` / `github-dark-default`):** Tự đồng bộ tức thì theo Light/Dark Theme của Orca qua `MutationObserver` + `orca.on('theme')`.
3. **Tab `Timeline`, Quick Settings (`⚙`) & Model-Aware Context Alert:**
   * **Token & Context Ribbon theo đúng giới hạn Model:** Tự động nhận diện giới hạn Context Window theo họ model (`Gemini 2.0/2.5/3/4` = `1M`, `Gemini 1.5 Pro` = `2M`, `Claude` = `200k`/`1M`, `GPT-5/Codex` = `400k`), hiển thị gọn `Ctx 302k/1M` kèm **2 vạch mốc vàng/đỏ** và tooltip đầy đủ provider, model, `%`, ngưỡng `/compact`.
   * **Quick Settings Popover (`⚙`):** Bật/tắt từng nguồn **`CLI Sources`** (`Antigravity` / `Claude Code` / `Codex`), chọn chế độ cảnh báo `/compact` (`Auto` hoặc `200k / 350k / 450k / 750k`), ghi đè trần model (`Auto / 200k / 1M / 2M`), thông báo Windows, âm thanh 2 nốt và `Guarded Paths`.
4. **An toàn & Cô lập Workspace:**
   * Lọc đường dẫn chuẩn hóa Windows (hỗ trợ đầy đủ đường dẫn có dấu cách như `F:\Agent Live Explorer`) và cô lập telemetry theo từng workspace cho cả 3 nhà cung cấp.
   * Mặc định **che nội dung** các file `.env*` / secret ở tầng Worker cho tới khi bấm mở khóa.

## Cài đặt tự động 1-Click (Khuyên dùng — không cần Node.js)

Tải mã nguồn về (Download ZIP trên GitHub hoặc `git clone`), giải nén rồi chạy đúng **1 file** theo hệ điều hành của bạn. Trình cài đặt sẽ **tự quét tìm Orca IDE**, tự động gỡ phiên bản tên cũ `local.antigravity-live-explorer` (nếu có) để tránh trùng 2 tab, tự bật Orca nếu chưa mở, dùng sẵn bản build `dist/` (không cần Node.js/npm), hiển thị rõ danh sách quyền `trusted-worker` để bạn xác nhận `[Y/n]`, cài thẳng vào Orca và mở sẵn panel **Agent Live**:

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
> orca plugin install LeLong0606/agent-live-explorer
> ```

## Cài đặt thủ công cho lập trình viên (Dev)

```powershell
# 1. Cài dependencies và build
npm install
npm run build

# 2. Kiểm tra tính hợp lệ của manifest
orca plugin validate "F:\Agent Live Explorer"

# 3. Nạp plugin vào Orca Desktop ở chế độ phát triển
orca plugin dev load "F:\Agent Live Explorer"
orca plugin open local.agent-live-explorer --panel live-explorer
```

*(Lưu ý: khi nạp lần đầu, Orca sẽ in ra fingerprint và yêu cầu xác nhận `--approve <fingerprint>` cho quyền `trusted-worker`.)*

## Kiểm thử & Phát triển

```powershell
npm run typecheck   # Kiểm tra kiểu TypeScript (strict)
npm run test        # Chạy bộ unit test Vitest (Antigravity + Claude Code + Codex + Installer)
npm run build       # Build dist/panel.html và dist/worker.js
```

## Khắc phục sự cố trên Windows

* **Không thấy file sáng khi Agent chạy:** Đảm bảo workspace đang mở trong Orca trùng với thư mục làm việc của CLI bạn đang dùng (`~/.gemini/antigravity-cli/brain`, `~/.claude/projects`, hoặc `~/.codex/sessions`), và nguồn tương ứng đang bật trong `⚙ -> CLI Sources`.
* **Không thấy tab panel:** Chạy `orca plugin list` để kiểm tra `local.agent-live-explorer` đã được `enable` và `approve` chưa.
