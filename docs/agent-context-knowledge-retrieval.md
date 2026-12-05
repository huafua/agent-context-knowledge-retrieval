# Agent 上下文與知識庫數據獲取手冊 (Agent Context & Knowledge Retrieval Guide)

> **💡 何時使用本文件（Trigger / When to Use）**：  
> 當 Agent 需要獲取外部業務數據（如員工資料、人事組織架構、微服務數據）以作為回答問題的 **Context（提示詞上下文）** 或 **知識庫（Knowledge Base）** 時，**必須**閱讀並依據本手冊之規範進行數據檢索與調用。

本手冊說明註冊中心（Registry Center，[core/registry-center.js](./core/registry-center.js)）暴露的接口，以及 Agent 取得動態來源數據作為上下文的標準方式。
底層 HTTP 路由及靜態服務由 [core/web-server.js](./core/web-server.js) 提供，來源微服務接入封裝於 [core/source-installer.js](./core/source-installer.js)。

---

## 1. 唯一入口與存取規則

**Agent 唯一允許使用的網站與 API 入口為 `http://localhost:3000`。**

- **嚴格代理原則**：查詢來源、讀取介紹與元資料、執行來源與取得結果，都必須透過此入口。
- **禁止繞過**：Agent 無法且不得直接存取 source 內部服務或 callback URL，即使管理介面顯示了內部網址。
- **禁止讀檔與猜測**：不得直接讀取本機來源資料檔案、猜測來源網址，或在接口失敗時繞過註冊中心。
- **內部目標定義**：`callbackUrl` 是註冊中心用於連接 source 的內部目標，不是 Agent 的資料入口。
- **真實性要求**：若註冊中心無法連線或無法取得資料，應明確回報錯誤，不得編造結果。

### 資料探索與取得流程

```text
1. 探索可用來源列表：
   Agent -> GET http://localhost:3000/sources
   <- 回傳 [{ id, description }, ...]

2. 查詢特定來源之 API 元資料（或調用子介面）：
   Agent -> GET http://localhost:3000/source?id=<source_id>
   <- 回傳來源支援之 API 清單 (name, description, arguments, apiUrl)

3. 透過註冊中心調用來源之特定 API 介面：
   Agent -> GET/POST http://localhost:3000/source?id=<source_id>&source_name=<api_name>
   -> Registry Center 轉發調用至目標微服務
   <- Registry Center 記錄審計日誌並將結果轉交給 Agent
```

---

## 2. 接口總覽

所有路徑均以 `http://localhost:3000` 為基底，URL 查詢參數請進行標準編碼。

| 方法 | 路徑 | 用途 | 回應格式 |
| --- | --- | --- | --- |
| `GET` | `/` | 瀏覽器管理控制台（純靜態 SPA），支援來源探索、API Key 金鑰管理、即時狀態、手動執行與調用審計彈窗 | HTML |
| `GET` | `/sources` | 健康檢查並清除失效登記後，列出所有存活來源的 ID 與介紹，供 Agent 探索 | JSON 陣列 |
| `GET` | `/api/sources` | 健康檢查並清除失效登記後，列出完整登記（含名稱、URL、累計調用次數等），供管理端使用 | JSON 陣列 |
| `GET` | `/source?id=<id>` | 查詢指定來源之完整元資料（包含支援之 `apis` 清單與參數定義） | JSON 物件或 `null` |
| `GET`、`POST` | `/source` | 轉發調用指定來源之子介面（帶入 `source_name` 或 `source_pathname` 與參數） | JSON 執行結果 |
| `GET` | `/run?source_id=<id>` | 執行指定來源之發現接口，回傳其支援的 API 路由元資料清單 | JSON 執行結果 |
| `POST` | `/api/auth/login` | 管理員帳號登入，回傳 session token 與 HttpOnly Cookie | JSON 結果 |
| `POST` | `/api/auth/logout` | 管理員登出並清除 session | JSON 結果 |
| `GET` | `/api/auth/me` | 檢查目前登入管理員身分狀態 | JSON 結果 |
| `GET` | `/api/keys` | 查詢所有 API Key 清單（需管理員權限） | JSON 陣列 |
| `POST` | `/api/keys` | 建立新 API Key（需管理員權限） | JSON 建立結果 |
| `POST`、`PUT` | `/api/keys/status`、`/api/keys/toggle` | 切換或變更指定 API Key 的啟用/禁用狀態（需管理員權限） | JSON 更新結果 |
| `DELETE`、`POST` | `/api/keys`、`/api/keys/delete` | 刪除指定 API Key（需管理員權限） | JSON 刪除結果 |
| `GET` | `/api/logs` | 查詢來源調用審計日誌與統計（包含總呼叫次數、各來源調用次數、各 Agent 統計與近期紀錄） | JSON 物件 |
| `DELETE`、`POST` | `/api/logs`、`/api/logs/clear` | 清空來源調用審計日誌紀錄（需管理員權限） | JSON 結果 |
| `GET`、`POST` | `/register` | 註冊來源，必須通過 API Key 校驗，未提供回傳 401，已禁用回傳 403，名稱重複回傳 409 | JSON 註冊結果 |
| `GET`、`POST` | `/refresh` | 明確觸發全站健康檢查，自動探測並自 `sources.json` 清除無法連線之來源 | JSON 更新結果 |
| `GET` | `/api/refresh` | `/refresh` 的 GET 別名 | JSON 更新結果 |
| `DELETE`、`GET` | `/delete?id=<id>` | 刪除指定來源登記（需管理員登入或攜帶註冊時之 API Key） | JSON 刪除結果 |
| `GET` | `/docs` | 線上說明文檔頁面（原生 Node.js 渲染 HTML） | HTML 網頁 |
| `GET` | `/docs/raw` | 供 Agent 直接獲取本手冊 Markdown 原始文檔 | Markdown 文本 |
| `GET` | `/styles.css` | 控制台樣式表，不是資料接口 | CSS |
| `GET` | `/app.js` | 控制台用戶端腳本，不是資料接口 | JavaScript |

