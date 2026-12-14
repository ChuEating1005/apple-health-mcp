# Apple Health MCP server（Cloudflare Workers）

[English](README.md) | 繁體中文

把 iPhone 的健康資料（睡眠、HRV、心率、靜止心率、步數、最大攝氧量、跑姿）用捷徑每天上傳到你自己的 Cloudflare Worker，再當成 Claude 的自訂連接器來讀。資料只存在你自己的 Cloudflare 帳號裡（D1 資料庫）。

```
iPhone 捷徑 ──POST /ingest (INGEST_TOKEN)──▶ Worker ──▶ D1
Claude ──/mcp (OAuth，登入時輸入 OWNER_PASSWORD)──▶ Worker ──▶ 唯讀工具
```

## 提供給 Claude 的工具（全部唯讀）

| 工具 | 內容 |
| --- | --- |
| `list_metrics` | 已同步哪些資料、每種多少筆、最後一筆時間（先用它確認資料新不新） |
| `get_recovery` | **一次看完每日狀態**：睡眠與各階段、HRV、靜止心率、步數、最新 VO2 max，每天、每週或每月一列 |
| `get_running_form` | **每次跑步一列**：心率、步頻、步幅、垂直振幅、觸地時間，含百分位數和前三分之一與後三分之一的平均。加 `split_min` 會再列出每幾分鐘的變化 |
| `get_sleep` | 每晚的上床、起床時間，總睡眠、核心、深層、REM、清醒分鐘數 |
| `get_hrv` | 每日 HRV（SDNN，毫秒）平均、最低、最高，或逐筆 |
| `get_heart_rate` | 每日靜止心率，以及心率平均、最低、最高，或某幾天的逐筆 |
| `get_steps` | 每日步數（iPhone 和 Apple Watch 不會重複加總） |
| `get_metric` | 捷徑送上來的任何其他資料（例如 `vo2_max`、`active_energy`）。加 `interval_min` 會回傳每段時間的平均、最低、最高，不用讀逐筆 |

回傳格式是精簡表格（`columns` 和 `rows`），少佔 Claude 的 context。

跑步是從 Apple Watch 的跑姿資料判斷的：停超過 10 分鐘就算新的一次，最多回傳最近 30 次。步頻需要跑步當下的逐筆步數，只有每日總步數時不會顯示。沒有距離和配速。

日期一律用 `wrangler.jsonc` 裡的 `TIMEZONE`（範本是 `Asia/Taipei`，請改成你的時區）。睡眠算在「起床那天」，18:00 以後結束的片段算到隔天早上。

## 安全設計

- `/ingest` 只收帶 `Authorization: Bearer <INGEST_TOKEN>` 的請求。
- `/mcp` 一定要有 OAuth token。Claude 連接時會跳出這個 Worker 的登入頁，輸入 `OWNER_PASSWORD` 才會核發 token；頁面會顯示授權後要回到哪個網址（應該是 `claude.ai`）。
- 密碼錯 10 次會鎖該 IP 一小時。token 預設 1 小時，靠 refresh token 續用，閒置 30 天失效。
- 沒有任何不需驗證就能讀資料的路徑。
- 選用：設定 `MCP_API_KEY` 後，也可以用「API key / Authorization: Bearer」的方式連接（不走 OAuth）。

---

## 1. 部署

需要 Node.js 22.19 以上和一個 Cloudflare 帳號（免費方案就夠）。

```bash
git clone https://github.com/ChuEating1005/apple-health-mcp.git
cd apple-health-mcp
npm install
cp wrangler.example.jsonc wrangler.jsonc   # 你自己的設定，不會進 git
npx wrangler login
```

建立資料庫和 KV，把印出來的 id 貼到 `wrangler.jsonc` 的 `REPLACE_WITH_...` 兩處（如果 wrangler 問要不要自動寫進設定檔，選否，以免重複）：

```bash
npx wrangler d1 create apple-health
npx wrangler kv namespace create OAUTH_KV
```

建立資料表、部署：

```bash
npm run db:init:remote
npx wrangler deploy
```

