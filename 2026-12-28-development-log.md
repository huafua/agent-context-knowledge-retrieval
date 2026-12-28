# 2026-12-28｜SuperAgent Python Chat 開發與測試記錄

本記錄延續 [2026-12-26 開發與測試記錄](2026-12-26-development-log.md)，整理第 07 節 Chat 的開發、部署、問題處理與驗證。真實模型測試由使用者操作；不記錄憑據、代理認證或完整環境設定。

## 1. 開發與測試環境

| 項目 | 環境與用途 |
| --- | --- |
| 工作區 | Windows `D:\SuperAgent\superagent_python`；Docker Engine 與 Compose 在 WSL 執行 |
| 後端 | FastAPI、SQLAlchemy、Alembic；Windows Python 3.12.14 執行單元測試，Docker 映像使用 Python 3.14.4 |
| 前端 | React／TypeScript／Nginx；Windows Node 26 執行測試，前端映像使用 Node 22.13.1 |
| 資料庫 | MySQL 8.0.41；資料遷移與並發另在可丟棄的獨立測試庫驗證 |
| 執行環境 | WSL Ubuntu 26.04.1、Docker Engine 29.10.1、Compose v5.8.1；容器內 Local Runtime 不等於宿主機或 Docker Runtime 插件 |
| 模型 | 本機 Compose 設定為 Claude CLI／Local，使用既有 DeepSeek 設定；Mock 用於離線測試 |
| 安全邊界 | 固定本地開發身份、前端綁定 loopback；不是登入、多租戶或公開服務的安全方案 |

自動化測試與 Mock 演示使用獨立資料庫、容器及工作區；未為驗收自動發送付費模型請求。真實 Claude Chat 由使用者在已部署的 Compose 頁面自行測試。

## 2. 問題、解決方案與結果

| 問題或風險 | 處理與結果 |
| --- | --- |
| 同一會話重複發送可能建立多組消息或重複啟動 CLI | 在同一短事務內鎖定 Session、建立兩條消息及 pending Run；衝突返回 409，不同會話可並行 |
| 執行中斷線、切換或關頁不應中止後台保存 | Chat 後台單獨消費 Runtime；SSE 只讀展示佇列。隔離 Mock 測試實際關閉分頁後，後台仍完成並保存結果與用量 |
| 慢客戶端可能無限制堆積事件 | 展示佇列預設最多 128 個事件及 1 MiB，先達者生效；滿載只關閉展示，後台繼續排空。兩種上限均以 Mock Runtime 驗證結果與用量仍可保存 |
| 最終保存失敗或後台出現未預期錯誤 | 顯示 `save_failed` 並阻止續聊；最多重試資料庫保存三次，不重跑 CLI。未預期任務異常會記錄並保持阻止，不回傳成功狀態 |
| 停止請求與 Runtime 句柄發布可能競爭 | 保留待取消標記；句柄尚未發布時避免啟動或在取得後取消。斷線後停止會查詢保存狀態，不把「已受理」當成「已退出」 |
| CLI 已啟動但缺少可恢復引用，或資源清理無法確認 | 保留歷史並將會話設為 `blocked`；不默默新建 CLI 會話或回退執行環境。管理清理重試只適用於同一進程仍持有句柄的情況 |
| 服務重啟時舊執行與資源狀態可能未知 | 遺留 pending／running 標記為 `failed/service_interrupted`，保守阻止續聊，不自動重跑或僅憑修改資料庫解除 |
| Nginx 緩衝可能讓串流變成一次性回覆，Origin 校驗也需要埠號 | Chat 路由關閉代理緩衝、調整讀取逾時並轉發原始 Host；Vite 和 Nginx 均在隔離慢輸出測試中確認逐段到達 |
| 模型輸出與日誌可能帶有 HTML、路徑或敏感資料 | 前端以文字呈現；API 回傳安全錯誤，不向瀏覽器暴露 Runtime／CLI 識別、工作區路徑或憑據 |
| Claude 終態用量不一定等於供應商帳單或可相加的增量 | 保存有來源的可用欄位；未知語義標為 `claude_result_unverified_semantics`，不自行推算帳單。Mock 用量標為測試資料 |
| 舊容器工作區與 Claude HOME 原本沒有持久卷 | 部署前備份資料庫、設定、舊容器及兩個目錄；將原資料複製並核對後，再掛載專用持久卷，未自動清除舊資料 |
| 舊前端容器監聽所有網卡 | 重建後前端綁定 `127.0.0.1:8080`；後端不直接對外發布連接埠 |
| Docker 建置內容可能包含本機 `.env` 或工作區 | 新增白名單式 `.dockerignore`，驗證映像所需檔案包含在內，而本機環境、工作區與憑據不進入建置內容 |
| Windows 測試跳過 POSIX／Docker 項目，不能視為通過 | 另在 WSL 執行 Runtime／Docker Mock 回歸，並以獨立 MySQL 測試遷移與並發 |