---

## 3. 查詢可用來源與介面調用

### 3.1 探索來源列表：`GET /sources`

呼叫 `/sources`、`/api/sources`、`/refresh` 時，註冊中心會向每個已登記來源之 `callbackUrl` 發起連線健康檢查；**若微服務已關閉或連線失敗（如 `ECONNREFUSED` 或超時），該來源將自動自 `data/sources.json` 中移除**。

```powershell
curl.exe --noproxy "*" -s "http://localhost:3000/sources"
```

成功回應 HTTP `200`（僅回傳 ID 與功能介紹，不洩漏內部 callback URL）：

```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "description": "human resource management, please assist with employee data"
  }
]
```

- Agent 根據 `description` 判斷來源是否符合任務所需，並記錄相應的 `id`。
- 若無可用來源則回傳 `[]`。

---

### 3.2 來源元資料反射與轉發調用：`/source`

`/source` 接口具備**雙重功能**：未帶子介面名稱時回傳來源支援之 API 元資料；帶有子介面名稱時自動轉發調用。

#### 功能 A：查詢來源之 API 元資料（未指定子介面）

當未傳入 `source_name` 與 `source_pathname` 時，註冊中心會向該來源微服務查詢其支援的 API 規範並回傳：

```powershell
curl.exe --noproxy "*" -s "http://localhost:3000/source?id=<source_id>"
```