部署完會印出網址，例如 `https://apple-health-mcp.<你的子網域>.workers.dev`。接著設定兩個密鑰（各產生一個隨機字串，至少 16 個字元）：

```bash
openssl rand -base64 32            # 產生一個，複製起來
npx wrangler secret put INGEST_TOKEN     # 貼上（給捷徑用）
openssl rand -base64 24
npx wrangler secret put OWNER_PASSWORD   # 貼上（連接 Claude 時輸入，記到密碼管理器）
```

密鑰設定後立即生效，不用重新部署。用 curl 測一下上傳：

```bash
curl -X POST https://apple-health-mcp.<子網域>.workers.dev/ingest \
  -H "Authorization: Bearer <INGEST_TOKEN>" \
  -d '{"metric":"test","unit":"count","values":"1","starts":"2026-12-14T03:00:00+08:00","ends":"2026-12-14T03:01:00+08:00"}'
```

看到 `"ok": true` 和 `"inserted": 1` 就成功了。刪掉這筆測試資料：

```bash
npx wrangler d1 execute apple-health --remote --command "DELETE FROM samples WHERE metric = 'test'"
```

## 2. iPhone 捷徑

在「捷徑」App 新增一個捷徑，命名「上傳健康資料」。每種資料做一組下面的動作（做好一組後長按動作可以複製，再改類型和名稱）。

| 資料 | 健康樣本類型 | metric | unit |
| --- | --- | --- | --- |
| 睡眠 | 睡眠分析 Sleep Analysis | `sleep` | （留空） |
| HRV | 心率變異性 Heart Rate Variability | `hrv` | `ms` |
| 靜止心率 | 靜止心率 Resting Heart Rate | `resting_heart_rate` | `count/min` |
| 心率 | 心率 Heart Rate | `heart_rate` | `count/min` |
| 步數 | 步數 Steps | `steps` | `count` |
| 最大攝氧量（選用） | 心肺適能 Cardio Fitness | `vo2_max` | `mL/kg/min` |
| 步幅（選用） | 跑步步幅 Running Stride Length | `running_stride_length` | `m` |
| 垂直振幅（選用） | 跑步垂直振幅 Running Vertical Oscillation | `running_vertical_oscillation` | `cm` |
| 觸地時間（選用） | 跑步觸地時間 Running Ground Contact Time | `running_ground_contact_time` | `ms` |

每一組的動作（括號內是英文介面名稱）：

1. **尋找健康樣本（Find Health Samples）**：類型選上表；加篩選「開始日期」「在最近」**2 天**；排序「開始日期」；不要限制數量。
2. **取得健康樣本的詳細資訊（Get Details of Health Sample）**：選「值（Value）」，輸入是第 1 步的「健康樣本」。
3. **合併文字（Combine Text）**：用「新行（New Lines）」合併第 2 步。再加 **設定變數（Set Variable）**，命名 `值`。
4. 再一個 **取得健康樣本的詳細資訊**：選「開始日期（Start Date）」，輸入一樣是第 1 步的健康樣本。
5. **格式化日期（Format Date）**：日期格式選「ISO 8601」，打開「包含時間（Include Time）」。
6. **合併文字**（新行）→ **設定變數** `開始`。
7. 第 4–6 步再做一次，改成「結束日期（End Date）」→ 變數 `結束`。
8. （睡眠和步數建議做）**取得健康樣本的詳細資訊** 選「來源（Source）」→ **合併文字**（新行）→ 變數 `來源`。
9. **取得 URL 內容（Get Contents of URL）**：
   - URL：`https://apple-health-mcp.<子網域>.workers.dev/ingest`
   - 方法：`POST`
   - 標頭：`Authorization` = `Bearer <INGEST_TOKEN>`（Bearer 後面有一個空格）
   - 要求本文：`JSON`，加這些欄位（類型都選「文字」）：
     - `metric` = 上表的 metric
     - `unit` = 上表的 unit
     - `values` = 變數 `值`
     - `starts` = 變數 `開始`
     - `ends` = 變數 `結束`
     - `sources` = 變數 `來源`（沒做第 8 步就不加）

