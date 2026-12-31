# 藥配中西幫你睇（Drug InterAid）

影相認藥，再用紅黃綠燈睇中藥同西藥可唔可以一齊食。為長者設計：大字、語音提示、多種風格。成個 app 得一個檔案：`index.html`。

> 只作示範同教學用途，唔可以代替醫生、藥劑師或中醫師嘅專業意見。

## 功能

- **影相認藥**：一張相可以有幾隻藥，AI 逐隻認、逐隻裁圖，再逐個彈窗（1/3、2/3、3/3）確認加入藥物清單。
- **AI 認唔到**：彈出 A、B、C 三個選項；都唔係嘅話，可以講出或者打字輸入藥名，AI 會畫一幅圖再加入清單。
- **語音／打字加藥**：唔使影相，直接講或者打藥名。
- **藥物對比**：喺清單剔藥，AI 逐對判斷（西藥對西藥、中藥對西藥、中藥對中藥），出紅黃綠燈。
- **查資料**：每張結果卡有 Google 搜尋；藥物屬於醫管局「藥物教育資訊」有單張嘅類別，就會多一個醫管局連結。
- **長者友善**：語音提示開關、AI 分析時有進度條、燈號入面有 ✕ ! ✓ 符號（紅綠色盲都分到）。
- **六種風格**：透明玻璃、磨砂玻璃、色盲友善、清新朝氣、像素、原創（最初 Android 版嘅樣）。
- **中文／English** 切換。

## 紅黃綠燈標準

綠燈代表未發現已知衝突，唔代表保證安全。未有研究資料嘅組合都會出綠燈，並會標明「未有研究資料，唔代表安全」。

| 燈號 | 意思 | 幾時出 |
| --- | --- | --- |
| ✕ 紅燈 | 唔可以一齊食 | 已知有嚴重相互作用，而且錯開時間都避唔到；或者 AI 認唔清隻藥、判斷唔到 |
| ! 黃燈 | 要錯開 2 或 4 個鐘 | 文獻記載錯開時間就解決到，例如一隻藥阻住另一隻吸收 |
| ✓ 綠燈 | 未發現已知衝突 | 暫時未發現已知而具臨床意義嘅相互作用，例如醫生經常一齊處方；未有研究資料嘅組合亦出綠燈並加標示；唔代表保證安全 |

## AI 功能喺邊度用得

認藥、對比同畫圖有兩條路：

1. **喺 Claude 入面開**：用 Claude artifact 嘅功能（`claude.use("sample")`），唔使設定。Claude 語音同撳住講嘢（`"tts"`、`"dictation"`）只有呢度先有。
2. **喺 GitHub Pages 開**：網頁會將問題交畀一個細後端（Cloudflare Worker，程式喺 `worker/worker.js`），由後端加上 API key 再問 Claude API。語音提示改用手機內置語音。

後端嘅網址填喺 `index.html` 入面嘅 `AI_ENDPOINT`。留空嘅話，撳「分析藥物」或者「檢測藥物衝突」會顯示「此頁面暫時用唔到 AI 功能」。

**API key 只可以擺喺 Cloudflare 嘅 Secret，唔可以寫入呢個 repo 任何檔案**，因為 repo 係公開嘅。`AI_ENDPOINT` 只係一個網址，唔係 key。

## 後端設定（Cloudflare Worker）

1. 喺 Cloudflare 開一個 Worker，將 `worker/worker.js` 成份貼入去，Deploy。
2. Settings → Variables and Secrets，加一個 **Secret**，名叫 `ANTHROPIC_API_KEY`，值係你喺 Claude Console 開嘅 API key。
3. 將 Worker 嘅網址（`https://….workers.dev`）填入 `index.html` 嘅 `AI_ENDPOINT`，再 push。

後端已有嘅保護：

| 保護 | 預設 |
| --- | --- |
| 只接受指定網站嘅請求 | `https://graceta7899.github.io`（可用變數 `ALLOWED_ORIGINS` 改） |
| 每個 IP 每分鐘上限 | 40 次 |
| 全日總上限 | 1,000 次（可用變數 `DAILY_LIMIT` 改）；2027 年 2 月 27、28 日（香港時間）自動升到 5,000 次 |
| 問題同相片大細上限 | 12,000 字、約 3 MB |

限制：每分鐘上限係記喺 Worker 嘅記憶體，Cloudflare 同時行幾個副本時只係大約準確。綁咗一個名叫 `LIMITS` 嘅 KV 之後，每日次數同估算使費會儲喺度（每幾秒儲一次，所以都係大約數），亦會開通私人使費頁 `/usage`：要喺 KV 加一項 `view_key`，再用 `/usage#k=<view_key>` 打開。`view_key` 唔好寫入呢個 repo。來源網站檢查只擋到其他網頁，擋唔到識寫程式嘅人直接 call。所以最穩陣嘅上限，係喺 Claude Console 嗰邊只充少量額度，或者設定每月消費上限。

## 點樣開

- **GitHub Pages**：Settings → Pages → Build and deployment → Source 揀 *Deploy from a branch* → Branch 揀 `main`、`/ (root)` → Save。
- **本機**：直接用瀏覽器開 `index.html`。

## 檔案

| 檔案 | 內容 |
| --- | --- |
| `index.html` | 成個 app（HTML、CSS、JavaScript） |
| `img/` | App icon 同原本 Android 版嘅圖片（原創風格用） |
| `.nojekyll` | 叫 GitHub Pages 原封不動咁出檔案 |
| `worker/worker.js` | 後端：幫網頁保管 API key 同問 AI（放喺 Cloudflare，唔係 GitHub Pages 行） |

## 資料同私隱

- 帳戶、藥物清單同歷史記錄只存喺嗰部裝置嘅瀏覽器（localStorage），冇伺服器，清除瀏覽器資料就會冇咗。
- 用 AI 功能時，相片同藥名會傳去 AI 分析；GitHub Pages 版會先經 Cloudflare Worker 再去 Claude API。影相前最好遮住藥袋上面嘅姓名。