本機遷移的工作區與 HOME 卷在複製資料前由 Docker 建立，Compose 可能提示它們不是由 Compose 建立；目前已確認服務使用這些卷。不要為消除提示刪除卷。備份含敏感設定及使用者資料，應限制存取並依本機備份政策管理。

## 3. 測試與驗證

| 驗證 | 結果與範圍 |
| --- | --- |
| Windows 後端 | 53 passed、26 skipped；跳過不等於通過，另有既有 Starlette／httpx 棄用警告 |
| WSL Runtime／Docker Mock | 34 項通過 |
| 隔離 MySQL | 空庫遷移、`alembic check`、複合外鍵、同會話並發與跨會話並行通過 |
| 前端 | SSE 測試 3 項、建置通過；Node 22.13.1 映像建置與相同 SSE 測試通過 |
| 斷線與上限 | 隔離 Edge 自動化在執行中關閉分頁，Mock 後台仍保存；真實 Mock CLI 的事件數及位元組滿載後仍保存最終結果與用量。位元組測試提高事件上限以單獨觸發 1 MiB |
| 實際部署 | 經備份後遷移至 `0002_chat`；資料庫 schema 檢查、服務 readiness、Chat API 與頁面通過 |
| 真實 Claude Chat | 使用者確認兩輪續聊與刷新歷史，並觀察到逐段輸出；取消後檢查到 Runtime `cancelled`、無清理錯誤、原程序組不存在 |

真實 CLI 畫面曾顯示第一輪 input 86／output 77、第二輪 input 106／output 41；來源與累計語義仍未核實，數值不能當成供應商帳單。關頁與滿載使用隔離 Mock 自動化，未以真實 Claude 重測，也不是人工關頁演示。

## 4. 最終產出

- [Chat 資料模型](backend/app/db/models.py)與 [Alembic 遷移](backend/migrations/versions/0002_create_chat_tables.py)：Session、CLI 關聯、Run、Message 與 Usage。
- [Chat 服務](backend/app/chat/)與 [HTTP／SSE API](backend/app/api/chat.py)：提交、歷史、續聊、停止、有界佇列、保存失敗處理及保守恢復。
- [Chat 工作台](frontend/src/ChatWorkspace.tsx)及 SSE 解析器：會話列表、新建、發送、串流、停止、刷新與安全文字顯示。
- [Compose](docker-compose.yml)、[Nginx](frontend/nginx.conf)、[設定範例](.env.example)與 [README](README.md)：loopback、持久卷、代理設定、操作方法與限制。
- 自動化測試涵蓋並發、錯誤、停止、恢復、SSE 分片、佇列上限及用量；真實模型帳單、多人認證與跨機恢復不在本次保證範圍。

## 5. 查看效果與注意事項

目前本機 Compose 已部署 Chat，可在 `http://localhost:8080` 新建會話並發送訊息。Claude／DeepSeek 請求可能產生費用；CLI 的每輪限額不等於已核實的供應商帳單硬性上限。一般操作不要刪除 MySQL、工作區或 Claude HOME 命名卷，也不要將 `.env`、備份、令牌或代理認證提交至版本控制。
