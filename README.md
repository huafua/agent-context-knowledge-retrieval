# SuperAgent Python

SuperAgent 課程專案，使用 Python 3.12–3.14、FastAPI、MySQL 8.0 和 React/TypeScript；包含第 05 節工程基礎、第 06 節插件化 CLI Runtime 及第 07 節本地 Chat。

| 範圍 | 目前狀態 |
| --- | --- |
| 第 05 節 | 瀏覽器 → API → MySQL、健康檢查、Alembic、Compose |
| 第 06 節 | Runtime 句柄、事件、結果、取消／超時、有界輸出、資源清理、Mock／Claude 適配及 Local／Docker 插件 |
| 第 07 節 | 固定本地身份的 Chat 會話、MySQL 歷史、SSE 回覆、停止及保守恢復 |
| 額外接入 | 帶 Bearer 授權的 Runtime HTTP/SSE API；本機 Compose 已驗證 Claude CLI → DeepSeek 真實執行 |
| 後續章節 | 尚未接入帳號、持久化任務、調度或 Worker；Chat 不會在重啟後重跑中斷的請求 |

程式與設定範例預設關閉 Chat 和 Runtime HTTP API，並使用 Mock／Local；本機 Claude 部署由 Git 忽略的 `.env` 顯式啟用，克隆倉庫不會自動取得憑據或呼叫付費模型。新設定須遷移資料庫並重新啟動服務後才會生效，不代表現有容器已更新。

第 05／06 節的開發、問題與測試證據見 [2026-12-26 開發與測試記錄](2026-12-26-development-log.md)；第 07 節 Chat 見 [2026-12-28 開發與測試記錄](2026-12-28-development-log.md)。

## 環境需求

