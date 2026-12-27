# 台股收盤看板

每個交易日自動抓取臺灣證券交易所的收盤資料，更新成一個靜態網站。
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
| `update.py` | 抓資料的程式，只用 Python 內建套件 |
| `.github/workflows/update.yml` | 定時執行與發布網站 |
| `site/index.html`、`site/app.js` | 網頁 |
| `site/data/` | 程式產生的資料，不用手動修改 |

## 資料來源

都是 `https://www.twse.com.tw/rwd/zh/` 下的證交所資料：

| 內容 | 路徑 |
|---|---|
| 個股行情、指數、類股、漲跌家數 | `afterTrading/MI_INDEX` |
| 大盤歷史走勢 | `afterTrading/FMTQIK` |
| 三大法人金額 | `fund/BFI82U` |
| 個股外資、投信買賣超 | `fund/T86` |
| 融資融券 | `marginTrading/MI_MARGN` |
| 除權息預告 | `exRight/TWT48U` |

## 在自己的電腦上執行

需要 Python 3.9 以上。

```
python update.py
python -m http.server 8000 --directory site
```

然後用瀏覽器開啟 `http://localhost:8000`。直接點兩下 `index.html` 會讀不到資料。

## 常見問題

- **執行失敗**：到 Actions 點開那次執行看紀錄。抓取失敗的項目，下次執行會自動補。
- **每次都連線失敗**：證交所可能擋住了 GitHub 的主機。改在自己的電腦上執行 `update.py`，再把 `site/data` 上傳。
- **想補更多歷史**：執行 `python update.py --days 60`。請保留程式裡的請求間隔，太快會被證交所暫時封鎖。
- **改更新時間**：修改 `update.yml` 的 `cron`，用的是 UTC，等於台北時間減 8 小時。

資料僅供參考，不構成投資建議。公開或商業使用前，請確認證交所的資料使用規定。