成功回應 HTTP `200`：

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "human resource",
  "description": "human resource management, please assist with employee data",
  "apis": [
    {
      "name": "get_all_employees",
      "description": "get all employees' detail informations",
      "method": "GET",
      "arguments": {},
      "apiUrl": "http://127.0.0.1:54321/get_all_employees"
    },
    {
      "name": "get_employee_detail_by_id",
      "description": "get one employee detail by id",
      "method": "POST",
      "arguments": {
        "body": {
          "id": {
            "type": "string",
            "description": "employee id"
          }
        }
      },
      "apiUrl": "http://127.0.0.1:54321/get_employee_detail_by_id"
    }
  ],
  "metadata": [ "...與 apis 內容相同（相容欄位）..." ]
}
```

- 來源 ID 可用 `id` 或 `source_id` 傳入（Query 或 JSON Body 皆可）；未提供回傳 HTTP `400`，ID 不存在回傳 HTTP `404` 與 `null`。
- 實際可用的 API 名稱**以此元資料為準**（範例中的名稱僅供示意，請勿猜測），調用前務必先查詢。
- 若來源無法回應元資料，`apis` 會是空陣列。

#### 功能 B：由註冊中心轉發調用指定子介面

當帶入 `source_name` 或 `source_pathname` 時，註冊中心自動根據元資料進行參數組裝（Query 或 JSON Body），發起調用並轉交結果給 Agent，同時自動記錄審計日誌（記錄名稱格式為 `<來源名稱>:<API 名稱>`）：

- **API 匹配規則**：`source_name` 以名稱比對（不分大小寫）；`source_pathname` 以路徑（可省略開頭 `/`）或 `apiUrl` 結尾比對。
- **參數組裝規則**：
  - `arguments.query` 宣告之參數，取自 URL 查詢字串或請求 Body 頂層欄位，附加於轉發 URL。
  - `arguments.body` 宣告之參數（僅 `POST`、`PUT`、`PATCH`、`DELETE`），優先取自請求 Body 的 `body` 物件，其次為 Body 頂層欄位，最後為 URL 查詢字串。
  - 若 API 未宣告 `arguments.body`，則將請求 Body 中除 `id`、`source_id`、`source_name`、`source_pathname`、`agent` 以外的欄位原樣轉發。
- **回應封裝**：一律回傳 `{ "success": <HTTP 狀態碼是否為 2xx>, "data": <來源回應> }`，並沿用來源之 HTTP 狀態碼。
- **錯誤回應**：找不到指定 API 回傳 HTTP `404`；無法連線至來源回傳 HTTP `502`。

**1. GET 調用範例（無須 Body 參數）：**

```powershell
curl.exe --noproxy "*" -s "http://localhost:3000/source?id=<source_id>&source_name=get_all_employees"
# 亦可透過路徑調用：
curl.exe --noproxy "*" -s "http://localhost:3000/source?id=<source_id>&source_pathname=/get_all_employees"
```

**2. POST 調用範例（攜帶 Body 參數）：**

```powershell
curl.exe --noproxy "*" -s -X POST "http://localhost:3000/source" `
  -H "Content-Type: application/json" `
  -d '{"id": "<source_id>",   "source_name": "get_employee_detail_by_id", "body": {"id": "EMP001"}}'