- Python 3.12–3.14 與 [uv](https://docs.astral.sh/uv/)；Docker 後端固定使用 Python 3.14.4
- Node.js 22 與 npm
- Docker Engine 與 Docker Compose 外掛（僅 Compose 部署需要）

本次實測環境為 Windows Python 3.12.14／Node.js 26.12.1，以及 WSL Ubuntu 26.04.1／Python 3.14.4／Docker Engine 29.10.1／Compose v5.8.1。Frontend 建置映像使用 Node.js 22.13.1，backend 使用 Python 3.14.4；不要混同本機與映像版本。Docker 在 WSL，本文 Docker 命令應在 WSL 終端執行，或使用已有 Docker CLI 的其他開發環境。Local Runtime 的 POSIX 進程組驗證在 WSL 執行，不在 Windows 原生環境驗收。

## 本地開發設定

在專案根目錄建立本地環境檔：

```powershell
Copy-Item .env.example .env
```

依本機環境修改 `.env`；若檔案已存在，請勿以範例覆蓋。範例值僅供本機開發，不能用於公開部署。`DB_PORT` 是 MySQL 映射到主機的連接埠，預設為 `3307`。

## 本機啟動前後端

啟動 MySQL，並等待健康檢查狀態變成 `healthy`：

```powershell
docker compose up -d mysql
docker compose ps
```

安裝後端依賴；修改依賴後使用同一命令更新鎖檔：

```powershell
uv sync --project backend
```

遷移會修改資料庫結構；對已有資料的資料庫先備份並確認目標，勿對正在使用的資料庫直接套用未驗證的變更。從專案根目錄執行遷移並啟動 API：

```powershell
uv run --project backend alembic -c backend/alembic.ini upgrade head
uv run --project backend uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000 --no-access-log
```

在另一個終端機啟動前端：

```powershell
Set-Location frontend
npm ci
npm run dev
```

開啟終端機顯示的 Vite 網址（通常是 `http://localhost:5173`）。Vite 會將 `/api` 代理到本機後端。API 端點：

- `GET /api/v1/health/live`：存活檢查，不檢查 MySQL。
- `GET /api/v1/health/ready`：檢查資料庫連線並執行輕量查詢。

執行後端測試：

```powershell
uv run --project backend pytest backend/tests
```

建置前端：

```powershell
Set-Location frontend
npm run build
```

## Docker Compose 部署

先依上節建立 `.env`，再建置應用映像：

```powershell
docker compose build backend frontend
```

啟動 MySQL，確認健康狀態後執行遷移，再啟動後端和前端：

```powershell
docker compose up -d mysql
docker compose ps
docker compose run --rm backend uv run --no-sync alembic -c alembic.ini upgrade head
docker compose up -d backend frontend
```

後端容器使用 `DB_HOST=mysql` 和 `DB_PORT=3306`；新 Compose 設定將 MySQL 和前端連接埠綁定 loopback。開啟 `http://localhost:8080`。Nginx 會保留 `/api/` 原始路徑並轉發至後端，Chat 路由關閉代理緩衝。已運行的舊容器在重建前仍維持舊配置。

常用操作：

```powershell
docker compose logs -f mysql backend frontend
docker compose stop
docker compose down
```

`docker compose stop` 和 `docker compose down` 都會保留 MySQL、Chat 工作區及 Claude HOME 命名卷。刪除資料是另一項破壞性操作：`docker compose down --volumes`。一般重啟或測試資料庫恢復時不要使用該命令。

Chat 工作區與 Claude HOME 是獨立持久卷，Compose backend 的 `HOME` 固定為 `/app/claude-home`；使用 Claude 時環境白名單也需包含 `HOME`。HOME 可能包含憑據等敏感資料，應限制存取並納入安全備份。首次掛載卷不會自動搬移舊容器內未持久化的資料，可能遮蔽舊位置；重建前請先確認並按需手動備份、遷移。映像內兩個目錄建立時權限為 `0700`，已有卷的內容和權限不會被自動修復或清除。

`.dockerignore` 僅允許兩個映像所需的專案檔案進入建置內容，避免將 `.env`、工作區和本機環境一併送入 Docker 建置。

### Docker Engine 安裝在 WSL

若 Docker Engine/Compose 只安裝在 WSL，請在 WSL 終端機執行 Compose 命令，從 Windows 磁碟掛載的專案目錄進入：

```sh
cd /mnt/d/SuperAgent/superagent_python
cp -n .env.example .env
docker compose up -d mysql
docker compose ps
docker compose build backend frontend
docker compose run --rm backend uv run --no-sync alembic -c alembic.ini upgrade head
docker compose up -d backend frontend
```

Compose 啟動後，Windows 瀏覽器可開啟 `http://localhost:8080`。預設 MySQL 連接埠映射為 WSL 的 `127.0.0.1:3307`；若連接埠被占用，修改 `.env` 的 `DB_PORT` 後重啟 MySQL 服務。

## Python 版本支援

後端保留 Python 3.12 最低版本，支援範圍為 `>=3.12,<3.15`。CI 會分別測試 Python 3.12、3.13 和 3.14.4；Docker 映像固定使用 Python 3.14.4。WSL 本機開發使用 `python3` 和 `uv`：

```sh
cd /mnt/d/SuperAgent/superagent_python/backend
export UV_PROJECT_ENVIRONMENT="$PWD/.venv-wsl"
uv sync --python 3.14.4
uv run --python 3.14.4 pytest tests
uv run --python 3.14.4 alembic -c alembic.ini upgrade head
uv run --python 3.14.4 uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log
```

`UV_PROJECT_ENVIRONMENT` 讓 WSL 使用獨立於 Windows `.venv` 的環境。注意：目前使用的 WSL 系統 Python 3.14.4 沒有 `pip`/`ensurepip`，請用 `uv` 管理專案環境。CPython 官方記錄 Python 3.14.0–3.14.4 的增量 GC 曾有記憶體壓力回報，並在 3.14.5 回復；此專案依需求固定使用 3.14.4，長期部署時宜評估升至後續 3.14 修補版。

## 設定與 API 行為

後端從環境變數及專案根目錄的 `.env` 讀取 `DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER`、`DB_PASSWORD` 和 `LOG_LEVEL`；環境變數優先於 `.env`。資料庫連線、讀取及寫入逾時均為 3 秒。

業務 API 回應包含 `code`、`message`、`data` 和 `request_id`。每個請求都使用服務端產生的請求 ID，並同時寫入回應 JSON 與 `X-Request-ID` 標頭。JSON 請求日誌輸出到標準輸出，不記錄憑據或請求正文。存活檢查與就緒檢查彼此獨立：MySQL 不可用時 API 仍可啟動；資料庫恢復後，就緒檢查會回報可用。

Alembic 遷移需明確執行，不會在應用啟動時自動執行。遷移建立 `system_metadata` 和 Chat 相關資料表；帳號、任務和 Agent 管理資料表不在本階段範圍內。

## 驗證說明

一般後端測試使用臨時 SQLite 或測試替身；MySQL 並發與外鍵測試為獨立 opt-in 測試，需使用可丟棄的隔離測試資料庫。Compose 端到端檢查需要 Docker Engine 及可丟棄的本機測試資料庫。

第 07 節的隔離 Mock 驗證：

| 測試 | 結果 |
| --- | --- |
| Windows backend pytest | 53 passed、26 skipped；跳過 MySQL opt-in 與 POSIX／Docker 項目，另有 Starlette／httpx 棄用警告 |
| WSL Runtime 與 Docker Mock | 34 項通過 |
| 隔離 MySQL | 全新遷移、`alembic check`、同會話並發／跨會話並行和複合外鍵通過 |
| 前端 | Node 26 的 SSE 測試 3 項及建置通過；Node 22.13.1 Docker 映像建置及 3 項 SSE 測試通過（type stripping 為實驗性功能）；隔離 Edge 瀏覽器驗證新建、續聊、流式輸出、切換、停止、刷新及文字安全渲染 |
| Vite 與 Nginx | 隔離慢輸出測試確認結束前收到輸出並可停止 |
| 關頁與滿載 | 隔離環境中關閉執行中的瀏覽器分頁，Mock 後台仍完成並保存結果及用量；同會話重複發送返回 409。實際 Mock CLI 的 SSE 事件數及位元組佇列滿載後仍完成並保存，位元組測試將事件數上限調高以單獨觸發 1 MiB 上限 |
| 真實 Claude Chat | 2026-12-28 由使用者在本機 Compose 操作：兩輪續聊及刷新歷史正確，觀察到逐段輸出；取消後 Runtime 為 `cancelled`、無清理錯誤，原程序組已不存在 |

真實 Chat 的 CLI 用量來源仍標記 `claude_result_unverified_semantics`；CLI 回報不等於供應商已核對帳單。關頁與佇列滿載測試使用隔離 Mock，不代表已用真實模型測試這兩種情況。

2026-12-26 第 06 節已執行的驗證：

| 測試 | 結果 |
| --- | --- |
| Windows 完整 backend pytest | 17 passed、24 skipped；POSIX Local／Docker 跳過，另有既有 Starlette／httpx 棄用警告 |
| 當時 WSL Runtime 測試 | 33 項中 29 通過，4 Docker opt-in 跳過 |
| 當時 WSL Runtime 含 Docker 測試 | 32 項全部通過 |
| WSL 真實 Claude | 文字執行與相同 HOME／工作區下的 Local 會話恢復通過 |
| Compose 真實 HTTP/SSE | `RUNTIME_OK`、`succeeded`、exit 0、唯一 `finished`；readiness 200、未授權提交 401 |

跳過不等於通過；真實模型驗證只覆蓋記錄的 CLI 版本、供應商與受限配置，不代表企業級隔離或任意工具權限已驗證。

若本機 `.env` 已啟用容器專用 Runtime，在 Windows PowerShell 以以下方式執行回歸，不修改 `.env`：

```powershell
Set-Location backend
$env:RUNTIME_API_ENABLED = "false"
$env:CHAT_ENABLED = "false"
.\.venv\Scripts\python.exe -m pytest tests -q
```

該環境變量對當前 PowerShell 會話及後續子進程有效，需恢復原環境時另開終端。HTTP API 測試自行啟用隔離設定並指定 Mock／Local，不呼叫付費模型；WSL Local／Docker 命令見下節。

## Chat（第 07 節）

Chat 預設關閉，需先完成資料庫遷移，再明確設定 `CHAT_ENABLED=true`。`CHAT_ADAPTER=mock`、`CHAT_ENVIRONMENT=local` 是預設值，不會呼叫付費模型。Local 執行需 POSIX 系統；WSL 內執行後端或 Compose backend 容器可使用 Local，Windows 原生 Local 不支援。`RUNTIME_WORKSPACE_ROOT` 必須指向已存在的受信任目錄；Compose 範例可使用容器內 `/app/workspaces`。

例如在 WSL 的**獨立開發環境**啟動 Mock 後端（先設定好隔離的資料庫連線、完成遷移及安裝依賴）：

```sh
cd /mnt/d/SuperAgent/superagent_python/backend
mkdir -p "$HOME/superagent-chat-workspaces"
export UV_PROJECT_ENVIRONMENT="$PWD/.venv-wsl"
export CHAT_ENABLED=true CHAT_ADAPTER=mock CHAT_ENVIRONMENT=local
export RUNTIME_API_ENABLED=false
export RUNTIME_WORKSPACE_ROOT="$HOME/superagent-chat-workspaces"
uv run --python 3.14.4 uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

另行啟動前端 `npm run dev`，在工作台新建聊天並發送訊息。工作台、任務、工作成果和管理頁面會佔滿可用視窗，聊天與會話列表可分別捲動；窄或矮的視窗可捲動整頁。Compose 的 Mock 設定如下，寫入自己的 `.env` 並確認隔離資料庫、完成遷移後重新建立服務；不要以此覆蓋正在運行的環境：

```dotenv
CHAT_ENABLED=true
CHAT_ADAPTER=mock
CHAT_ENVIRONMENT=local
RUNTIME_WORKSPACE_ROOT=/app/workspaces
```

要使用 Claude，需另外配置受信任的 CLI、環境白名單、模型和預算，將 `CHAT_ADAPTER` 設為 `claude` 後重新啟動；這會呼叫模型並可能產生費用。第 06 節的真實 Runtime 驗證不等同於第 07 節的真實 Chat 驗證。

本功能僅供單個後端進程和受信任的本地開發，使用固定 `CHAT_OWNER_ID`、`CHAT_AGENT_ID`，不是登入、使用者隔離或生產環境授權。Chat 檢查 loopback Host、相同 HTTP Origin（如有）及 POST JSON；這些限制不能防止本機其他程式偽造請求，也不是 TLS 或多租戶安全邊界。不要公開暴露服務或同時以多個後端實例操作同一 Chat 資料庫。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| POST | `/api/v1/chat/sessions` | JSON `{}`，建立會話 |
| GET | `/api/v1/chat/sessions` | 列出本地身份的會話 |
| GET | `/api/v1/chat/sessions/{id}/messages` | 查詢持久化歷史與會話狀態 |
| POST | `/api/v1/chat/sessions/{id}/messages` | JSON `{"content":"..."}`，返回 `accepted`、`started`、`output`、`usage`、`error`、`finished` SSE |
| POST | `/api/v1/chat/sessions/{id}/stop` | JSON `{}`，請求停止；接受不代表程序已退出 |
| POST | `/api/v1/chat/sessions/{id}/retry-cleanup` | JSON `{}`，僅供管理員重試當前進程仍持有的未確認清理 |

同一會話一次只允許一個運行，重複提交返回 409；不同會話可並行。預設輸入上限 32 KiB、回覆上限 1 MiB（均按 UTF-8 bytes），SSE 等待佇列最多 128 個事件且最多 1 MiB，先達者生效；可參考 `.env.example` 調整。慢客戶端超限或斷線只結束展示，後台仍排空並保存結果；請刷新歷史，不要自動重發。最終保存失敗會提示 `save_failed`、阻止續聊，並最多重試保存三次，不重跑 CLI。用量只記錄可確認的來源與數值；CLI 回報費用並非供應商已核對帳單。

重啟時未完成的運行會被標記 `service_interrupted`，會話保守阻止續聊，不自動重跑，也不能僅修改資料庫解除。`cleanup_unconfirmed` 僅可在相同後端進程仍持有 Runtime handle 時重試：另設至少 32 bytes 的獨立隨機 `CHAT_ADMIN_TOKEN`，由受信任的管理客戶端在 `Authorization: Bearer ...` 中提供，不放入瀏覽器或 URL。重試未確認、handle 已遺失或 CLI 續聊資料不可用時仍保持 blocked；重啟後先由管理員核對實際資源，使用新會話，勿盲目終止 PID 或直接改資料庫狀態。

## CLI Runtime（第 06 節已完成）

Runtime 函式庫提供 `RunRequest` 與 `RuntimeManager.submit()`；句柄可透過 `events()` 消費一次事件、`cancel()` 請求取消，以及 `wait()` 重複取得同一結果。請在結束時呼叫 `await manager.close()`，檢查返回的未確認資源；對 `cleanup_unconfirmed` 可嘗試 `retry_cleanup(run_id)`，確認前不可釋放。一般終態 10 分鐘後回收，並不持久化或支援重啟恢復。

從 WSL 使用無外網的 Mock 執行演示：

```sh
cd /mnt/d/SuperAgent/superagent_python/backend
python3 -m app.runtime.demo
python3 -m unittest discover -s tests -p test_runtime.py -v
```

Docker Mock 演示與測試需要可用的 WSL Docker Engine，首次建置可能需要下載 `python:3.14.4-slim`：

```sh
cd /mnt/d/SuperAgent/superagent_python
docker build -f backend/Dockerfile.runtime-mock -t superagent-runtime-mock:06 .
cd backend
python3 -m app.runtime.demo --docker-image superagent-runtime-mock:06
SUPERAGENT_TEST_DOCKER_IMAGE=superagent-runtime-mock:06 python3 -m unittest discover -s tests -p test_runtime.py -v
```

Mock 輸出、會話及用量均為測試資料，並非真實模型結果。Local 需要 POSIX `waitid`／`WNOWAIT` 及預設 SIGCHLD handler，使用後端進程的權限，不提供安全隔離；Windows Local 不支援，macOS 尚未實測。Docker Mock 預設不連網、使用非 root 使用者、只掛載工作區並設定資源限制，但容器不代表企業級強隔離。不要將 Docker Socket 掛入業務容器。

演示請求的目標為「分析會員提醒規則」，以標準輸入傳遞；Local 的啟動描述使用當前 Python 和 `mock_cli.py --scenario success`，Docker 使用映像內 `/usr/local/bin/python` 與 `/opt/superagent/mock_cli.py`。Mock 的 JSON 行 `{"type":"output","text":"Mock CLI: 開始分析"}` 會轉為 `output` 事件，`usage` 轉為標示 `mock_test_data` 的用量；`result` 形成最終結果和 `finished`。普通日誌不保存原始輸出、目標或環境變數。

Local 在清理受控進程組之前保留尚未回收的組長，並先發送 SIGTERM、等待寬限期，再對該組發送 SIGKILL；自然退出時也會清理同組殘留子進程。Linux 會檢查 `/proc`，將 zombie 視為已退出；無法確認時回報 `cleanup_unconfirmed`，需運維人員檢查。此機制要求同一後端進程的其他程式不得並行回收 Runtime 的子進程；主動脫離進程組的子進程不受此版本保證。

`app.runtime.factory.create_runtime(settings)` 沿用根目錄 `.env` 和環境變數；`RUNTIME_WORKSPACE_ROOT` 指向**已存在**的受信任工作區根目錄，`RUNTIME_TIMEOUT`、`RUNTIME_EVENT_LIMIT`、`RUNTIME_OUTPUT_LIMIT`、`RUNTIME_RECORD_LIMIT` 設定限制。事件緩衝以序列化事件位元組計算，至少 2048 bytes；最終結果另行保存，消費 `finished` 時提供。`RUNTIME_DOCKER_IMAGE` 是部署方提供的 Mock 映像；Docker 需明確配置，不能在失敗時回退 Local。`await manager.self_check()` 區分註冊狀態、外部依賴及映像可用性。

### Runtime HTTP API

此 API 僅供單實例、受信任的本地開發，預設關閉。啟用前必須設定 `RUNTIME_API_ENABLED=true`、指向已存在目錄的 `RUNTIME_WORKSPACE_ROOT`，以及至少 32 bytes 的隨機 `RUNTIME_API_TOKEN`。令牌應透過安全的環境設定提供，不要提交、記錄或放入 URL。啟用但未設定有效令牌時，後端會拒絕啟動。所有 Runtime 請求都須帶 `Authorization: Bearer <token>`。

服務端使用 `RUNTIME_API_ADAPTER`（程式預設 `mock`）及 `RUNTIME_API_ENVIRONMENT`（預設 `local`）決定執行方式；客戶端不能指定程序、工作區、模型或環境。Local 繼承後端權限；容器內的 Local 是容器內部，不是 WSL 宿主機。只有在可信環境啟用，並將服務綁定 loopback 或透過安全代理限制存取；令牌不提供 TLS、多租戶或執行隔離。新的 Compose 前端設定綁定 loopback，舊容器在重建前仍維持原有綁定；兩者都不能僅憑令牌視為公開部署安全。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| POST | `/api/v1/runtime/runs` | JSON `{"goal":"..."}`；接受後回傳 `run_id`，不代表已啟動 |
| GET | `/api/v1/runtime/runs/{run_id}` | 查詢狀態與可用的最終結果 |
| POST | `/api/v1/runtime/runs/{run_id}/cancel` | 請求取消；`accepted` 不代表已停止 |
| GET | `/api/v1/runtime/runs/{run_id}/events` | SSE 事件：`started`、`output`、`usage`、`error`、`finished` |

一般回應沿用 `code`、`message`、`data`、`request_id`；SSE 不包裝為普通 JSON。每次運行只允許一個事件消費者；斷線不取消執行，但不可重連或重播（攜帶 `Last-Event-ID` 返回 400）。最終結果仍可查詢，普通終態 10 分鐘後回收；HTTP 不提供持久化、Chat、資料庫紀錄或未確認資源的清理重試。清理未確認時，管理員可用 `run_id` 在後端日誌定位資源；程序關閉時會停止執行中的運行並再次記錄未確認資源。

Docker Mock 不支援會話恢復。Claude 適配器需部署方顯式設定 `RUNTIME_CLAUDE_EXECUTABLE` 和 JSON 陣列 `RUNTIME_CLAUDE_ENV_ALLOWLIST`；WSL 原生 CLI 2.1.332 已在 DeepSeek `deepseek-flash[1m]` 下驗證文字事件、最終結果及 Local 會話恢復。`model_id` 接受此類上下文後綴並作為單一參數傳遞；不接受 shell 字元或其他參數。此驗證不代表其他版本、供應商或工具權限組合已通過。Claude 的 Docker 執行和 `context_materials` 注入目前不支援，會明確拒絕。`self_check()` 僅檢查當前配置的可用性，不會自動把任何同名 CLI 宣告為已驗證協定。

Claude 協定測試中的 `backend/tests/fixtures/claude-sdk-0.2.188.jsonl` 依 Anthropic SDK 0.2.188 的[官方模擬測試](https://github.com/anthropics/claude-agent-sdk-python/blob/9f332969fb0af4f26d50b2ca93eb176e5e438e9f/tests/test_integration.py)改寫；示例文字及模型名稱已替換，**不是實際 CLI 流量**。SDK 該版本[標記對應 CLI 2.1.332](https://github.com/anthropics/claude-agent-sdk-python/blob/9f332969fb0af4f26d50b2ca93eb176e5e438e9f/src/claude_agent_sdk/_cli_version.py)。`backend/tests/fixtures/claude-2.1.332-deepseek.jsonl` 則來自 2026-12-26 經授權的 WSL 原生 CLI 真實測試：在 `ClaudeAdapter.parse()` 前擷取 JSON 記錄，僅保留協定欄位，替換會話與模型識別，刪除路徑、工具及環境資訊。其文本為無敏感內容的 `MAPLE` 測試詞，Token 與 CLI 費用欄位保留實測值；錯誤、中文位元組分片、未知事件及缺少結果的測試變體仍是合成資料，不冒充真實錯誤流量。

### Claude 真實驗證結果

在隔離的臨時工作區及 HOME，透過原生 CLI 2.1.332、DeepSeek 既有授權及公司代理執行兩輪；TLS 驗證保持開啟。啟動使用 `--print --verbose --output-format stream-json --include-partial-messages`；測試額外使用 `--bare --tools "" --strict-mcp-config --disable-slash-commands --no-chrome --permission-prompts none --max-budget-usd 0.05`，輸出上限 128 Tokens，僅傳送公開測試文本，未啟用工具或放寬權限。

| 測試 | 結果 | CLI 返回用量 |
| --- | --- | --- |
| 要求記住 MAPLE，只回答該詞 | `succeeded`，exit 0，增量 MAP + LE，最終 MAPLE | input 64、output 30、USD 0.00107 |
| 同一工作區/HOME，傳入第一輪實際 CLI Session ID，詢問先前測試詞 | `succeeded`，exit 0，最終 MAPLE，Session ID 相同 | input 86、output 73、USD 0.003325 |

兩輪各有唯一 `started`、`finished`，連續事件序號，重複 `wait()` 返回同一結果，資源清理確認。用量取該輪最終 `result.usage`，不與 assistant 中間資料重複相加；Token 單位為 Tokens、CLI 費用單位為 USD，缺失值保持 `null`。CLI 回報合計 USD 0.004395；**這不是 DeepSeek 實際帳單核對**，跨恢復會話的增量／累計與計價語義仍標記 `claude_result_unverified_semantics`，不自行推算人民幣費用。

### Compose Claude API 部署

經使用者另行確認，本機 Compose 設定已切換 `RUNTIME_API_ADAPTER=claude`、`RUNTIME_API_ENVIRONMENT=local`。Backend 映像透過公司 npm 鏡像下載原生 Linux x86_64 Claude 2.1.332，核對 SHA-512 後安裝在 `/usr/local/bin/claude`；目前此映像建置不支援 ARM64。安裝階段不接收模型令牌或代理認證。

本機、Git 忽略的 `.env` 提供 DeepSeek 及公司代理設定；這些憑據不寫入映像或程式碼。`RUNTIME_CLAUDE_ENV_ALLOWLIST` 明確列出傳給子進程的變量；容器使用獨立的 `/app/workspaces` 及 `/app/claude-home`。`RUNTIME_CLAUDE_CA_FILE` 指定 WSL 上已核准的公司 CA，Compose 唯讀掛載到 `/run/company-ca.crt`，並以 `NODE_EXTRA_CA_CERTS` 交給 CLI；沒有停用 TLS。未指定 CA 檔案時，Compose 預設掛載 Linux 系統 CA bundle，來源檔案必須存在。

目前 `RUNTIME_CLAUDE_TOOLS_ENABLED=false`：啟用 bare 模式並關閉內建工具、MCP、skills 和 Chrome，權限提示一律拒絕；bare 模式的授權需提供 `ANTHROPIC_API_KEY`。`RUNTIME_CLAUDE_MAX_BUDGET_USD=0.05` 設定每輪 CLI 費用限額，`CLAUDE_CODE_MAX_OUTPUT_TOKENS=512` 限制輸出。CLI 計價與 DeepSeek 帳單可能不同，因此此限額不是經核實的供應商硬性帳單上限，也不是 API 全部請求的總預算。這些限制只由服務端設定，不由 HTTP 客戶端指定。

修改本機設定後在 WSL 執行 `docker compose build backend`、`docker compose up -d --no-deps backend`。先前已驗證當時 Nginx 入口的真實 Runtime HTTP/SSE 請求：返回 `RUNTIME_OK`、`succeeded`、exit 0，唯一 `finished`；CLI 回報 USD 0.00096，資料庫 readiness 為 200。Runtime HTTP API 本身不提供跨 HTTP 請求的 CLI 會話恢復；Chat 使用獨立的持久化流程。新 Compose 設定提供 HOME／工作區卷，但不會自動遷移舊容器的資料。

切回離線模式可設定 `RUNTIME_API_ADAPTER=mock` 並重新建立 backend 容器。工具執行權限、多租戶隔離、Claude Docker 環境插件及上下文注入不在此真實文字/恢復驗證範圍內；這裡的 Claude 在 backend 容器內使用 Local，不是 Runtime 的 Docker 插件。

### 查看真實 HTTP/SSE 效果

以下在 WSL 對已配置好的 Compose backend 執行，從容器環境讀取 API 令牌，不將令牌放入命令參數。**此操作會呼叫真實模型並產生費用**；免費演示請使用前面的 `python3 -m app.runtime.demo`。

```sh
cd /mnt/d/SuperAgent/superagent_python
docker compose exec -T backend python - <<'PY'
import json
import os
import urllib.request

base = "http://127.0.0.1:8000/api/v1/runtime/runs"
client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
headers = {
    "Authorization": "Bearer " + os.environ["RUNTIME_API_TOKEN"],
    "Content-Type": "application/json",
}
request = urllib.request.Request(
    base,
    data=json.dumps({"goal": "Reply with RUNTIME_OK only. Do not use any tools."}).encode(),
    headers=headers,
)
with client.open(request, timeout=15) as response:
    run_id = json.load(response)["data"]["run_id"]
with client.open(
    urllib.request.Request(f"{base}/{run_id}/events", headers=headers),
    timeout=120,
) as response:
    for line in response:
        print(line.decode().rstrip(), flush=True)
PY
```

預期看到 `started`、真實文字 `output`、可用的 `usage`、唯一 `finished` 與 `succeeded`。此演示直接連容器內 API；外部 Nginx 入口仍是 `http://localhost:8080/api/v1/runtime/runs`。範例的無代理 opener 僅用於 loopback 測試，不修改 Claude 對外的公司代理或 TLS。

效果截圖：[Mock Runtime](assets/2026-12-26-development-log/mock-runtime.png)、[Claude／DeepSeek 真實 API](assets/2026-12-26-development-log/claude-runtime.png)。後者為另一輪中文演示，不是上表 `RUNTIME_OK` smoke test；CLI 的第三方模型名稱診斷出現在 stderr 時，不單憑 stderr 判定成功或失敗，仍以退出碼與解析後最終結果為準。
