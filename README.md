# 看板

每個交易日自動抓取證交所、櫃買中心與期交所的收盤資料，更新成一個靜態網站。
由 GitHub Actions 定時執行，不需要自己的主機，也不需要 API 金鑰。

## 安裝（第一次約需 10 分鐘）

1. 在 GitHub 建立一個新的 **Public** repository（免費帳號的 GitHub Pages 只支援公開 repository）。
2. 把這個資料夾的全部內容上傳到 repository 最上層：**Add file → Upload files**。
3. 確認 `.github/workflows/update.yml` 有上傳成功。這是隱藏資料夾，很容易漏掉。
   如果沒有，選 **Add file → Create new file**，檔名輸入 `.github/workflows/update.yml`，再貼上檔案內容。
4. **Settings → Pages → Build and deployment → Source** 選 **GitHub Actions**。
5. **Actions → 更新台股資料 → Run workflow**。第一次會補齊最近 20 個交易日，約 6 至 10 分鐘。
6. 完成後，網址會顯示在那次執行的頁面上，格式是 `https://帳號.github.io/repository名稱/`。

之後每週一到週五，台北時間 16:47 和 21:37 會自動更新。GitHub 的排程有時會延遲幾分鐘到一小時。

## 檔案

| 檔案 | 用途 |
|---|---|
| `themes.txt` | 題材名單，可以自己增減題材和股票 |
| `margin.txt` | 「ETF 累積趨勢」固定顯示的名單，可以自己增減。同一行的代號會合併計算 |
| `update.py` | 抓資料的程式，只用 Python 內建套件 |
| `.github/workflows/update.yml` | 定時執行與發布網站 |
| `site/index.html`、`site/app.js` | 網頁 |
| `site/draw.js` | 大盤圖表的畫線工具。畫好的線存在各自的瀏覽器，不會上傳 |
| `site/data/` | 程式產生的資料，不用手動修改 |

## 資料來源

| 內容 | 來源 |
|---|---|
| 個股行情、指數、漲跌家數 | 證交所 `afterTrading/MI_INDEX` |
| 加權指數分時走勢、每分鐘成交金額 | 證交所 `TAIEX/MI_5MINS_INDEX`、`afterTrading/MI_5MINS` |
| 大盤歷史走勢 | 證交所 `afterTrading/FMTQIK` |
| 加權指數日 K（週 K、月 K 由此合併；分 K 由 5 秒指數計算） | 證交所 `TAIEX/MI_5MINS_HIST` |
| 三大法人金額、個股法人買賣超 | 證交所 `fund/BFI82U`、`fund/T86` |
| 融資融券、信用交易統計（上市） | 證交所 `marginTrading/MI_MARGN` |
| 主動式 ETF 市值排名（發行股數 × 收盤價） | 證交所 `fund/MI_QFIIS` |
| 主動式 ETF 每日買賣 | 投信官網每天公布的持股，前後兩天相減。目前支援統一、中信、復華、群益；群益只提供最新一天，所以從第一次執行那天開始累積 |
| ETF 外資買賣超與融資的歷史、重電股成交金額的歷史 | FinMind，之後每天用證交所的資料 |
| 類股成交比重 | 證交所 `afterTrading/BFIAMU`；重電用 `themes.txt` 的名單加總 |
| 上櫃個股外資、投信買賣超 | 櫃買中心開放資料 `tpex_3insti_daily_trading`，只提供最新一天 |
| 上櫃個股行情（成交量突然增加） | 櫃買中心開放資料 `tpex_mainboard_quotes`，只提供最新一天 |
| 信用交易統計（上櫃） | 櫃買中心開放資料 `tpex_mainboard_margin_balance`，只提供最新一天，沒有融資金額 |
| 價平選擇權報價與每分鐘走勢 | 期交所開放資料「選擇權每日交易行情」「每日選擇權每筆成交資料」 |
| P/C 未平倉比、價平和、價平和每日歷史（與上週比） | 用 FinMind `TaiwanOptionDaily` 計算，當天傍晚就有；FinMind 沒有時用期交所。未平倉比不含當天到期的合約，和期交所算法相同 |
| 波動率指數（估算） | 用 FinMind `TaiwanOptionDaily` 的結算價，依期交所公開的編製公式計算，存在 `site/data/vix.json`。不是期交所的官方數字 |
| P/C 成交量比 | 期交所 `PutCallRatio`；公布前先用 FinMind 的日盤加夜盤成交量計算，會有小差距 |
| 大戶持股（每週） | 集保結算所開放資料「集保戶股權分散表」 |
| 櫃買指數日線 | 櫃買中心開放資料 `tpex_index`；成交金額與約 4 年的歷史由 FinMind 補齊 |
| 台指期行情、法人留倉、選擇權未平倉、大額交易人 | 期交所開放資料 `openapi.taifex.com.tw` |
| 台指期全日盤當日走勢與分 K | 期交所開放資料 `TimeAndSalesData`（約 227 MB，每個交易日下載一次） |
| 台指期全日盤日 K（兩年） | FinMind |
| 三大法人小台、微台淨口數；台指期、各月合約未平倉、法人期貨與選擇權部位的歷史（約 13 個月） | FinMind，免費方案限非商業用途，須標示來源 |

