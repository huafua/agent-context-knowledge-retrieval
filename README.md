# SuperAgent Python

SuperAgent 課程專案基礎版本，使用 Python 3.12–3.14、FastAPI、MySQL 8.0 和 React/TypeScript。

本階段建立「瀏覽器 → API → MySQL」基礎鏈路，不接入模型呼叫、帳號、Chat、任務或 Agent 執行。尚未接入的頁面入口會明確標示為未實現。

## 環境需求

- Python 3.12–3.14 與 [uv](https://docs.astral.sh/uv/)；Docker 後端固定使用 Python 3.14.4
- Node.js 22 與 npm
- Docker Engine 與 Docker Compose 外掛（僅 Compose 部署需要）

## 本地開發設定

在專案根目錄建立本地環境檔：

```powershell
Copy-Item .env.example .env
```

依本機環境修改 `.env`。範例值僅供本機開發，不能用於公開部署。`DB_PORT` 是 MySQL 映射到主機的連接埠，預設為 `3307`。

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

從專案根目錄執行遷移並啟動 API：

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

後端容器使用 `DB_HOST=mysql` 和 `DB_PORT=3306`；MySQL 只綁定本機連接埠。開啟 `http://localhost:8080`。Nginx 會保留 `/api/` 原始路徑並轉發至後端。

常用操作：

```powershell
docker compose logs -f mysql backend frontend
docker compose stop
docker compose down
```

`docker compose stop` 和 `docker compose down` 都會保留 MySQL 命名卷。刪除資料是另一項破壞性操作：`docker compose down --volumes`。一般重啟或測試資料庫恢復時不要使用該命令。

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

Alembic 遷移需明確執行，不會在應用啟動時自動執行。首條遷移建立 `system_metadata`；用戶、任務和 Agent 資料表不在本階段範圍內。

## 驗證說明

後端測試使用臨時 SQLite 引擎驗證資料庫可用情況，並以失敗測試引擎驗證不可用情況，不需連接真實 MySQL。Compose 端到端檢查需要 Docker Engine 及可丟棄的本機測試資料庫。
