# 2026-12-26｜SuperAgent Python 開發與測試記錄

本記錄整理第 05 節工程基礎、第 06 節插件化 Runtime，以及使用者額外要求的 Runtime HTTP/SSE API 與 Claude／DeepSeek 部署。保留原筆記截圖，補充今日問題處理、測試證據及完成邊界；不記錄模型令牌、API 令牌或代理認證。

## 1. 開發環境與測試環境

### 1.1 開發環境

| 項目             | 實際配置與用途                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| 工作區           | Windows `D:\SuperAgent\superagent_python`；WSL 掛載路徑 `/mnt/d/SuperAgent/superagent_python`  |
| 編輯與開發       | VS Code／Copilot；沿用第 05 節既有專案，不重新建立倉庫                                             |
| 工作分支         | `feature-06-plugin-runtime`；本次開發變更尚未提交 Git                                            |
| Windows Python   | 後端 `.venv` 使用 Python 3.12.14，執行不需要 POSIX 進程組的回歸測試                              |
| WSL              | Ubuntu 26.04.1 LTS，原生 Python 3.14.4；Local 進程組驗證在此執行                                   |
| Python 依賴      | `uv==0.14.0`；公司 Nexus Python 鏡像。WSL 系統 Python 缺少 pip／ensurepip，依賴管理使用 uv       |
| Docker           | Engine 29.10.1、Compose v5.8.1，均在 WSL；Windows 不另行安裝 Docker                                |
| Backend          | FastAPI、SQLAlchemy、Alembic；Docker 基底固定 Python 3.14.4                                        |
| Node.js          | Windows 開發環境 v26.12.1；frontend 建置映像使用 Node 22.13.1，兩者不是同一個執行環境              |
| Frontend／資料庫 | React／TypeScript／Nginx、MySQL 8.0.41；沿用既有 Compose 部署                                      |
| Claude CLI       | 原生 Linux x86_64 Claude Code 2.1.332；WSL 與 backend 映像各有安裝，不依賴 Windows 可執行檔        |
| 真實模型         | 由 Claude CLI 呼叫 DeepSeek，模型設定為 `deepseek-flash[1m]`，不是自行實作模型 API 適配器        |
| 網路與憑據       | 公司代理、受信任公司 CA；TLS 驗證開啟。授權存放於本機設定／Git 忽略的 `.env`，不放入程式碼或映像 |

Compose 內部 backend 使用 `mysql:3306`；MySQL 主機端預設映射為 `127.0.0.1:3307`。Windows 瀏覽器透過 `http://localhost:8080` 存取既有 Nginx 入口。

### 1.2 測試環境

| 測試類型                  | 執行環境與限制                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| 後端單元／HTTP API 回歸   | Windows Python 3.12.14、pytest、TestClient；資料庫測試使用臨時 SQLite／失敗引擎，不修改真實 MySQL |
| Local Runtime 契約        | WSL Python 3.14.4、隔離臨時工作區、Mock CLI；不連外、不消耗模型費用                               |
| Docker Runtime 契約       | WSL Docker Engine、獨立 Mock 測試映像／工作區；預設無網路、非 root、資源受限，按當次容器 ID 清理  |
| Claude 協議解析           | 有來源的 SDK 模擬夾具及脫敏真實 CLI 夾具；錯誤與分片變體是合成測試，不冒充真實錯誤流量            |
| Claude 真實執行／會話恢復 | WSL 原生 Linux CLI、隔離 HOME／工作區、使用者授權帳號與成本範圍；禁用工具，不傳企業敏感內容       |
| 真實 HTTP/SSE             | 實際 Compose backend 內的 Claude CLI，經既有 Nginx 入口驗證；另外保留容器內 API 演示截圖          |

Windows 不在第 06 節 Local 進程樹驗收範圍內；跳過的 POSIX／Docker 測試不算通過。Compose 容器內的 `local` 表示在 backend 容器內執行，不表示在 WSL 宿主機執行，也不是 Runtime 的 `docker` 插件。

## 2. 今日開發過程、問題與處理

### 2.1 第 05 節工程基礎與部署

| 問題                                             | 解決方案與結果                                                                                                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Windows 本機沒有 Docker，但 WSL 已有 Engine      | 所有 Compose 建置、啟停及 Docker Runtime 測試改在 WSL 執行，不要求另裝 Windows Docker                                                 |
| Backend 建置時拉取原先 `uv==0.12.x` 失敗       | 依使用者要求改用公司 Nexus Python 鏡像及 `uv==0.14.0`，後端映像建置成功                                                             |
| 原筆記 Compose 命令寫為 `docker compose -d up` | 更正為 `docker compose up -d`；建置使用 `docker compose build`                                                                    |
| 重建 backend 後 readiness 出現 MySQL 1045        | 既有資料卷中的 `superagent` 帳號密碼與 `.env` 不一致；經使用者同意，只同步該帳號密碼。不刪資料卷、不重設 root，readiness 恢復 200 |

