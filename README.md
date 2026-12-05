# Registry Center 服務來源註冊與 Agent 知識檢索中心

[![Node.js](https://img.shields.io/badge/Node.js-v18%2B-green.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero%20(Pure%20Node.js)-blue.svg)](package.json)
[![License](https://img.shields.io/badge/License-MIT-purple.svg)](LICENSE)

> **集中管理微服務來源、API Key 金鑰鑑權、Agent 資料介面探索、動態連線健康度監控與調用審計。**  
> 純原生 Node.js 實現（零第三方 npm 依賴），專為 AI Agent 上下文與微服務數據檢索打造的高效能統一網關。

---

## 🌟 核心特性 (Key Features)

- **🛡️ 統一網關與 Agent 代理存取**：為 AI Agent 提供唯一數據探索入口（`GET /sources`、`GET/POST /source`），屏蔽內部微服務拓撲與實體網址，杜絕 Agent 私自猜測與越權存取。
- **🔑 API Key 全生命週期鑑權**：支援 API Key 的建立、即時啟用/禁用、安全遮罩與持久化；微服務在向 `/register` 註冊時必須通過金鑰校驗，未提供或已禁用將直接攔截。
- **🔐 管理員安全體系 (Admin Auth)**：內建加鹽 `scrypt` 哈希憑證驗證（預設帳號 `admin` / `admin123`）。控制台首屏即為管理員登入閘道，**未登入前嚴格不請求、不載入任何業務資料**，有效防範未授權竄改。
- **🖥️ 沉浸式全螢幕側邊欄儀表板**：
  - 100% 視口全螢幕佈局（`100vw` & `100vh`）。
  - 左側固定式深色側邊欄（`overflow: hidden`，選單絕不滾動），整合核心導覽、狀態徽章與管理員操作。
  - 右側主面板獨立滾動，支援即時在線除錯執行、查看特定來源之調用審計日誌。
  - 狀態持久化聯動（`localStorage` + URL 錨點 `#sources` / `#keys`），重新整理頁面穩定保留當前選中視圖。
- **⚡ 動態連線健康檢查 (Auto Pruning)**：觸發 `/refresh` 時自動探測所有登記來源之可達性；若微服務下線或連線失敗，自動自 `data/sources.json` 中剔除失效來源。
- **📖 原生 Markdown 文檔渲染引擎**：
  - 基於 Node.js 內建模組打造的極速解析器（耗時僅約 3ms，無任何外部依賴）。
  - `GET /docs`：美觀的在線手冊頁面，支援目錄錨點跳轉、代碼一鍵複製、表格美化與提示框。
  - `GET /docs/raw`：直接輸出原始 Markdown 文本，專供 Agent 獲取系統提示詞上下文與知識庫。
- **📦 微服務安裝器 SDK (`core/source-installer.js`)**：微服務提供端僅需一行 `registerSource()` 即可定義支援的 API 路由，自帶啟動自動註冊與伺服器關閉時的優雅註銷防護。

---

## 🏗️ 系統架構 (Architecture)

```text
       +-----------------------------------------------------------+
       |                     AI Agent / 用戶端                     |
       +-----------------------------------------------------------+
                                     |
               +---------------------+---------------------+
               | HTTP REST (Port 3000)                     |
               v                                           v
+-------------------------------+         +--------------------------------+
|    全螢幕管理控制台 SPA       |         |   Agent 統一調用與探索入口     |
|   (首屏登入 / 側邊欄導航)     |         |   /sources, /source, /run      |
+-------------------------------+         +--------------------------------+
               |                                           |
               +---------------------+---------------------+
                                     v
       +-----------------------------------------------------------+
       |               Registry Center 核心調度網關                |
       |  - 路由分發 (WebServer)         - API Key 驗證引擎        |
       |  - 管理員身分鑑權 (Admin Auth)  - 原生 Markdown 渲染器    |
       |  - 動態連線探活 (HealthCheck)   - 調用審計日誌 (CallLogs) |
       +-----------------------------------------------------------+
                        |                          |
            +-----------+                          +-----------+
            | 持久化資料                           | 轉發執行 (Proxy)
            v                                      v
  data/sources.json                       +------------------------+
  data/api-keys.json                      |   外部微服務 1 (HR)    |
  data/admin.json                         +------------------------+
  data/source-call-logs.json              |   外部微服務 2 (Order) |
                                          +------------------------+
```

---

## 🚀 快速上手 (Quick Start)

本專案採用 Node.js 原生 ESM 模組，不需要執行 `npm install` 安裝任何第三方依賴。

### 1. 啟動註冊中心 (Registry Center)

```powershell
npm start
# 或直接執行：
node runRegistryCenter.js
```
伺服器將在 `http://localhost:3000` 啟動監聽。

### 2. 存取控制台與在線文檔

- **控制台首頁**：[http://localhost:3000/](http://localhost:3000/)  
  *預設管理員帳號*：`admin` / *密碼*：`admin123`
- **在線說明手冊**：[http://localhost:3000/docs](http://localhost:3000/docs)
- **Agent 原始文檔**：[http://localhost:3000/docs/raw](http://localhost:3000/docs/raw)

### 3. 啟動範例微服務 (Microservice Demo)

開啟另一個終端視窗：
```powershell
npm run install
# 或直接執行：
node runSourceServer.js
```
範例人事管理微服務（`human resource`）將自動啟動並憑 API Key 向註冊中心完成登記。

---

## 📡 接口清單 (API Reference)

所有路徑均以 `http://localhost:3000` 為基準：

| 方法 | 路徑 | 說明 | 鑑權要求 |
| --- | --- | --- | --- |
| `GET` | `/` | 瀏覽器管理控制台（純靜態 SPA，首屏管理員登入） | 訪客/管理員 |
| `POST` | `/api/auth/login` | 管理員登入，回傳 session token 與 Cookie | 公開 |
| `POST` | `/api/auth/logout` | 管理員登出並清除 session | 公開 |
| `GET` | `/api/auth/me` | 查詢目前管理員身分狀態 | 公開 |
| `GET` | `/sources` | 列出所有存活來源的 ID 與介紹（供 Agent 探索） | 公開 |
| `GET` | `/api/sources` | 列出完整登記清單（含 URL、調用次數等） | 公開 |
| `GET` | `/source?id=<id>` | 查詢指定來源之元資料與支援的 API 路由清單 | 公開 |
| `GET`、`POST` | `/source` | 轉發執行指定來源之子介面（帶入 `source_name` 與參數） | 公開 |
| `GET` | `/run?source_id=<id>` | 執行指定來源之探索介面 | 公開 |
| `GET` | `/api/keys` | 查詢所有 API Key 清單 | **需管理員權限** |
| `POST` | `/api/keys` | 建立新 API Key | **需管理員權限** |
| `POST`、`PUT` | `/api/keys/status` | 啟用或禁用指定 API Key | **需管理員權限** |
| `DELETE`、`POST` | `/api/keys/delete` | 刪除指定 API Key | **需管理員權限** |
| `GET` | `/api/logs` | 查詢來源調用審計日誌與統計 | 公開 |
| `DELETE`、`POST` | `/api/logs/clear` | 清空來源調用審計日誌 | **需管理員權限** |
| `GET`、`POST` | `/register` | 微服務註冊登記入口 | **需有效 API Key** |
| `GET`、`POST` | `/refresh` | 全站連線探測，剔除不可達之失效來源 | 公開 |
| `DELETE`、`GET` | `/delete?id=<id>` | 註銷指定來源登記 | **需管理員或 API Key** |
| `GET` | `/docs` | 線上說明文檔頁面（原生 Node 渲染） | 公開 |
| `GET` | `/docs/raw` | 供 Agent 直接獲取的純 Markdown 文檔 | 公開 |

---

## 🛠️ 微服務接入指南 (`core/source-installer.js`)

微服務提供者可使用內建的 `registerSource` 方法，定義宣告式路由對映：

```javascript
import { registerSource } from "./core/source-installer.js";

registerSource(
  'human resource',
  '人事資料管理微服務，提供員工基本資料與薪資查詢',
  [
    {
      name: 'get_all_employees',
      pathname: '/employees',
      description: '查詢所有員工名單',
      method: 'GET',
      handler: (req, res) => {
        res.json({ status: 'success', employees: [ ... ] });
      }
    },
    {
      name: 'get_employee_detail',
      pathname: '/employee',
      description: '依工號查詢員工詳細資料',
      method: 'GET',
      arguments: {
        query: [{ name: 'id', description: '員工工號 (如 EMP001)', required: true }]
      },
      handler: (req, res) => {
        const id = req.searchParams?.get('id');
        res.json({ status: 'success', employee: { id, name: 'Alice' } });
      }
    }
  ],
  'http://127.0.0.1:3000/register',
  process.env.REGISTRY_API_KEY || 'rc_live_secret_key_2026' // 傳入有效 API Key 完成驗證註冊
).then(result => {
  console.log('微服務已成功註冊至註冊中心:', result);
}).catch(err => {
  console.error('註冊失敗:', err);
});
```

---

## 🧪 執行自動化測試 (Testing)

專案內建完整的單元測試與端到端整合測試套件：

```powershell
npm test
```

測試涵蓋：
- **WebServer 測試**（`tests/web-server.test.js`）：路由匹配、靜態資源託管、路徑穿越防護、404 處置。
- **前後端與鑑權測試**（`tests/frontend-backend.test.js`）：首屏登入防護、管理員權限攔截、API Key 完整生命週期（建立、禁用阻擋、重啟接入、徹底刪除）、健康探活自動修剪、原生文檔渲染（無占位符殘留）、轉發調用。
- **微服務安裝器測試**（`tests/source-installer.test.js`）：金鑰缺漏與無效攔截、名稱重複阻擋、API 路由反射、優雅下線自動註銷。

---

## 📁 專案目錄結構 (Project Structure)

```text
.
├── core/
│   ├── markdown-renderer.js    # 純 Node 原生 Markdown 轉 HTML 渲染引擎
│   ├── registry-center.js      # 註冊中心核心邏輯、鑑權中介軟體與 REST 路由
│   ├── source-installer.js     # 微服務接入 SDK (支援宣告式路由與生命週期管理)
│   └── web-server.js           # 零依賴原生 WebServer 封裝
├── data/
│   ├── admin.json              # 管理員憑據持久化檔案 (加鹽 scrypt 哈希)
│   ├── api-keys.json           # API Key 儲存檔案
│   ├── source-call-logs.json   # 調用審計日誌
│   └── sources.json            # 存活微服務來源清單
├── docs/
│   └── agent-context-knowledge-retrieval.md # Agent 數據獲取手冊與系統設計規格
├── public/
│   ├── app.js                  # 控制台 SPA 邏輯 (鑑權守衛、側邊欄切換、持久化)
│   ├── index.html              # 控制台首頁 (首屏登入卡片 + 全螢幕儀表板)
│   └── styles.css              # 現代化控制台樣式表
├── tests/
│   ├── frontend-backend.test.js # 前後端分離、權限鑑權與全流程整合測試
│   ├── source-installer.test.js # 來源安裝器與生命週期測試
│   └── web-server.test.js       # 原生伺服器基礎方法測試
├── package.json
├── runRegistryCenter.js        # 註冊中心伺服器啟動入口
└── runSourceServer.js          # 範例人事微服務啟動入口
```

---

## 📄 授權條款 (License)

[MIT License](LICENSE)