```

成功回應 HTTP `200`：

```json
{
  "success": true,
  "data": {
    "status": "success",
    "employee": {
      "id": "EMP001",
      "name": "Alice Smith",
      "department": "Human Resources",
      "role": "HR Director",
      "email": "alice.smith@example.com"
    }
  }
}
```

查無該員工時，來源回傳 HTTP `404`，註冊中心照樣轉交（`success` 為 `false`）：

```json
{
  "success": false,
  "data": { "status": "error", "error": "Employee not found" }
}
```

`get_all_employees` 成功時之 `data` 為 `{ "status": "success", "count": 5, "employees": [ ... ] }`，其中 `count` 為員工總數。

---

## 4. 透過註冊中心執行來源 (`/run`)

### 執行：`GET /run?source_id=<id>`

```powershell
curl.exe --noproxy "*" -s "http://localhost:3000/run?source_id=<id>"
```

### Agent 身分識別與日誌紀錄

Agent 調用時可傳入身分參數，註冊中心會自動將調用者、調用時間、耗時與狀態持久化記錄於審計日誌中：
- 方式一（URL 參數，優先）：`agent`、`agent_id` 或 `agent_name`，例如 `?source_id=<id>&agent=HR-Agent`
- 方式二（HTTP 標頭）：`X-Agent-Id`、`X-Agent` 或 `X-Agent-Name`，例如 `-H "X-Agent: HR-Agent"`
- 皆未提供時：瀏覽器 User-Agent 記為 `Web Dashboard`；其他 User-Agent 取其第一段；無任何資訊則記為 `Agent (Default)`。建議 Agent 一律明確帶入身分。

```powershell
curl.exe --noproxy "*" -s "http://localhost:3000/run?source_id=<id>&agent=HR-Agent"
```

以 `SupportedApi` 架構組織之微服務，其 `/run` 介面將回傳該服務支援之 API 路由元資料清單：

```json
{
  "success": true,
  "data": [
    {
      "name": "get_all_employees",
      "description": "get all employees' detail informations",
      "method": "GET",
      "arguments": {},
      "apiUrl": "http://127.0.0.1:54321/get_all_employees"
    },
    {
      "name": "get_employee_detail_by_id",
      "description": "get one employee detail by id",
      "method": "POST",
      "arguments": {
        "body": {
          "id": {
            "type": "string",
            "description": "employee id"
          }
        }
      },
      "apiUrl": "http://127.0.0.1:54321/get_employee_detail_by_id"
    }
  ]
}
```

- `/run` 找不到來源回傳 HTTP `404`（`{ "success": false, "error": "Source not found" }`）；來源無法連線回傳 HTTP `502`。`/run` 與 `/source` 的調用均會寫入審計日誌。

---

## 5. 來源管理與審計接口

### 5.1 調用日誌與統計：`GET /api/logs`

查詢註冊中心記錄之所有來源調用紀錄與統計：

```powershell
curl.exe --noproxy "*" -s "http://localhost:3000/api/logs"
```

回應範例：

```json
{
  "totalCalls": 42,
  "sourceStats": {
    "<source_id>": {
      "sourceId": "<source_id>",
      "sourceName": "human resource",
      "callCount": 35,
      "lastCalled": "2026-12-04T02:00:00.000Z",
      "lastAgent": "HR-Agent"
    }
  },
  "agentStats": {
    "HR-Agent": 35,
    "Web Dashboard": 7
  },
  "recentLogs": [
    {
      "id": "uuid",
      "sourceId": "<source_id>",
      "sourceName": "human resource:get_all_employees",
      "agent": "HR-Agent",
      "timestamp": "2026-12-04T02:00:00.000Z",
      "status": "success",
      "statusCode": 200,
      "durationMs": 4
    }
  ]
}
```

- 審計日誌最多保留最新 `2000` 筆（超出時淘汰最舊者），`recentLogs` 僅回傳最新 `100` 筆，依時間由新到舊排序。
- `GET /api/logs` 不需管理員權限；清空日誌（`/api/logs/clear`）才需要。
- `status` 為 `success`（來源回應 2xx）或 `failed`；無法連線至來源時 `statusCode` 為 `502`。

### 5.2 管理員帳號與操作權限體系（Admin Account & Manipulation Control）

註冊中心內建管理員帳號體系，確保**僅有通過身分驗證的管理員可以進行管理與破壞性操作**（如建立/切換/刪除 API Key、刪除來源登記、清空審計日誌）。

- **預設管理員憑據**：
  - 帳號：`admin`
  - 預設密碼：`admin123`，可於首次建立 `data/admin.json` 前以環境變數 `ADMIN_PASSWORD` 覆寫（憑證加鹽以 scrypt 哈希持久化存儲於 `data/admin.json`）
- **登入介面與自動跳轉**：
  - 前端控制台在未登入時會**直接彈出登入介面**引導管理員登入。
  - 亦可隨時點擊右上角「🔐 管理員登入」按鈕進行身分驗證，登入後可隨時點擊「登出」。
- **管理員 REST API**：
  - **管理員登入**：`POST /api/auth/login`，傳入 `{ "username": "admin", "password": "..." }`，成功回傳 `{ "success": true, "token": "...", "user": { "username": "admin" } }` 並設定 HttpOnly Cookie `admin_session`；帳號或密碼為空回傳 HTTP 400，錯誤回傳 HTTP 401。
  - **管理員登出**：`POST /api/auth/logout`，清除 active session 與 Cookie。
  - **身分檢查**：`GET /api/auth/me`，回傳 `{ "authenticated": true, "user": { "username": "admin" } }`。
  - **變更密碼**：`POST /api/auth/change-password`（需已登入），傳入 `{ "oldPassword": "...", "newPassword": "..." }`；欄位缺漏回傳 HTTP 400，舊密碼錯誤回傳 HTTP 401。
- **Session 傳遞方式**（任一即可）：Cookie `admin_session`、標頭 `X-Admin-Token: <token>` 或 `Authorization: Bearer <token>`。Session 存於記憶體，有效期 `24` 小時，註冊中心重啟後失效。
- **權限保護規則**：
  - 未經登入的請求調用 `/api/keys`（查詢、建立、切換狀態、刪除）、`/api/logs/clear`、`DELETE /api/logs` 將被拒絕並回傳 HTTP 401。
  - 刪除來源（`/delete`）必須具備管理員身分，或由微服務在下線時攜帶有效 API Key。

### 5.3 API Key 金鑰管理：`/api/keys`（需管理員權限）

註冊中心提供 API Key 全生命週期管理，支援在前端頁面視覺化操作，也可透過 REST API 進行管理：

- **查詢金鑰列表**：`GET /api/keys`
  回傳所有 API Key 清單（包含名稱、Key 值、狀態 `active` 或 `disabled`、建立時間、最後調用時間）。首次啟動時自動建立預設金鑰 `rc_live_secret_key_2026`，正式環境請自行建立新金鑰並禁用或刪除預設金鑰。
- **建立金鑰**：`POST /api/keys`
  請求 Body：`{ "name": "金鑰名稱", "key": "自訂Key(可選)" }`。若未傳入 `key` 則自動生成 `rc_` 開頭之隨機 Key。成功回傳 HTTP `201` 與 `{ "success": true, "key": { ... } }`；名稱為空回傳 HTTP `400`，自訂 Key 已存在回傳 HTTP `409`。
- **切換/設定狀態**：`POST /api/keys/status`、`POST /api/keys/toggle`、`PUT /api/keys/status`
  請求 Body：`{ "id": "<key_id>", "status": "active"|"disabled" }`。若未指定 `status` 則自動於啟用與禁用之間切換；缺少 `id` 或 `status` 非法回傳 HTTP `400`，找不到金鑰回傳 HTTP `404`。
- **刪除金鑰**：`DELETE /api/keys` 或 `POST /api/keys/delete`
  請求 Body 或 Query：`{ "id": "<key_id>" }`；找不到金鑰回傳 HTTP `404`。

### 5.4 註冊微服務：`GET /register` 或 `POST /register`（必須通過 API Key 校驗）

微服務啟動時自動透過 `source-installer.js` 調用此接口完成接入。**註冊過程中必須通過 API Key 校驗方可成功註冊，否則直接拒絕並告知需要 API Key**。

API Key 傳遞方式（支援以下任一途徑）：
- **HTTP Header**：`x-api-key: <your_key>` 或 `Authorization: Bearer <your_key>`
- **URL 查詢參數**：`?apiKey=<your_key>`（亦接受 `api_key`、`key`）
- **POST JSON Body**：`{ "apiKey": "<your_key>", ... }`（亦接受 `api_key`、`key`）

註冊參數（Query 或 JSON Body 皆可）：

| 參數 | 說明 |
| --- | --- |
| `apiKey` | 註冊金鑰（**必要**，必須為註冊中心已登記且處於 `active` 狀態之 Key） |
| `name` | 來源名稱（**必要**，必須全站唯一） |
| `description` | 來源功能說明（**必要**） |
| `callbackUrl` | 來源提供之 `/run` 完整可達位址（**必要**） |

- **成功時回傳 HTTP 200**：`{ "success": true, "id": "..." }`
- **未提供 API Key 回傳 HTTP 401**：`{ "success": false, "error": "Registration requires an API key (API key is required). 註冊微服務必須提供有效的 API Key" }`
- **API Key 無效回傳 HTTP 401**：`{ "success": false, "error": "Invalid API key. 無效的 API Key" }`
- **API Key 已被禁用回傳 HTTP 403**：`{ "success": false, "error": "API key is disabled. 該 API Key 已被禁用，無法註冊微服務" }`
- **參數不足回傳 HTTP 400**：`{ "success": false, "error": "name, description and callbackUrl are required" }`
- **名稱重複回傳 HTTP 409**：`{ "success": false, "error": "Source '<name>' already registered, please confirm" }`

### 5.5 重新整理與健康檢查：`GET /refresh` 或 `POST /refresh`（亦可用 `GET /api/refresh`）

對所有已登記來源發起連線探測（逾時 2 秒視為失效），剔除不可達之失效來源，回傳最新存活名單與清理數量。`sources` 內每筆含 `callCount`、`lastCalled`：

```json
{
  "success": true,
  "total": 1,
  "totalCalls": 42,
  "prunedCount": 1,
  "prunedIds": ["<已移除的失效 ID>"],
  "sources": [ ... ]
}
```

### 5.6 刪除來源：`DELETE /delete?id=<id>` 或 `GET /delete?id=<id>`

需管理員登入，或攜帶有效且啟用之 API Key（`x-api-key`、`Authorization: Bearer` 或 `?apiKey=`）；否則回傳 HTTP `401`。成功回傳 HTTP `200` 與 `{ "success": true }`，來源不存在回傳 HTTP `404`。

---

## 6. 微服務實作指南 (`core/source-installer.js`)

微服務提供者應使用 `core/source-installer.js` 的 `registerSource` 方法，定義 `SupportedApi` 路由映射：

```javascript
import { registerSource } from "./core/source-installer.js";

