# iOS Location Spoofer

Bộ công cụ giả lập GPS cho iOS **không cần jailbreak**, gồm 2 chế độ:

| Chế độ | Cơ chế | Hỗ trợ iOS | Ghi chú |
|---|---|---|---|
| **DVT/RSD Userspace Tunnel** *(PC/Mac)* | Apple Developer Location Simulation (`pymobiledevice3`) + Web/Desktop Map Picker | iOS 15 – 26+ (mọi Trust Asset Version) | Chạy qua USB hoặc Wi-Fi RemotePairing, không cần quyền Admin |
| **App iOS độc lập (`.tipa` / `.ipa`)** | `CLSimulationManager` + `WKWebView` (cài qua TrollStore) | iOS 15.0 – 16.6.1 (hỗ trợ TrollStore) | Chạy thẳng trên iPhone (4G/Wi-Fi), không cần PC hay VPN, tự build qua GitHub Actions |
| **Shadowrocket Module** | MITM `/clls/wloc` + Web Picker tại `https://loc.spoofer` | Chỉ máy **Trust Asset Version <= 1013** hoặc đã **Jailbreak** | Nhập thẳng bằng link raw GitHub trong Shadowrocket |

> ⚠️ **Lưu ý quan trọng về Shadowrocket & `gs-loc.apple.com`:**
> Apple đã cập nhật `PKITrustStore` nền (**Trust Asset Version >= 1014**, từ 11/2026), áp dụng certificate pinning cứng trong `pinningrules.sqlite3` cho `gs-loc.apple.com` và `gs-loc-cn.apple.com`. Trên máy chưa jailbreak chạy Trust Asset >= 1014, mọi module MITM `/clls/wloc` (Shadowrocket, Surge, Loon, QX, Stash) sẽ bị `trustd` từ chối chứng chỉ — hãy dùng **Chế độ 1 (DVT/RSD)**.

---

## Chế độ 1: DVT/RSD Userspace Tunnel (Hoạt động trên mọi iOS hiện tại)

### Chuẩn bị
1. **Windows**: Cài Apple Devices hoặc iTunes để có driver `usbmuxd`.
2. **iPhone**: Bật `Settings -> Privacy & Security -> Developer Mode`, khởi động lại máy, cắm cáp USB và nhấn **Trust**.
3. **Python >= 3.10**.

### Cài đặt và khởi chạy (Desktop App hoặc Web)

**1. Chạy từ mã nguồn (Python >= 3.10):**

```powershell
git clone https://github.com/anakyl88/ios-location-spoofer.git
cd ios-location-spoofer
python -m venv .venv
.\.venv\Scripts\pip install -r requirements-desktop.txt
.\.venv\Scripts\python desktop_launcher.py
```

*(Hoặc chạy chế độ Web/LAN server thuần: `.\.venv\Scripts\python cli.py serve` -> mở `http://127.0.0.1:8765` trên PC hoặc `http://<IP-LAN-PC>:8765` trên Safari iPhone.)*

**2. Tự động kiểm tra trên app (không cần gõ lệnh):**
- Thanh trạng thái 3 bước tự kiểm tra: **Driver Apple (`usbmuxd`)** -> **iPhone USB / Trust** -> **Developer Mode**.
- Thiếu driver Apple: bấm **Cài Driver Apple** để tự tải và cài `AppleMobileDeviceSupport64.msi` từ Apple.
- Chưa bật Developer Mode: bấm **1-Click Hiện/Bật Dev Mode** (`AmfiService`).

**3. Đóng gói file `.exe` / bộ cài `Setup.exe` cho Windows:**

```powershell
.\scripts\build_windows.ps1
```

Xuất ra `dist\iOSLocationSpoofer\iOSLocationSpoofer.exe` (và `dist\iOSLocationSpoofer-Setup.exe` nếu máy có cài Inno Setup 6 với [installer.iss](installer/installer.iss)).

- Hỗ trợ: Teleport, dán trực tiếp `lat, lon` hoặc link Google Maps, chuyển đổi `WGS-84 / GCJ-02 / BD-09`, đổi nền bản đồ (OSM / Vệ tinh / Dark), bám đường phố thật (OSRM), Joystick (`WASD` / mũi tên), Random Drift, phát lộ trình / nạp file `.gpx`, Favorites & History kèm ghi chú địa điểm (SQLite).

### Lệnh CLI nhanh

```powershell
.\.venv\Scripts\python cli.py devices
.\.venv\Scripts\python cli.py set 21.028511 105.804817 --drift 1.8
.\.venv\Scripts\python cli.py gpx route.gpx --speed 1.4 --loop
.\.venv\Scripts\python cli.py clear
```

---

## Chế độ 3: App iOS độc lập `.tipa` / `.ipa` cho TrollStore (Không cần PC)

Mã nguồn app iOS nằm trong `ios-app/` (SwiftUI + `WKWebView` + `CLSimulationManager`), giữ nguyên giao diện Google Maps, OSRM, GPX, Favorites và **Lịch sử kèm ghi chú địa điểm**.

### Lấy file `.tipa` tự động qua GitHub Actions
1. Push nhánh `main` lên GitHub (`git push`).
2. Vào tab **Actions** trên GitHub -> chọn workflow **Build iOS TrollStore TIPA/IPA** (tự chạy khi push hoặc bấm **Run workflow**).
3. Tải artifact **`iOSLocationSpoofer-iOS`** -> giải nén lấy **`iOSLocationSpoofer.tipa`** -> mở trong **TrollStore** trên iPhone để cài vĩnh viễn.

---

## Chế độ 2: Shadowrocket Module (Trust Asset <= 1013 hoặc Jailbreak)

### Link Import Module

```text
https://raw.githubusercontent.com/anakyl88/ios-location-spoofer/main/shadowrocket/ios-location-spoofer.sgmodule
```

### Cách dùng
1. Mở **Shadowrocket** -> **Config** -> bật **HTTPS Decryption** -> cài và bật Full Trust cho CA certificate (`Settings -> General -> About -> Certificate Trust Settings`).
2. Vào **Config -> Modules -> `+` -> From URL** và dán link `.sgmodule` ở trên, bật module.
3. Mở Safari trên iPhone truy cập `https://loc.spoofer/` để chọn tọa độ trên bản đồ và nhấn **Đặt vị trí** (tọa độ được lưu trực tiếp trong `$persistentStore` của Shadowrocket).
4. Bật/tắt **Location Services** (hoặc bật tắt Airplane Mode) để iOS làm mới vị trí.

> Lưu ý kỹ thuật: Chế độ DVT gắn cờ hệ thống `CLLocationSourceInformation.isSimulatedBySoftware = true`.