大戶持股只提供最新一週，所以每週存一份累積。2026/4/30 到 12/18 的資料由公開備份 [wirelessr/tdcc-opendata-archive](https://github.com/wirelessr/tdcc-opendata-archive) 保存的集保原始 CSV 轉換而來（集保資料採政府資料開放授權條款第 1 版）。
上櫃個股 2026/11/27 到 12/31 的資料在 `otc-seed.json.gz`，由公開備份 [johnsophia-hub/tw-market-opendata-daily](https://github.com/johnsophia-hub/tw-market-opendata-daily) 保存的櫃買中心開放資料整理而來（資料採政府資料開放授權條款第 1 版）。
分時走勢與分 K 從最近 20 個交易日起逐日累積。
期交所開放資料只提供最新交易日（P/C 比約 20 天），所以選擇權各履約價的未平倉、大額交易人從第一次執行那天開始累積。
抓取失敗的項目會記在 `site/data/status.json`。

## 在自己的電腦上執行

需要 Python 3.9 以上。

```
python update.py
python -m http.server 8000 --directory site
```

然後用瀏覽器開啟 `http://localhost:8000`。直接點兩下 `index.html` 會讀不到資料。

## 常見問題

- **想改題材或股票**：在 GitHub 打開 `themes.txt`，按右上角的鉛筆圖示修改，按 **Commit changes** 儲存，再執行一次更新。
- **題材的金額怎麼算**：買賣超股數乘上當日收盤價，是估算值。三大法人是外資、投信、自營商（自行買賣加避險）的合計。
- **想補之前的台指期當日走勢**：用瀏覽器到期交所「前 30 個交易日期貨每筆成交資料」，下載 CSV 欄的檔案（例如 `Daily_2026_12_24.zip`），不要解壓縮，直接上傳到 repository 最上層，再執行一次更新。匯入完成後可以刪除。
- **想補之前的價平選擇權走勢**：同樣的做法，改到「前 30 個交易日選擇權每筆成交資料」下載。「與上週比」需要的更早日期也可以補。
- **執行失敗**：到 Actions 點開那次執行看紀錄。抓取失敗的項目，下次執行會自動補。
- **每次都連線失敗**：證交所可能擋住了 GitHub 的主機。改在自己的電腦上執行 `update.py`，再把 `site/data` 上傳。
- **想補更多歷史**：執行 `python update.py --days 60`。請保留程式裡的請求間隔，太快會被證交所暫時封鎖。
- **改更新時間**：修改 `update.yml` 的 `cron`，用的是 UTC，等於台北時間減 8 小時。

資料僅供參考，不構成投資建議。公開或商業使用前，請確認證交所、櫃買中心與期交所的資料使用規定。