const mockEmployees = [
  { id: 'EMP001', name: 'Alice Smith', department: 'Human Resources', role: 'HR Director', email: 'alice.smith@example.com' }
];

registerSource(
  'human resource',
  'human resource management, please assist with employee data',
  [
    {
      name: 'get_all_employees',
      pathname: '/get_all_employees',
      description: "get all employees' detail informations",
      method: 'GET',
      arguments: {},
      handler: (server, req, res) => {
        res.json({ status: 'success', count: mockEmployees.length, employees: mockEmployees });
      }
    },
    {
      name: 'get_employee_detail_by_id',
      pathname: '/get_employee_detail_by_id',
      description: 'get one employee detail by id',
      method: 'POST',
      arguments: {
        body: {
          id: { type: 'string', description: 'employee id' }
        }
      },
      handler: (server, req, res) => {
        const id = req.body?.id || req.searchParams?.get('id');
        const employee = mockEmployees.find(e => e.id === id);
        if (!employee) return res.json({ status: 'error', error: 'Employee not found' }, 404);
        res.json({ status: 'success', employee });
      }
    }
  ],
  'http://127.0.0.1:3000/register',
  process.env.REGISTRY_API_KEY || 'rc_live_secret_key_2026' // 傳入有效 API Key 進行註冊
).then(result => {
  console.log('Source registered successfully:', result);
}).catch(err => {
  console.error('Failed to register source:', err);
});
```

- **API Key 取得順序**：`registerSource` 第 5 個參數 `apiKey` > 註冊 URL 之 `apiKey`/`api_key` 查詢參數 > 環境變數 `REGISTRY_API_KEY` > 預設金鑰 `rc_live_secret_key_2026`。
- **`implement` 參數格式**：可為 `SupportedApi[]` 陣列、以名稱為鍵的物件映射，或舊式單一處理函式（僅服務 `/run`）。`method` 預設 `GET`；`handler` 簽名為 `(server, req, res)`（3 個參數）或 `(req, res)`；`req.body`、`req.searchParams`、`res.json(data, status)` 皆可使用。
- **自動行為**：微服務監聽 `127.0.0.1` 之隨機連接埠，自動提供 `/run`（回傳各 API 之 `name`、`description`、`method`、`arguments`、`apiUrl` 元資料），並以 `http://127.0.0.1:<port>/run` 作為 `callbackUrl` 完成註冊；其他未定義路徑回傳 `{ name, description }`。
- **優雅關閉防護**：當伺服器關閉（調用 `server.close()` 或收到 `SIGINT` / `SIGTERM` 信號）時，`source-installer.js` 會自動向註冊中心發送 `/delete` 請求（攜帶 API Key）註銷登記。