### 2.2 第 06 節 Runtime 實作

完成請求、句柄、事件及結果契約，實作 Mock／Claude 適配器與 Local／Docker 執行環境。提交後立即取得句柄，事件單一消費者，重複等待取得相同結果；斷線不自動取消。取消與超時在確認停止後才給出對應終態，`finished` 恰好一次。

| 問題／驗收風險                                             | 解決方案與結果                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 慢消費者或不讀事件可能造成無限緩衝／管道阻塞               | 設定有界展示緩衝，持續排空 stdout／stderr 並解析協議；截斷有標記，錯誤與最終結果仍可取得 |
| 啟動、自然結束、取消與超時存在競爭                         | 以首次有效、原子登記的結束原因決定終態；覆蓋啟動取消、重複取消與結束競爭測試             |
| Local 組長先退出時，子進程可能殘留；PID／PGID 重用可能誤殺 | 清理受控進程組前保留尚未回收的組長，檢查身份並分階段停止；身份失去時不再發送信號         |
| 清理失敗不能假裝已取消成功                                 | 返回 `failed / cleanup_unconfirmed`，保留資源定位與清理重試能力，不按普通終態自動回收  |
| Docker 失敗或未知插件可能被靜默替代                        | 明確報错，不回退 Local／Mock；Docker 會話恢復明確不支援                                  |
| Claude 模型名稱帶 `[1m]` 上下文後綴                      | 調整受控模型名稱驗證，作為單一 argv 傳遞，仍拒絕 shell／參數注入                         |
| CLI JSON 分片、未知事件、可選欄位及重複用量                | 使用版本化夾具驗證 UTF-8／JSON 分片、結果判定與終態用量去重；未知語義保持未知            |

### 2.3 WSL Claude 安裝、憑證與代理

| 問題                                                                | 排查、解決方案與結果                                                                                                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WSL `which claude` 指向 Windows 安裝                              | 原 launcher 最終執行 Windows PE，不是 Linux CLI。安裝固定版 Linux Claude 2.1.332，建立 `$HOME/.local/bin/claude` 連結；新登入 shell 可使用原生版本                   |
| `Unable to connect to Anthropic services`／curl 60 自簽憑證鏈錯誤 | 查明公司代理憑證鏈；加入 Windows 已信任的公司公開根 CA 至 Ubuntu trust store，維持 TLS 驗證，未以關閉驗證作為解法                                                      |
| DeepSeek 變量設定後仍出現 `/login`／403                           | WSL 舊代理返回 Squid 存取拒絕，並非單憑 `/login` 就能判定模型授權問題。沿用已驗證可工作的公司代理，未授權診斷請求由代理 403 轉為供應商 401，之後有效授權真實請求成功 |
| 自動 source 新增代理腳本不符合使用者操作方式                        | 按要求直接修改 WSL `.bashrc` 的 HTTP(S)_PROXY 大小寫配置並修正拼字，移除自動 source；獨立代理腳本僅保留手動使用                                                      |
| WSL 與 Windows CLI 設定容易混淆                                     | Linux CLI 使用 WSL 自己的設定及 HOME；不修改 Windows Claude 設定，也不在記錄中展示令牌或代理認證                                                                       |

### 2.4 HTTP/SSE API 接入與切換真實 Claude

HTTP/SSE 不屬於第 06 節原始必做範圍，本次按使用者追加要求提前完成，但不提前實作第 07 節完整 Chat。

