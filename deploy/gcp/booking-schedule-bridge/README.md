# Booking 後台手動重算發布

正式後台開啟 `BOOKING_RULES_SERVICE_ENABLED=true` 時，透過專用 socket 送出 `recompute`。原來的後台權限驗證仍由 Booking 執行。宿主上的固定代理只接受 `preview`、`recompute`，只向 `booking-recompute` 取得對應數字。憑證留在宿主記憶體。socket 僅掛入本次受信任的 Booking 核心。

管理者須使用已審核的固定 commit 取出這個目錄，以 Linux LF 格式執行。將封存檔經 SSH stdin 傳入正式機臨時目錄，設定 trap 在結束時清除該目錄。

1. 確認 VM 服務身分可呼叫 private booking-recompute，且服務已通過正式預覽。
2. 宿主執行 `sh install.sh install`，會安裝固定 Python 代理、兩個 systemd unit 與 tmpfiles 設定。宿主 socket 的父目錄為 root:0700，其子目錄供唯讀掛載。socket 僅允許容器的 UID 1000 使用。
3. 管理者在本機從同一 commit 執行後端建置。本次 `dist/index.js` 的 SHA-256 是 `bf7827e567498f62d0aaef6ac020ea055573e3b143643811d8ecc3f08b6017dd`。由受信任建置管道將該檔包入 `booking-control/booking-core-patch` 下的固定映像。映像根目錄同時包含 `public -> /app/dist/public` 與 `google-service-account.json -> /app/dist/google-service-account.json` 兩個符號連結。
4. 正式主機拉取該固定 digest，執行 `python3 release.py stage <完整映像地址@sha256:...>`。切換程式核對目前版本、單獨核對 image mount 的程式 SHA、保留原核心的唯讀及網路限制，然後驗證候選回應及 socket 的唯讀預覽。重跑前先核對候選是否已建立。
5. 確認預覽成功後執行 `python3 release.py activate`。成功後從外部檢查 `/book/checkout` 和 `/admin` 的發行版本 `bf7827e56749`。舊容器保留用於回復。
6. 回復時執行 `python3 release.py rollback`，再驗證舊版 `c46f343581be`。停止使用代理時執行 `sh install.sh disable`。若已切回舊核心，定時排程的狀態應單獨核對。

正式切換的還原檔位於 `/var/lib/oneplace/booking-core-bf7827e56749/before.caddy`。備份只含 Caddy 設定。