---

## 7. 啟動、測試與常見問題

### 啟動註冊中心

```powershell
npm start
# 等同於 node --watch runRegistryCenter.js（檔案變更時自動重啟）
# 或直接執行：
node runRegistryCenter.js
```

資料存放於 `data/`：`sources.json`（來源登記）、`api-keys.json`（API Key）、`admin.json`（管理員憑據）、`source-call-logs.json`（審計日誌）。`GET /docs/raw` 與 `GET /docs` 讀取本文件 `docs/agent-context-knowledge-retrieval.md`（找不到時退回根目錄同名檔案）。

### 啟動範例微服務

```powershell
npm run install
# 或直接執行：
node runSourceServer.js
```

### 執行全套自動化測試

```powershell
npm test
```
測試套件包含：
- `tests/web-server.test.js`：底層 WebServer 路由、靜態檔案託管、路徑遍歷防護。
- `tests/frontend-backend.test.js`：前後端分離、連線健康檢查剔除、同名拒絕、調用審計日誌、`/source` 元資料與轉發調用。
- `tests/source-installer.test.js`：生命週期自動撤銷、同名錯誤詳細回報、`SupportedApi` 介面反射與執行。

### 常見問題與排除

- **無法連線或 `ECONNREFUSED`**：請確認註冊中心已透過 `npm start` 或 `node runRegistryCenter.js` 啟動並監聽埠號 `3000`。
- **啟動時出現 `EADDRINUSE`**：連接埠 `3000` 已被占用，請確認是否已有註冊中心運作，不要擅自停止其他程序。
- **未定義的路徑**：伺服器統一回傳 HTTP `404` 與 `{ "error": "Not found" }`。
- **同名註冊被拒絕**：收到 HTTP `409` 與 `{ "error": "Source '<name>' already registered, please confirm" }` 時，表示該來源名稱已被登記，請確認或更換名稱。
- **來源被健康檢查清除**：當來源微服務終止或無法連線時，註冊中心在刷新時會自動自 `sources.json` 剔除該來源，重新啟動來源程式後會自動重新登記。