| 問題                                                             | 解決方案與結果                                                                                                                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 起初 Compose API 仍為 Mock                                       | 明確說明測試與部署不同；經確認後才切換真實 Claude，沒有因測試自動啟用付費模型                                                                                                              |
| 容器沒有 WSL 宿主機上的 CLI／授權                                | Backend 多階段建置安裝固定 Linux CLI，核對 SHA-512；本機 `.env` 提供允許的模型／代理變量，公司 CA 唯讀掛載。憑據不烘焙進映像                                                             |
| HTTP 客戶端不應控制可執行檔、工作區或權限                        | API 僅接受 `goal`，適配器、環境、工作區與工具／費用限制由服務端決定；至少 32 bytes Bearer Token 授權                                                                                     |
| 切換後 Windows urllib 的 localhost readiness 檢查失敗            | Backend 已正常啟動但沒有收到該檢查。測試客戶端對 loopback 明確使用無代理 opener 後，既有 Nginx 入口 readiness 與真實 HTTP/SSE 通過；未停用模型對外代理或 TLS，也未據此改動資料庫／重啟前端 |
| Mock API 回歸受本機 `.env` 已切為 Claude 影響，提交返回 503    | 測試配置明確指定 `mock`／`local`，隔離真實部署設定；Windows 測試另以進程環境關閉預設 Runtime API，避免載入容器專用工作區，回歸恢復通過                                                 |
| 真實 Claude 截圖出現 `[claude-code:unrecognized_model]` stderr | 該輪仍取得文字、用量與 `succeeded / exit 0`。保留為 CLI 對第三方模型名稱的診斷訊息，不將 stderr 本身當成失敗，也不宣稱此警告已消除                                                       |

目前服務端設定為 Claude／Local、工具禁用、輸出最多 512 Tokens、每輪 CLI 費用限額 USD 0.05。此費用控制依賴 CLI 計價，不是已核實的 DeepSeek 帳單硬性上限或所有請求的總預算。

## 3. 測試結果與真實模型證據

| 驗證                             | 結果與證據邊界                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 最新 Windows 完整 backend pytest | 17 passed、24 skipped；跳過項為 POSIX Local／Docker。另有現有 Starlette／httpx 棄用警告，沒有為此改動依賴     |
| 最新 WSL Runtime 測試            | 共 33 項，29 通過、4 Docker opt-in 跳過                                                                       |
| 前次 WSL 含 Docker Runtime 測試  | 當時共 32 項全部通過；最新工具／預算測試加入後，Docker 四項未重新執行，不將最新跳過說成通過                   |
| Compose 狀態／API 保護           | Backend／frontend／MySQL 運行；readiness 200，無 Bearer Token 的 Runtime 提交返回 401                         |
| WSL Claude 真實第一輪            | 記住公開詞 `MAPLE`，`succeeded / exit 0`；input 64、output 30、CLI USD 0.00107                            |
| WSL Claude 真實恢復輪            | 相同 HOME／工作區，傳入真實 CLI Session ID，仍回答 `MAPLE`；input 86、output 73、CLI USD 0.003325           |
| Nginx 入口真實 API smoke test    | 回答 `RUNTIME_OK`，唯一 `finished`，`succeeded / exit 0`；CLI USD 0.00096                               |
| 使用者容器內真實 API 演示截圖    | 回答插件化 Runtime 的繁體中文解釋；input 79、output 188、CLI 約 USD 0.005095，`succeeded / exit 0`          |
| 編輯器診斷／差異檢查             | 本輪 Claude 設定、適配器、管理器、factory、installer 與 Runtime 測試未發現編輯器錯誤；Git whitespace 檢查通過 |

上述費用均是 CLI 返回值，不是 DeepSeek 實際帳單核對；跨恢復會話的增量／累計與計價語義仍標記為 `claude_result_unverified_semantics`，不合計推算供應商帳單。Mock 用量明確標記 `mock_test_data`。

## 4. 最終產出與既有截圖

### 4.1 第 05 節：基礎鏈路

已建立 FastAPI、React／TypeScript、MySQL、Alembic 與 Compose 基礎鏈路。原筆記圖片保留作為基礎部署證據，不冒充 Runtime／Chat 的驗收畫面。

**Compose 三個服務**

![Compose 啟動成功](assets/2026-12-26-development-log/compose-up-successfully.png)

**Backend：容器內 readiness／liveness**

![容器內 readiness](assets/2026-12-26-development-log/backend-read-container.png)

![容器內 liveness](assets/2026-12-26-development-log/backend-live-container.png)

**Backend：瀏覽器 readiness／liveness**

![瀏覽器 readiness](assets/2026-12-26-development-log/backend-ready-browser.png)

![瀏覽器 liveness](assets/2026-12-26-development-log/backend-live-browser.png)

**MySQL**

![MySQL](assets/2026-12-26-development-log/mysql.png)

**Frontend**

![Frontend 基礎頁面](assets/2026-12-26-development-log/frontend.png)

### 4.2 第 06 節：插件化 Runtime 與真實 CLI