第一次先手動執行，並在最後加 **顯示結果（Show Result）** 看回應：每種應該看到 `"ok": true` 和 `inserted` 的數量。第一次想補舊資料，可以暫時把第 1 步改成最近 30 天跑一次，再改回 2 天。重複上傳不會有重複資料。

如果回應是 `column lengths differ`，通常是第 5 步沒有把每個日期都轉成 ISO 8601；確認「格式化日期」的輸入是第 4 步的整個清單。

### 每天自動執行

捷徑 App →「自動化」→「＋」→「特定時間（Time of Day）」→ 例如每天 **09:00** →「每天」→ 選「立即執行（Run Immediately）」，關掉「執行時通知」也可以 → 動作選「執行捷徑」→「上傳健康資料」。

**注意**：iPhone 鎖定時讀不到健康資料，自動化會失敗。挑一個你通常在用手機的時間；或另外加一個觸發條件，例如「打開某個 App 時」，多跑幾次也不會重複。

## 3. 加到 Claude

1. 在 Claude 的連接器設定新增自訂連接器（claude.ai 是「Customize → Connectors →＋ Add → Add custom connector」；Claude Duet 在「設定 → 外掛程式」或「連線」裡找「新增自訂連接器」）。
2. 網址填 `https://apple-health-mcp.<子網域>.workers.dev/mcp`（**要包含 `/mcp`**）。
3. 登入方式選 **OAuth**（自動註冊 DCR 或 Claude 的 OAuth client CIMD 都可以）。
4. 按連接後會開這個 Worker 的登入頁。確認頁面寫的回傳網址是 `claude.ai`，輸入 `OWNER_PASSWORD`，按「允許」。
5. 回到 Claude 問「我最近一週睡得怎樣？」測試。

如果介面只提供 API key 方式：先 `npx wrangler secret put MCP_API_KEY` 設一個長隨機字串，連接器選 API key，送出方式選「Authorization: Bearer」。

## 費用與限制

Cloudflare 免費方案：Workers 每天 10 萬次請求、D1 5 GB 儲存、KV 每天 1000 次寫入。個人一天幾次上傳加上 Claude 讀取，遠低於上限。

## 本機測試

```bash
cp .dev.vars.example .dev.vars    # 改裡面的值
npm run db:init:local
npm run dev                        # http://localhost:8787
npm test                           # 用模擬資料測試，不需要 Cloudflare 帳號
```

## 檔案

- `src/index.ts`：路由、OAuth provider
- `src/auth.ts`：OAuth 登入頁（OWNER_PASSWORD）
- `src/ingest.ts`：`POST /ingest`
- `src/mcp.ts`：MCP 工具
- `src/queries.ts`：查詢、每日彙整、睡眠分段
- `src/recovery.ts`：每日狀態總覽
- `src/running.ts`：判斷跑步、計算跑姿
- `src/compact.ts`：舊資料整理
- `schema.sql`：D1 資料表
- `wrangler.example.jsonc`：Worker 設定範本，複製成 `wrangler.jsonc` 使用

## 更新版本

`git pull` 之後，先建立新的資料表再部署，不會動到現有資料：

```bash
npm install
npm run db:init:remote
npx wrangler deploy
```

## 舊資料自動整理

每天 20:17 UTC（台灣時間 04:17）會把 90 天前的心率和步數，壓縮成每天每個來源一筆的統計（`daily_stats`），並刪除那些逐筆紀錄。刪除前會先存下每次跑步的平均、最高心率和步頻（`run_stats`），所以 `get_running_form` 查舊的跑步仍然看得到，只有 `split_min` 分段裡的心率會消失。每日平均、最低、最高和總和不變；睡眠、HRV、靜止心率不受影響。跑姿資料保留逐筆，因為百分位數和疲勞變化需要它們；一週跑四次，一年大約增加 30 萬筆。保留天數在 `src/compact.ts` 的 `KEEP_DAYS`，執行時間在 `wrangler.jsonc` 的 `triggers`。

## 授權

[MIT](LICENSE)