- 新增 [Runtime 模組](backend/app/runtime/)，包含契約、管理器、適配器、Local／Docker 環境、Mock CLI、factory 與最小演示。
- 新增 [HTTP/SSE API](backend/app/api/runtime.py)：提交、狀態查詢、取消、事件訂閱。
- 新增 [Runtime 測試](backend/tests/test_runtime.py)、[API 測試](backend/tests/test_runtime_api.py)及[版本化協議夾具](backend/tests/fixtures/)。
- 新增 [Claude 安裝器](backend/install_claude.py)，更新 backend 映像、Compose CA 掛載、設定範例與 [README](README.md)。
- 真實 Compose API 已使用 Claude CLI → DeepSeek，不再是 Mock；Mock 仍保留作為離線演示與自動化測試。

**Mock 演示：不連外、不消耗模型費用**

![Mock Runtime 事件與最終結果](assets/2026-12-26-development-log/mock-runtime.png)

**Claude／DeepSeek：真實 HTTP/SSE 事件與中文結果**

![Claude Runtime 真實 API 演示](assets/2026-12-26-development-log/claude-runtime.png)

## 5. 如何重現與看效果

以下命令在 WSL 執行；既有 `.env` 已配置，不覆蓋它。

### 5.1 看離線 Mock 與 Local 契約

```bash
cd /mnt/d/SuperAgent/superagent_python/backend
python3 -m app.runtime.demo
python3 -m unittest discover -s tests -p test_runtime.py -v
```

演示依序顯示 `run_id`、`started`、多條 `output`、測試 `usage`、唯一 `finished` 與 `status=succeeded`。

### 5.2 看 Docker Mock

首次建置可能下載 Python 基底映像；只使用專用測試映像與隔離工作區。

```bash
cd /mnt/d/SuperAgent/superagent_python
docker build -f backend/Dockerfile.runtime-mock -t superagent-runtime-mock:06 .
cd backend
python3 -m app.runtime.demo --docker-image superagent-runtime-mock:06
SUPERAGENT_TEST_DOCKER_IMAGE=superagent-runtime-mock:06 python3 -m unittest discover -s tests -p test_runtime.py -v
```

### 5.3 看已部署的真實 API

```bash
cd /mnt/d/SuperAgent/superagent_python
docker compose ps
curl --noproxy localhost,127.0.0.1 http://localhost:8080/api/v1/health/ready
```

Runtime API 入口為 `http://localhost:8080/api/v1/runtime/runs`，提交 JSON `{"goal":"..."}` 後取得 `run_id`，再訂閱 `/{run_id}/events` 或查詢 `/{run_id}`。所有 Runtime 請求需 Bearer Token；從本機安全配置讀取，不把令牌貼進筆記、URL 或截圖。提交真實目標會產生模型費用，詳細設定與操作參見 [README 的 Runtime HTTP API 說明](README.md#runtime-http-api)。

Windows 瀏覽器的 `http://localhost:8080` 仍是第 05 節基礎頁面；目前看 Runtime 效果使用終端演示或 API，沒有 Chat UI。

### 5.4 重跑 Windows backend 回歸

以下在 Windows PowerShell 執行；在當前會話中關閉預設 Runtime API，不修改部署用 `.env` 或 WSL Compose。此變量也會影響該 PowerShell 會話的後續子進程，需要恢復原本環境時另開終端。

```powershell
Set-Location D:\SuperAgent\superagent_python\backend
$env:RUNTIME_API_ENABLED = "false"
.\.venv\Scripts\python.exe -m pytest tests -q
```

HTTP API 測試自行啟用隔離設定並指定 Mock／Local，不呼叫真實模型；Windows 跳過的進程組測試需另在 WSL 驗證。

## 6. 完成邊界與後續工作

- 第 06 節必做範圍已交付：單次運行管理、Mock／Local／Docker、Claude 適配、配置、自檢、演示、測試及說明；可選的真實 Claude／Local 會話恢復也已驗證。
- HTTP/SSE 與真實 Compose Claude 部署是使用者追加成果，不等同完成第 07 節 Chat。
- 尚未實作聊天存儲／頁面、持久化任務、排隊調度、Watchdog、多實例／遠程 Worker 或重啟恢復。
- Runtime 在記憶體中保留句柄；普通終態約 10 分鐘回收，重啟不恢復舊運行。Compose 未持久化的 CLI HOME／工作區會隨容器重建丟失。
- HTTP 不提供跨請求 CLI 會話恢復；Claude 的 Runtime Docker 執行及上下文材料注入目前明確不支援。
- Local 繼承所在環境權限；Docker Mock 不代表企業級強隔離。多租戶、完整出網管控與工具授權治理需後續補充；macOS Local 尚未實測。
- 本次不刪除 MySQL 資料卷、不把憑據提交到 Git，也未建立 Git commit。
