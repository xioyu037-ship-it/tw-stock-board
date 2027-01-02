#!/usr/bin/env python3
"""抓取證交所、櫃買中心與期交所的每日收盤資料，存成 site/data/*.json 給網頁讀取。

只用 Python 內建套件，需要 Python 3.9 以上。
  python update.py             補齊最近 20 個交易日缺少的資料
  python update.py --days 60   補齊最近 60 個交易日
"""
import argparse
import csv
import functools
import gzip
import html
import http.cookiejar
import http.client
import io
import json
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

BASE = "https://www.twse.com.tw/rwd/zh/"          # 證交所
TAIFEX = "https://openapi.taifex.com.tw/v1/"     # 期交所開放資料，只提供最新交易日
FINMIND = "https://api.finmindtrade.com/api/v4/data"  # 期貨與選擇權的每日資料，免費方案限非商業用途並須標示來源
TPEX = "https://www.tpex.org.tw/openapi/v1/"      # 櫃買中心開放資料
TDCC = "https://openapi.tdcc.com.tw/v1/opendata/1-5"            # 集保戶股權分散表，只提供最新一週
TDCC_CSV = "https://opendata.tdcc.com.tw/getOD.ashx?id=1-5"     # 同一份資料的 CSV，備用
DATA = Path(__file__).resolve().parent / "site" / "data"
DAYS = DATA / "days"
HOLDERS = DATA / "holders"   # 每週一個檔案
THEMES = Path(__file__).resolve().parent / "themes.txt"   # 題材名單，可以自己修改
OTC_SEED = THEMES.parent / "otc-seed.json.gz"   # 上櫃個股較早的資料，只用來補歷史
MARGIN_LIST = Path(__file__).resolve().parent / "margin.txt"   # 固定顯示累積趨勢的 ETF 名單，可以自己修改
TPE = timezone(timedelta(hours=8))
PAUSE = 4            # 每次請求間隔秒數，太快會被暫時封鎖
KEEP_DAYS = 250      # 保留幾個交易日的完整檔案
HISTORY_DAYS = 60    # 個股走勢圖用幾個交易日
CHART_MONTHS = 6     # 大盤走勢圖回補幾個月
INTRADAY_DAYS = 20   # 回補幾天的分時走勢與分 K
KLINE_MONTHS = 24    # 日 K 回補幾個月
FUTURES_DAYS = 400   # 期貨與選擇權的每日紀錄保留幾天（日曆天），約 13 個月份合約
FUTURES_VERSION = 3  # futures.json 的格式版本，改格式時加 1 就會重新整理
STRADDLE_DAYS = 45   # 價平和歷史補幾個交易日
VIX_DAYS = 80        # 波動率指數補幾個交易日：圖表 60 天，加上算 20 日平均要多的 20 天
KEEP_WEEKS = 104     # 大戶持股保留幾週
SERIES_WEEKS = 53    # 網頁能往前看幾週的大戶持股
ETF_DAYS = 61        # ETF 累積趨勢用幾個交易日（圖最多 60 天，第一天的增減要多一天）
ETF_TOP = 5          # 列出市值前幾大的主動式 ETF
ACTIVE_DAYS = 20     # 主動式 ETF 的每日買賣保留幾個交易日
ACTIVE_BACK = 6      # 第一次補前幾個交易日的持股，相減後少一天
SECTOR_DAYS = 80     # 類股成交比重用幾個交易日（圖最多 60 天，加上 20 日平均）
KLINE_MINUTE_DAYS = 60  # 分 K 保留幾個交易日

INDICES = [("臺灣50指數", "臺灣50"), ("臺灣中型100指數", "中型100"), ("半導體類指數", "半導體"),
           ("電子工業類指數", "電子工業"), ("金融保險類指數", "金融保險"),
           ("未含電子指數", "未含電子"), ("臺灣高股息指數", "高股息")]
SECTORS = ("水泥 食品 塑膠 紡織纖維 電機機械 電器電纜 化學 生技醫療 玻璃陶瓷 造紙 鋼鐵 橡膠 汽車 半導體 "
           "電腦及週邊設備 光電 通信網路 電子零組件 電子通路 資訊服務 其他電子 建材營造 航運 觀光餐旅 "
           "金融保險 貿易百貨 油電燃氣 綠能環保 數位雲端 運動休閒 居家生活 其他").split()

# 證交所憑證缺少 Python 3.13 新增的嚴格檢查所要求的欄位。
# 這裡只關掉那一項格式檢查，憑證鏈與網域名稱仍然會驗證。
SSL_CTX = ssl.create_default_context()
SSL_CTX.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)

_last = 0.0
_refused = False   # 期交所這次執行有沒有拒絕連線。被拒絕就不再繼續要求


NIGHT, DAY = 840, 300   # 台指期夜盤 15:00-05:00、日盤 08:45-13:45 各有幾分鐘


class NoData(Exception):
    """證交所沒有這一天的資料（假日，或尚未公布）。"""


def log(*a):
    print(*a, flush=True)


def request(url, parse=json.loads, body=None, opener=None):
    """讀取一個網址（預設是 JSON），連線失敗時重試；被明確拒絕（4xx）就不重試。"""
    global _last, _refused
    if _refused and url.startswith(TAIFEX):
        raise NoData("期交所這次拒絕連線，略過")
    error = None
    for attempt in range(4):
        wait = PAUSE - (time.monotonic() - _last)
        if wait > 0:
            time.sleep(wait)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (tw-stock-board)",
                                                       "Accept": "application/json" if parse is json.loads else "*/*",
                                                       # 失敗過一次就改要求壓縮，傳輸量小比較不會中途斷線
                                                       "Accept-Encoding": "gzip" if attempt else "identity"})
            if body is not None:
                req.data = json.dumps(body).encode()
                req.add_header("Content-Type", "application/json")
            with opener.open(req, timeout=60) if opener else urllib.request.urlopen(req, timeout=120, context=SSL_CTX) as r:
                body = r.read()
                if body[:2] == b"\x1f\x8b":
                    body = gzip.decompress(body)
                return parse(body.decode("utf-8-sig"))
        except urllib.error.HTTPError as e:
            error = e
            if 400 <= e.code < 500 and e.code != 429:
                _refused = _refused or (e.code == 403 and url.startswith(TAIFEX))
                break
            log(f"  第 {attempt + 1} 次失敗：{e}")
        except (OSError, EOFError, ValueError, http.client.HTTPException) as e:  # HTTPException 包含下載到一半斷線
            error = e
            log(f"  第 {attempt + 1} 次失敗：{e}")
        finally:
            _last = time.monotonic()
        if attempt < 3:
            time.sleep(15 * (attempt + 1))
    raise RuntimeError(f"無法取得 {re.sub(r'token=[^&]*', 'token=…', url)}：{error}")


def get(path, **params):
    """證交所 JSON"""
    body = request(BASE + path + "?" + urllib.parse.urlencode({"response": "json", **params}))
    if body.get("stat", "OK") != "OK":
        raise NoData(body["stat"])
    return body


def text(v):
    return re.sub(r"<[^>]+>", "", str(v)).replace("\u3000", " ").strip()


def num(v):
    """'1,234.50' -> 1234.5；'--'、空白、文字 -> None"""
    s = text(v).replace(",", "").replace("+", "")
    try:
        x = float(s)
    except ValueError:
        return None
    return int(x) if x.is_integer() else x


def signed(sign, value):
    """漲跌符號與數值分在兩欄。X 代表不比價（例如除權息當天）。"""
    s, x = text(sign), num(value)
    if x is None or "X" in s.upper():
        return None
    return -abs(x) if s == "-" else abs(x)


def roc(s):
    """115/12/24 或 115年12月24日 -> 2026-12-24"""
    y, m, d = map(int, re.findall(r"\d+", s)[:3])
    return date(y + 1911, m, d).isoformat()


def ymd(d):
    return d.replace("-", "")


def as_dicts(table):
    return [dict(zip(table["fields"], row)) for row in table["data"]]


def month_market(first_day):
    """一整個月的加權指數：[日期, 收盤, 漲跌, 成交金額]"""
    body = get("afterTrading/FMTQIK", date=ymd(first_day))
    return [[roc(r["日期"]), num(r["發行量加權股價指數"]), num(r["漲跌點數"]), num(r["成交金額"])]
            for r in as_dicts(body)]


def fetch_quotes(d):
    """大盤、類股、漲跌家數與全部上市股票（不含權證）的收盤行情。"""
    body = get("afterTrading/MI_INDEX", date=ymd(d), type="ALLBUT0999")
    tables = [t for t in body.get("tables", []) if t.get("fields") and t.get("data")]

    def find(field):
        return next((t for t in tables if field in t["fields"]), None)

    quotes = find("證券代號")
    if not quotes:
        raise NoData("沒有個股行情")
    if roc(quotes["title"]) != d:
        raise RuntimeError(f"要 {d}，證交所回傳 {quotes['title']}")

    index = {}
    for t in tables:
        if t["fields"][0] == "指數":
            for r in as_dicts(t):
                chg = signed(r["漲跌(+/-)"], r["漲跌點數"])
                index[text(r["指數"])] = (num(r["收盤指數"]), chg, num(r["漲跌百分比(%)"]) or 0)

    stats = {text(r["成交統計"]): r for r in as_dicts(find("成交統計"))}
    total = next(r for k, r in stats.items() if k.startswith("總計"))
    counts = {}
    for r in as_dicts(find("類型")):
        counts[text(r["類型"])[:2]] = [num(x) for x in re.findall(r"[\d,]+", text(r["股票"]))]

    stocks = []
    for r in as_dicts(quotes):
        chg = signed(r["漲跌(+/-)"], r["漲跌價差"])
        stocks.append([text(r["證券代號"]), text(r["證券名稱"]), num(r["成交股數"]), num(r["成交金額"]),
                       num(r["開盤價"]), num(r["最高價"]), num(r["最低價"]), num(r["收盤價"]),
                       chg, num(r["本益比"]) or None])
    if len(stocks) < 800:
        raise RuntimeError(f"{d} 只有 {len(stocks)} 檔股票，資料不完整")

    close, chg, _ = index["發行量加權股價指數"]
    return {
        "date": d,
        "taiex": {"close": close, "chg": chg, "value": num(total["成交金額(元)"]),
                  "volume": num(total["成交股數(股)"]), "trades": num(total["成交筆數"])},
        "breadth": {"up": counts["上漲"][0], "upLimit": counts["上漲"][1],
                    "down": counts["下跌"][0], "downLimit": counts["下跌"][1], "flat": counts["持平"][0]},
        "indices": [[short, *index[full]] for full, short in INDICES if full in index],
        "sectors": [[s, index[s + "類指數"][2]] for s in SECTORS if s + "類指數" in index],
        "stocks": stocks,
    }


def check_date(body, d):
    if body.get("date") != ymd(d) or not (body.get("data") or body.get("tables")):
        raise NoData("尚未公布")


def fetch_inst(d):
    """三大法人買賣金額（元）"""
    body = get("fund/BFI82U", dayDate=ymd(d), type="day")
    check_date(body, d)
    r = {text(x["單位名稱"]): num(x["買賣差額"]) for x in as_dicts(body)}

    def pick(prefix):
        return next(v for k, v in r.items() if k.startswith(prefix))

    out = {"foreign": pick("外資及陸資"), "trust": pick("投信"), "dealerSelf": pick("自營商(自行買賣)"),
           "dealerHedge": pick("自營商(避險)"), "total": pick("合計")}
    if sum(v for k, v in out.items() if k != "total") != out["total"]:
        raise RuntimeError(f"{d} 三大法人加總不符")
    return out


def fetch_flow(d):
    """每檔股票的買賣超（股）：{代號: [外資, 投信, 自營商自行買賣, 自營商避險]}"""
    body = get("fund/T86", date=ymd(d), selectType="ALLBUT0999")
    check_date(body, d)
    return {text(r["證券代號"]): [num(r["外陸資買賣超股數(不含外資自營商)"]), num(r["投信買賣超股數"]),
                                   num(r["自營商買賣超股數(自行買賣)"]), num(r["自營商買賣超股數(避險)"])]
            for r in as_dicts(body)}


def fetch_margin(d):
    """融資融券餘額（張、張、仟元），exEtf 是扣除 ETF 等受益憑證後的張數。

    stats 是信用交易統計：融資（張）、融券（張）、融資金額（仟元）各 [買進, 賣出, 償還, 前日餘額, 今日餘額]。
    stocks 是每檔的 [融資今日, 融資前日, 融券今日, 融券前日]。
    """
    body = get("marginTrading/MI_MARGN", date=ymd(d), selectType="ALL")
    check_date(body, d)
    tables = [t for t in body["tables"] if t.get("data") and t.get("fields")]
    total = next((t for t in tables if "項目" in t["fields"]), None)
    detail = next((t for t in tables if t["fields"].count("今日餘額") == 2), None)
    if not total or not detail:
        raise NoData("尚未公布")
    r = {text(x["項目"])[:4]: (num(x["今日餘額"]), num(x["前日餘額"])) for x in as_dicts(total)}
    fin, short, amt = r["融資(交"], r["融券(交"], r["融資金額"]
    full = {text(x["項目"])[:4]: [num(x[k]) for k in ("買進", "賣出", "現金(券)償還", "前日餘額", "今日餘額")]
            for x in as_dicts(total)}
    if not fin[0]:
        raise NoData("尚未公布")
    # 明細表的融資、融券欄名相同，前一組是融資、後一組是融券
    names = detail["fields"]
    today = [i for i, n in enumerate(names) if n == "今日餘額"]
    prev = [i for i, n in enumerate(names) if n == "前日餘額"]
    stocks = [x for x in detail["data"] if re.match(r"[1-9]", text(x[0]))]

    def add(i):
        return sum(num(x[i]) or 0 for x in stocks)

    return {"finLots": fin[0], "finLotsPrev": fin[1], "shortLots": short[0], "shortLotsPrev": short[1],
            "finAmt": amt[0], "finAmtPrev": amt[1],
            "stats": [full["融資(交"], full["融券(交"], full["融資金額"]],
            "stocks": {text(x[0]): [num(x[i]) for i in (today[0], prev[0], today[1], prev[1])] for x in detail["data"]},
            "exEtf": {"finLots": add(today[0]), "finLotsPrev": add(prev[0]),
                      "shortLots": add(today[1]), "shortLotsPrev": add(prev[1])}}


def fetch_intraday(d):
    """加權指數每分鐘走勢，以及每分鐘成交金額（百萬元）。09:00 到 13:30 共 271 點。"""
    marks = [f"{m // 60:02d}:{m % 60:02d}:00" for m in range(540, 811)]

    def sample(rows, col):
        out, i, last = [], 0, None
        for m in marks:
            while i < len(rows) and text(rows[i][0]) <= m:
                last = num(rows[i][col]) if num(rows[i][col]) is not None else last
                i += 1
            out.append(last)
        return out

    body = get("TAIEX/MI_5MINS_INDEX", date=ymd(d))
    check_date(body, d)
    rows, col = body["data"], body["fields"].index("發行量加權股價指數")
    index = sample(rows, col)
    body = get("afterTrading/MI_5MINS", date=ymd(d))
    check_date(body, d)
    total = sample(body["data"], body["fields"].index("累積成交金額"))
    if None in index or None in total:
        raise RuntimeError(f"{d} 分時資料不完整")
    # 5 分 K：[開, 高, 低, 收, 成交金額百萬元]，共 54 根。09:00:00 那筆是昨日收盤，不算進去
    ticks = [(text(r[0]), num(r[col])) for r in rows if num(r[col]) is not None]
    bars = []
    for i in range(54):
        lo, hi = marks[i * 5], marks[i * 5 + 5]
        v = [p for t, p in ticks if lo < t <= hi]
        if not v:
            raise RuntimeError(f"{d} 分 K 資料不完整")
        bars.append([v[0], max(v), min(v), v[-1], total[i * 5 + 5] - total[i * 5]])
    return {"index": index, "value": [total[0]] + [b - a for a, b in zip(total, total[1:])], "k5": bars}


WHO = {"外資": "foreign", "投信": "trust", "自營": "dealer"}
REPORT = "MarketDataOfMajorInstitutionalTradersDetailsOf"


def iso(s):
    """20261224 或民國 1151224 -> 2026-12-24"""
    n = re.sub(r"\D", "", str(s))
    return f"{int(n[:-4]) + (1911 if len(n) == 7 else 0)}-{n[-4:-2]}-{n[-2:]}"


def taifex(name):
    rows = request(TAIFEX + name)
    if not rows:
        raise NoData("期交所沒有資料")
    return [{k: text(v) for k, v in r.items()} for r in rows]


def fetch_tx():
    """台指期各月份：{日期: [[月份, 收盤, 漲跌, 成交量, 結算價, 未平倉], ...]}，只取日盤、不含價差單"""
    out = {}
    for r in taifex("DailyMarketReportFut"):
        month = r["ContractMonth(Week)"]
        if (r["Contract"] == "TX" and r["TradingSession"] == "一般" and re.fullmatch(r"\d{6}", month)
                and num(r["OpenInterest"]) is not None):
            out.setdefault(iso(r["Date"]), []).append(
                [month, num(r["Last"]), num(r["Change"]), num(r["Volume"]),
                 num(r["SettlementPrice"]), num(r["OpenInterest"])])
    return out


def fetch_fut_inst():
    """三大法人台指期淨未平倉口數"""
    out = {}
    for r in taifex(REPORT + "FuturesContractsBytheDate"):
        if r["ContractCode"] in ("臺股期貨", "TXF", "TX"):
            out.setdefault(iso(r["Date"]), {})[WHO[r["Item"][:2]]] = num(r["OpenInterest(Net)"])
    return out


def fetch_opt_inst():
    """三大法人臺指選擇權未平倉：{日期: {法人: {call: [買方口數, 賣方口數, 買方金額, 賣方金額], put: [...]}}}，金額是千元"""
    out = {}
    for r in taifex(REPORT + "CallsAndPutsBytheDate"):
        if r["ContractCode"] in ("臺指選擇權", "TXO"):
            side = "call" if r["CallPut"].upper() in ("買權", "CALL") else "put"
            out.setdefault(iso(r["Date"]), {}).setdefault(WHO[r["Item"][:2]], {})[side] = [
                num(r["OpenInterest(Long)"]), num(r["OpenInterest(Short)"]),
                num(r["ContractValueofOpenInterest(Long)(Thousands)"]),
                num(r["ContractValueofOpenInterest(Short)(Thousands)"])]
    return out


def fetch_large():
    """大額交易人臺指選擇權未沖銷部位。
    {日期: {week|month|all: {all|inst: {call|put: [前五大買, 前五大賣, 前十大買, 前十大賣, 全市場]}}, code: 月選代碼}}"""
    raw = {}
    for r in taifex("OpenInterestOfLargeTradersOptions"):
        if r["Contract"] == "TXO":
            who_ = "inst" if r["TypeOfTraders"] == "1" or "特定" in r["TypeOfTraders"] else "all"
            side = "call" if r["CallPut"].upper() in ("買權", "CALL", "C") else "put"
            raw.setdefault(iso(r["Date"]), {}).setdefault(r["SettlementMonth"], {}).setdefault(who_, {})[side] = [
                num(r[k]) for k in ("Top5Buy", "Top5Sell", "Top10Buy", "Top10Sell", "OIOfMarket")]
    out = {}
    for d, months in raw.items():
        # 666666 是所有週選合計，9999 開頭是全部月份合計，其餘是各月份；月選取最近月
        near = min((m for m in months if re.fullmatch(r"20\d{4}", m)), default=None)
        picked = {"week": months.get("666666"), "month": months.get(near), "all": next((v for m, v in months.items() if m.startswith("9999")), None)}
        out[d] = {**{k: v for k, v in picked.items() if v}, "code": near, "codes": sorted(months)}
    return out


def stream_objects(url):
    """邊下載邊拆出 JSON 陣列裡的每個物件（bytes），不把整個檔案放進記憶體。"""
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (tw-stock-board)"})
    with urllib.request.urlopen(req, timeout=120, context=SSL_CTX) as resp:
        rest, size, got = b"", int(resp.headers.get("Content-Length") or 0), 0
        while chunk := resp.read(1 << 20):
            got += len(chunk)
            *parts, rest = (rest + chunk).split(b"}")
            for p in parts:
                yield p[p.find(b"{"):] + b"}"
        if got < size:
            raise OSError(f"下載到一半斷線（{got} / {size}）")


def tick_slot(hhmmss):
    """成交時間換成全日盤的第幾分鐘：夜盤 0-839，日盤 840-1139。收盤那一刻算進最後一分鐘。"""
    t = re.sub(r"\D", "", hhmmss)[:6].zfill(6)
    m = int(t[:2]) * 60 + int(t[2:4])
    if m >= 900 or m <= 300:
        return min((m - 900) % 1440, NIGHT - 1)
    if 525 <= m <= 825:
        return NIGHT + min(m - 525, DAY - 1)
    return None


def openapi_ticks():
    """最新交易日的台指期逐筆成交。來源是期交所開放資料「每日期貨每筆成交資料」，約 227 MB。"""
    product = re.compile(rb'"ProductCode"\s*:\s*"TX\s*"')
    for raw in stream_objects(TAIFEX + "TimeAndSalesData"):
        if product.search(raw):
            x = json.loads(raw)
            yield x["Date"], x["ContractMonth(Week)"], x["TimeOfTrades"], x["TradePrice"], x["Volume(Buy+Sell)"]


def zip_ticks(path):
    """自己從期交所網站下載的每筆成交 CSV 壓縮檔（Daily_2026_12_24.zip）"""
    with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
        rows = csv.reader(io.TextIOWrapper(f, encoding="cp950", errors="replace"))
        head = [h.strip() for h in next(rows)]
        if "成交價格" not in head:
            raise RuntimeError(f"{path.name} 不是 CSV 格式，請下載 CSV 那一欄的檔案")
        c = [head.index(k) for k in ("成交日期", "商品代號", "到期月份(週別)", "成交時間", "成交價格", "成交數量(B+S)")]
        for r in rows:
            if len(r) > max(c) and r[c[1]].strip() == "TX":
                yield r[c[0]], r[c[2]], r[c[3]], r[c[4]], r[c[5]]


def zip_head(path):
    """壓縮檔裡 CSV 的欄位名稱，用來分辨是期貨還是選擇權"""
    with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
        return [h.strip() for h in next(csv.reader(io.TextIOWrapper(f, encoding="cp950", errors="replace")))]


def zip_option_ticks(path):
    """自己從期交所網站下載的選擇權每筆成交 CSV 壓縮檔"""
    head = zip_head(path)
    find = lambda name: next(i for i, h in enumerate(head) if h.replace(" ", "").startswith(name))
    c = [find(k) for k in ("成交日期", "商品代號", "到期月份", "履約價格", "買賣權別", "成交時間", "成交價格", "成交數量")]
    with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
        rows = csv.reader(io.TextIOWrapper(f, encoding="cp950", errors="replace"))
        next(rows)
        for r in rows:
            if len(r) > max(c) and r[c[1]].strip() == "TXO":
                yield tuple(r[i] for i in (c[0], *c[2:]))


def build_ticks(rows):
    """逐筆成交整理成全日盤（夜盤＋日盤）的每分鐘走勢與 5 分 K。成交量單位是口。"""
    months, trading_day = {}, ""
    for day, month, when, price, volume in rows:
        month, slot, price = text(month), tick_slot(text(when)), num(price)
        if not re.fullmatch(r"\d{6}", month) or slot is None or price is None:
            continue
        if slot >= NIGHT:
            trading_day = max(trading_day, iso(day))  # 夜盤的日期是前一天，所以用日盤的日期
        volume = (num(volume) or 0) / 2               # 原始數字買賣兩邊都算
        bar = months.setdefault(month, {}).get(slot)
        if bar:
            bar[1], bar[2], bar[3], bar[4] = max(bar[1], price), min(bar[2], price), price, bar[4] + volume
        else:
            months[month][slot] = [price, price, price, price, volume]
    if not trading_day:
        raise NoData("日盤還沒有公布")
    out = {}
    for month, minutes in months.items():
        line, vol, k5, last = [], [], [], None
        for i in range(NIGHT + DAY):
            bar = minutes.get(i)
            last = bar[3] if bar else last
            line.append(last)
            vol.append(round(bar[4]) if bar else 0)
        last = None
        for i in range(0, NIGHT + DAY, 5):
            v = [minutes[j] for j in range(i, i + 5) if j in minutes]
            if v:
                last = v[-1][3]
                k5.append([v[0][0], max(b[1] for b in v), min(b[2] for b in v), last, round(sum(b[4] for b in v))])
            else:
                k5.append([last] * 4 + [0] if last is not None else None)
        out[month] = {"month": month, "line": line, "vol": vol, "k5": k5}
    return trading_day, out


def save_ticks(found):
    """把整理好的走勢存進那一天的檔案"""
    d, months = found
    path = DAYS / f"{d}.json"
    day = load(path, None)
    if day is None or day.get("txk"):
        log(f"  {d} " + ("沒有收錄，略過" if day is None else "已經有了"))
        return
    rows = (day.get("fut") or {}).get("tx") or []
    known = next((r["tx"][0] for r in load(DATA / "futures.json", {}).get("rows", []) if r["date"] == d), None)
    main = max(rows, key=lambda r: r[5] or 0)[0] if rows else known  # 未平倉最多的月份，跟其他地方一致
    if main not in months:
        main = max(months, key=lambda m: sum(months[m]["vol"]))
    day["txk"] = months[main]
    save(path, day)
    log(f"  已更新 {d}，{main} 共 {sum(months[main]['vol'])} 口")


def update_ticks(latest):
    # 手動下載的檔案：放在 repository 最上層或 import 資料夾，檔名是 Daily_2026_12_24.zip
    root = Path(__file__).resolve().parent
    for z in sorted([*root.glob("*Daily_*.zip"), *root.glob("import/*Daily_*.zip")]):
        d = "-".join(re.findall(r"\d+", z.stem)[:3])
        if any(h.startswith("履約價格") for h in attempt(f"讀取 {z.name}", zip_head, z) or []):
            save_option_ticks(DAYS / f"{d}.json", lambda p=z: zip_option_ticks(p), f"匯入 {z.name}")
            continue
        if not load(DAYS / f"{d}.json", {}).get("txk"):
            found = attempt(f"匯入 {z.name}", lambda p: build_ticks(zip_ticks(p)), z)
            if found:
                save_ticks(found)
    # 期交所目前那一天還沒有走勢時才下載，因為檔案很大
    day = load(DAYS / f"{latest}.json", {}) if latest else {}
    if day and not day.get("txk"):
        found = attempt("台指期全日盤", lambda: build_ticks(openapi_ticks()))
        if found:
            save_ticks(found)


def fetch_tx_daily(start, end):
    """台指期全日盤日 K（夜盤＋日盤，主力月份）：[日期, 開, 高, 低, 收, 成交量]"""
    days = {}
    for r in finmind("TaiwanFuturesDaily", "TX", start, end):
        if re.fullmatch(r"\d{6}", str(r["contract_date"])) and r["close"]:
            days.setdefault(r["date"], {}).setdefault(str(r["contract_date"]), {})[r["trading_session"]] = r
    out = {}
    for d, months in days.items():
        ready = {m: v for m, v in months.items() if "position" in v}
        if not ready:
            continue
        v = max(ready.values(), key=lambda x: x["position"]["open_interest"])
        parts = [v[k] for k in ("after_market", "position") if k in v]
        out[d] = [d, parts[0]["open"], max(p["max"] for p in parts), min(p["min"] for p in parts),
                  parts[-1]["close"], sum(p["volume"] for p in parts)]
    return out


def update_tx_kline(files, today):
    old = load(DATA / "kline-tx.json", {})
    daily = {r[0]: r for r in old.get("day", [])}
    start = date.fromisoformat(max(daily)) - timedelta(days=10) if old.get("complete") else today - timedelta(days=730)
    ok = True
    while start <= today:
        end = min(start + timedelta(days=364), today)
        found = attempt(f"台指期日 K {start}", fetch_tx_daily, start.isoformat(), end.isoformat())
        ok = ok and found is not None
        daily.update(found or {})
        start = end + timedelta(days=1)
    minute = {}
    for f in files[-KLINE_MINUTE_DAYS:]:
        x = load(f, {})
        if x.get("txk"):
            minute[x["date"]] = x["txk"]["k5"]
            bars = [b for b in x["txk"]["k5"] if b]
            if x["date"] not in daily:  # 日資料還沒公布時，先用分 K 合成
                daily[x["date"]] = [x["date"], bars[0][0], max(b[1] for b in bars), min(b[2] for b in bars),
                                    bars[-1][3], sum(b[4] for b in bars)]
    save(DATA / "kline-tx.json", {"complete": bool(old.get("complete") or (ok and daily)),
                                  "day": [daily[d] for d in sorted(daily)], "m5": minute})


def fetch_pc():
    """期交所公布的臺指選擇權 P/C 比，約有最近 20 個交易日"""
    return {iso(r["Date"]): {"vol": num(r["PutCallVolumeRatio%"]), "oi": num(r["PutCallOIRatio%"]),
                             "putOI": num(r["PutOI"]), "callOI": num(r["CallOI"])} for r in taifex("PutCallRatio")}


@functools.lru_cache(maxsize=1)
def option_report():
    """選擇權每日行情，未平倉和報價共用，只下載一次"""
    return taifex("DailyMarketReportOpt")


def is_call(v):
    return v.strip().upper() in ("買權", "CALL", "C")


def fetch_chain():
    """臺指選擇權各履約價未平倉：{日期: {到期月份: {履約價: [買權, 賣權]}}}"""
    out = {}
    for r in option_report():
        month, oi = r["ContractMonth(Week)"], num(r["OpenInterest"])
        if (r["Contract"] == "TXO" and r["TradingSession"] == "一般" and oi is not None
                and re.fullmatch(r"\d{6}([WF]\d)?", month)):
            side = 0 if is_call(r["CallPut"]) else 1
            out.setdefault(iso(r["Date"]), {}).setdefault(month, {}).setdefault(num(r["StrikePrice"]), [0, 0])[side] = oi
    return out


def expiry(month):
    """由契約代碼推算到期日：202612=第三個週三，202612W1=第一個週三，202612F1=第一個週五"""
    y, m, kind, n = int(month[:4]), int(month[4:6]), month[6:7], month[7:8]
    weekday, nth = (4 if kind == "F" else 2), int(n or 3)
    first = date(y, m, 1)
    return (first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (nth - 1))).isoformat()


def chain_rows(chain, previous):
    """整理成 {到期月份: [[履約價, 買權, 賣權, 買權增減, 賣權增減], ...]}，依到期日排序"""
    out = {}
    for month in sorted(chain, key=expiry):
        old = {r[0]: r for r in (previous or {}).get(month, [])}
        rows = []
        for strike, (call, put) in sorted(chain[month].items()):
            was = old.get(strike, [strike, 0, 0])
            if call or put or was[1] or was[2]:
                rows.append([strike, call, put] + ([call - was[1], put - was[2]] if previous else [None, None]))
        if rows:
            out[month] = rows
    return out


@functools.lru_cache(maxsize=3)
def old_option_report(d):
    """某一天的選擇權行情。期交所只給最新一天，所以用 FinMind 補前一天。"""
    return finmind("TaiwanOptionDaily", "TXO", d, d)


def fetch_finmind_quotes(d):
    """某一天的臺指選擇權：(格式同 fetch_option_quotes 一天的報價, [買權, 賣權] 全日成交量)。還沒公布完就丟出 NoData。"""
    quotes, volume, sessions = {}, [0, 0], set()
    for r in old_option_report(d):
        month, side = text(r["contract_date"]), 0 if is_call(r["call_put"]) else 1
        if r["date"] != d or not re.fullmatch(r"\d{6}([WF]\d)?", month):
            continue
        sessions.add(r["trading_session"])
        volume[side] += num(r["volume"]) or 0
        if r["trading_session"] == "position":   # 一般交易時段。沒有成交的欄位是 0
            quotes.setdefault(month, {}).setdefault(strike_key(r["strike_price"]), [None, None])[side] = [
                num(r[x]) or None for x in ("open", "max", "min", "close", "settlement_price")] + [num(r["volume"]), num(r["open_interest"])]
    sides = [[q[i] for k in quotes.values() for q in k.values() if q[i]] for i in (0, 1)]
    if len(sessions) < 2 or not all(any(x[4] for x in side) and any(x[6] for x in side) for side in sides):
        raise NoData(f"FinMind 還沒有 {d} 完整的選擇權行情")
    return quotes, volume


def update_from_finmind(trading):
    """P/C 比和價平和：用 FinMind 的每日行情計算，當天傍晚就有。只存算好的數字，不存原始資料。

    未平倉比不含當天到期的合約，和期交所的算法相同。成交量比先用日盤加夜盤計算，期交所公布後換成公布的數字。
    """
    for d in trading[-3:]:
        path = DAYS / f"{d}.json"
        day = load(path, None)
        if day is None or ((day.get("fut") or {}).get("pc") and (day.get("atm") or day.get("straddle"))):
            continue
        got = attempt(f"{d} FinMind 選擇權", fetch_finmind_quotes, d)
        if not got:
            continue
        quotes, volume = got
        oi = [sum(q[i][6] or 0 for m, k in quotes.items() if last_day(m, trading) > d for q in k.values() if q[i]) for i in (0, 1)]
        if all(oi) and all(volume):
            day["fut"] = {**(day.get("fut") or {}), "pc": {
                "vol": round(volume[1] / volume[0] * 100, 2), "oi": round(oi[1] / oi[0] * 100, 2),
                "putOI": oi[1], "callOI": oi[0], "src": "FinMind", "volSrc": "FinMind"}}
        before = max((x for x in trading if x < d), default=None)
        old = load(DATA / "settle.json", {}).get(before) or (attempt(f"{before} 選擇權結算價", fetch_old_settle, before) if before else None) or {}
        add = lambda a: round(sum(a), 2) if all(x is not None for x in a) else None
        sums = {}
        for month in sorted(quotes, key=expiry):
            s = atm_strike(quotes[month], day["taiex"]["close"], last_day(month, trading) == d)
            if s:
                q = quotes[month][s]
                sums[month] = [num(s), add([x[3] for x in q]), add([x[4] for x in q]), add(old.get(month, {}).get(s, [None, None]))]
        if sums:
            day["straddle"] = sums   # {到期月份: [履約價, 收盤價平和, 結算價平和, 前一日結算價平和]}
        save(path, day)
        log(f"  已用 FinMind 更新 {d} 的 P/C 比與價平和")


def merge_pc(old, official):
    """期交所公布的 P/C 比。已經用 FinMind 算出未平倉比的日子，只換成交量比。"""
    if (old or {}).get("src") != "FinMind":
        return official
    if official["oi"] is not None and abs(official["oi"] - old["oi"]) > .05:
        log(f"  注意：未平倉比 FinMind 算出 {old['oi']}，期交所公布 {official['oi']}")
    return {k: v for k, v in old.items() if k != "volSrc"} | {"vol": official["vol"]} if official["vol"] is not None else old


def atm_strike(quotes, index, expiring):
    """價平的履約價：最接近加權指數收盤的。當天到期的，看最接近最後結算價的那一檔。沒有報價傳回 None"""
    k = {s: q for s, q in quotes.items() if all(x and (x[3] or x[4]) for x in q)}   # 兩邊都要有收盤價或結算價
    if not k:
        return None
    s = min(k, key=lambda x: (abs(float(x) - index), float(x)))
    return expiring and final_strike({x: [side[3] for side in q] for x, q in k.items() if abs(float(x) / index - 1) < .02}) or s


def fetch_old_settle(d):
    """某一天各履約價的結算價：{到期月份: {履約價: [買權, 賣權]}}"""
    out = {}
    for r in old_option_report(d):
        if r["date"] == d and r["trading_session"] == "position" and num(r["settlement_price"]):
            k = out.setdefault(text(r["contract_date"]), {}).setdefault(strike_key(r["strike_price"]), [None, None])
            k[0 if is_call(r["call_put"]) else 1] = num(r["settlement_price"])
    if not out:
        raise RuntimeError(f"FinMind 沒有 {d} 的選擇權結算價")
    return out


def fetch_old_close(d):
    """某一天各履約價的最後成交價，格式同上"""
    out = {}
    for r in old_option_report(d):
        if r["date"] == d and r["trading_session"] == "position" and num(r["close"]):
            k = out.setdefault(text(r["contract_date"]), {}).setdefault(strike_key(r["strike_price"]), [None, None])
            k[0 if is_call(r["call_put"]) else 1] = num(r["close"])
    return out


def strike_key(v):
    """履約價當成 JSON 的鍵，38050.0 和 38050 要一樣"""
    return str(num(v))


def fetch_option_quotes():
    """臺指選擇權一般時段報價：{日期: {到期月份: {履約價: [買權, 賣權]}}}，每邊是 [開, 高, 低, 收, 結算, 量, 未平倉]"""
    out = {}
    for r in option_report():
        month = r["ContractMonth(Week)"]
        if r["Contract"] != "TXO" or r["TradingSession"] != "一般" or not re.fullmatch(r"\d{6}([WF]\d)?", month):
            continue
        k = out.setdefault(iso(r["Date"]), {}).setdefault(month, {}).setdefault(strike_key(r["StrikePrice"]), [None, None])
        k[0 if is_call(r["CallPut"]) else 1] = [num(r[x]) for x in ("Open", "High", "Low", "Close", "SettlementPrice", "Volume", "OpenInterest")]
    return out


def update_atm(trading):
    """價平選擇權報價：每個到期月份只留最接近加權指數收盤的履約價。漲跌是收盤價減前一日結算價。"""
    store = load(DATA / "settle.json", {})   # 各履約價的結算價，只保留最近幾天，用來算隔天的漲跌
    for d, months in sorted((attempt("期交所 選擇權報價", fetch_option_quotes) or {}).items()):
        path = DAYS / f"{d}.json"
        day = load(path, None)
        if day is None:
            continue
        index, old, atm = day["taiex"]["close"], day.get("atm") or {}, {}
        store[d] = {m: {s: [x and x[4] for x in q] for s, q in k.items() if abs(float(s) / index - 1) < .15}
                    for m, k in months.items()}
        before = max((x for x in trading if x < d), default=None)
        if before and before not in store:
            got = attempt(f"{before} 選擇權結算價", fetch_old_settle, before)
            if got:
                store[before] = got
        for month in sorted(months, key=expiry):
            s = atm_strike(months[month], index, last_day(month, trading) == d)
            if not s:
                continue
            was = store.get(before, {}).get(month, {}).get(s, [None, None])
            atm[month] = {"k": num(s), "q": [q + [round(q[3] - w, 2) if q[3] is not None and w is not None else None]
                                             for q, w in zip(months[month][s], was)]}
            for was in (old.get(month, {}), (day.get("week") or {}).get(month, {})):   # 已經有的每分鐘走勢留著
                if was.get("k") == num(s) and "t" in was:
                    atm[month].setdefault("t", was["t"])
        if atm and atm != old:
            day["atm"] = atm
            save(path, day)
            log(f"  已更新 {d} 價平選擇權報價")
    # FinMind 補來的前一天只用一次，不存進網站
    save(DATA / "settle.json", {d: v for d, v in store.items() if d in sorted(store)[-3:] and (DAYS / f"{d}.json").exists()
                                and "atm" in load(DAYS / f"{d}.json", {})})


def last_day(month, trading):
    """實際的最後交易日：到期日遇到休市，順延到下一個交易日。還不知道下一個交易日時，先傳回原本的到期日。"""
    e = expiry(month)
    return next((x for x in trading if x >= e), e)


def final_strike(quotes):
    """到期當天時間價值歸零，買權加賣權最小的履約價就是最接近最後結算價的。quotes 是 {履約價: [買權收盤, 賣權收盤]}"""
    k = {s: v for s, v in quotes.items() if v[0] and v[1]}
    return min(k, key=lambda s: (sum(k[s]), float(s))) if k else None


def straddles(d, index, settle, close, trading):
    """某一天的價平和，週三和週五到期的合約分開，每個是 [到期月份, 履約價, 價平和]。

    W、F：最近一個還沒到期的合約，用每日結算價，沒有成交的履約價也有數字。月選在第三個週三到期，算在週三。
    WE、FE：當天到期的合約，用最後成交價，看收斂到多少。沒有到期的日子就沒有這個欄位。
    """
    out = {}
    for kind in "WF":
        months = sorted((m for m in set(settle) | set(close) if ("F" if m[6:7] == "F" else "W") == kind), key=expiry)
        for m in [m for m in months if last_day(m, trading) > d and m in settle][:1]:
            k = {s: v for s, v in settle[m].items() if v[0] and v[1]}
            if k:
                s = min(k, key=lambda x: (abs(float(x) - index), float(x)))
                if abs(float(s) / index - 1) < .02:
                    out[kind] = [m, num(s), round(sum(k[s]), 2)]
        for m in [m for m in months if last_day(m, trading) == d]:
            k = {s: v for s, v in close.get(m, {}).items() if abs(float(s) / index - 1) < .02}
            s = final_strike(k)
            out[kind + "E"] = [m, num(s), round(sum(k[s]), 2)] if s else None
    return out


def ends(d, trading):
    """這一天有沒有週三、週五的合約到期（依日期推算，不需要行情）"""
    y, m = int(d[:4]), int(d[5:7])
    codes = [f"{a}{b:02d}{x}" for a, b in ((y, m), (y - (m == 1), (m - 2) % 12 + 1)) for x in ("", *(f"{k}{n}" for k in "WF" for n in range(1, 6)))
             if x != "W3"]
    return {("F" if c[6:7] == "F" else "W") + "E" for c in codes if expiry(c)[:7] == f"{c[:4]}-{c[4:6]}" and last_day(c, trading) == d}


def update_straddle(market):
    """價平和每日歷史，由 FinMind 的每日行情計算，只存算好的價平和。最新一天 FinMind 沒有時，用期交所的。"""
    path = DATA / "straddle.json"
    old, trading = load(path, {}), sorted(market)
    rows, days = dict(old), trading[-STRADDLE_DAYS:]
    # 已經有的不重抓，但舊版沒有存到期日的收斂值，要補一次
    lack = lambda d: d not in rows or not ends(d, trading) <= set(rows[d])
    for d in reversed(days):
        if not lack(d):
            continue
        newest = d == days[-1]
        if newest and not attempt(f"{d} 價平和", fetch_finmind_quotes, d):   # 可能還沒公布完
            continue
        got = attempt(f"{d} 價平和歷史", fetch_old_settle, d)
        if got:
            rows[d] = {**{k: None for k in ends(d, trading)}, **straddles(d, market[d][1], got, fetch_old_close(d), trading)}
        elif not newest:
            break
    if days and lack(days[-1]) and not _refused:
        for d, months in (attempt("期交所 選擇權報價", fetch_option_quotes) or {}).items():
            if d in market and lack(d):
                pick = lambda *at: {m: {s: [x and next((x[i] for i in at if x[i]), None) for x in q] for s, q in k.items()}
                                    for m, k in months.items()}
                rows[d] = straddles(d, market[d][1], pick(4, 3), pick(3), trading)
    if rows != old:
        save(path, {d: rows[d] for d in sorted(rows)[-KEEP_DAYS:]})
        log(f"  價平和歷史共 {len(rows)} 天")


def variance(quotes, days):
    """一個到期月份的變異數，公式同期交所公開的編製方法（參考 CBOE）。quotes 是 {履約價: [買權, 賣權]}"""
    q = {float(s): v for s, v in quotes.items()}
    both = {k: v for k, v in q.items() if v[0] and v[1]}
    if len(both) < 20:
        raise RuntimeError(f"只有 {len(both)} 個履約價")
    atm = min(both, key=lambda k: (abs(both[k][0] - both[k][1]), k))
    forward = atm + both[atm][0] - both[atm][1]
    center = max(k for k in both if k <= forward)
    # 價平以下用賣權，以上用買權，價平取兩者平均
    use = {k: sum(v) / 2 if k == center else v[0 if k > center else 1] for k, v in q.items() if k != center or k in both}
    use = {k: v for k, v in use.items() if v}
    ks = sorted(use)
    gap = lambda i: (ks[min(i + 1, len(ks) - 1)] - ks[max(i - 1, 0)]) / (2 if 0 < i < len(ks) - 1 else 1)
    t = days / 365
    return 2 / t * sum(gap(i) / k ** 2 * use[k] for i, k in enumerate(ks)) - (forward / center - 1) ** 2 / t


def volatility(d, settle, trading):
    """臺指選擇權波動率指數的估計值：官方用買賣報價的中間價，這裡用每日結算價，換算成未來 30 天、年化的百分比"""
    day = date.fromisoformat(d)

    def left(end):   # 到期前還剩幾個交易日。還沒到的日子只能先算週一到週五
        known = sum(d < x <= end for x in trading)
        x, n = date.fromisoformat(max(d, trading[-1])), 0
        while (x := x + timedelta(days=1)).isoformat() <= end:
            n += x.weekday() < 5
        return known + n

    # 只用月選。近月剩 2 個交易日時換到下一組
    months = [m for m in sorted(settle) if len(m) == 6 and left(last_day(m, trading)) > 2][:2]
    if len(months) < 2:
        raise RuntimeError("缺少近月或次近月的結算價")
    (n1, v1), (n2, v2) = [((date.fromisoformat(last_day(m, trading)) - day).days, m) for m in months]
    if n1 >= 30 or n2 <= 30:   # 兩個月份沒有夾住 30 天，改用最接近 30 天的那個月份
        n, m = (n1, v1) if n1 >= 30 else (n2, v2)
        v = variance(settle[m], n)
    else:
        v = (n1 * variance(settle[v1], n1) * (n2 - 30) + n2 * variance(settle[v2], n2) * (30 - n1)) / (n2 - n1) / 30
    return round(v ** .5 * 100, 2)


def update_vix(market):
    """每日波動率指數（估計值），由 FinMind 的每日行情計算，只存算好的數字。已經有的不重抓。"""
    path, trading = DATA / "vix.json", sorted(market)
    old = load(path, {})
    rows, days, missed = dict(old), trading[-VIX_DAYS:], 0
    for d in reversed(days):
        if d in rows:
            continue
        if d == days[-1] and not attempt(f"{d} 波動率指數", fetch_finmind_quotes, d):   # 可能還沒公布完
            continue
        value = attempt(f"{d} 波動率指數", lambda: volatility(d, fetch_old_settle(d), trading))
        if value:
            rows[d], missed = value, 0
        elif (missed := missed + 1) >= 2:   # 連續失敗就停，下次再補
            break
    if rows != old:
        save(path, {d: rows[d] for d in sorted(rows)[-KEEP_DAYS:]})
        log(f"  波動率指數共 {len(rows)} 天")


def build_option_ticks(rows, targets):
    """逐筆成交整理成每分鐘最後成交價，只留 targets 裡的 (到期月份, 履約價)。

    傳回 (交易日, {到期月份: [買權, 賣權]})，每邊是 [[全日盤第幾分鐘, 價格, 口數], ...]，沒有成交的分鐘不列。
    來源把每筆成交的買方和賣方各列一次，所以口數要除以 2。
    """
    found, trading_day = {}, ""
    for day, month, strike, side, when, price, volume in rows:
        month, slot = text(month), tick_slot(text(when))
        if slot is None:
            continue
        if slot >= NIGHT:
            trading_day = max(trading_day, iso(text(day)))
        price = num(price)
        if targets.get(month) == num(strike) and price is not None:
            bar = found.setdefault(month, [{}, {}])[0 if is_call(text(side)) else 1].setdefault(slot, [price, 0])
            bar[0], bar[1] = price, bar[1] + (num(volume) or 0)
    if not trading_day:
        raise NoData("日盤還沒有公布")
    return trading_day, {m: [[[s, p, round(v / 2)] for s, (p, v) in sorted(side.items())] for side in found.get(m, [{}, {}])]
                         for m in targets}


def openapi_option_ticks():
    """最新交易日的臺指選擇權逐筆成交。來源是期交所開放資料「每日選擇權每筆成交資料」。"""
    product = re.compile(rb'"ProductCode"\s*:\s*"TXO\s*"')
    for raw in stream_objects(TAIFEX + "OptionsTimeAndSalesData"):
        if product.search(raw):
            x = json.loads(raw)
            yield (x["Date"], x["ContractMonth(Week)"], x["StrikePrice"], x["CallPut"], x["TimeOfTrades"],
                   x["TradePrice"], x["Volume(BorS)"])


def save_option_ticks(path, source, label):
    """補上某一天價平選擇權的當日走勢。檔案很大，已經有了就不讀取。"""
    day = load(path, {})
    # 沒有期交所報價的日子，用價平和裡的合約與履約價
    key = "atm" if day.get("atm") else "week"
    if day and key == "week":
        for m, k, _ in filter(None, load(DATA / "straddle.json", {}).get(path.stem, {}).values()):
            day.setdefault("week", {}).setdefault(m, {"k": k})
        for m, v in (day.get("straddle") or {}).items():
            day.setdefault("week", {}).setdefault(m, {"k": v[0]})
    targets = {m: a["k"] for m, a in (day.get(key) or {}).items()}
    if not targets or all("t" in a for a in day[key].values()):
        return
    found = attempt(label, lambda: build_option_ticks(source(), targets))
    if not found:
        return
    if found[0] != path.stem:
        log(f"  {label}：檔案是 {found[0]}，與 {path.stem} 不同，略過")
        return
    for m, t in found[1].items():
        day[key][m]["t"] = t
    save(path, day)
    log(f"  已更新 {found[0]} 價平選擇權走勢")


def update_option_ticks(latest):
    if latest:
        save_option_ticks(DAYS / f"{latest}.json", openapi_option_ticks, "價平選擇權走勢")


def fetch_old_chain(d):
    """某一天的各履約價未平倉，格式同 fetch_chain 的一天"""
    out = {}
    for r in old_option_report(d):
        month, oi = text(r["contract_date"]), num(r["open_interest"])
        if r["date"] == d and r["trading_session"] == "position" and oi is not None and re.fullmatch(r"\d{6}([WF]\d)?", month):
            out.setdefault(month, {}).setdefault(num(r["strike_price"]), [0, 0])[0 if r["call_put"] == "call" else 1] = oi
    if not any(any(v) for k in out.values() for v in k.values()):
        raise RuntimeError(f"FinMind 沒有 {d} 的選擇權未平倉")
    return out


def fill_chain_changes(trading):
    """最近幾天的選擇權如果還沒有與前一天的增減，就補算。只存增減，不存 FinMind 的原始資料。"""
    for before, d in list(zip(trading, trading[1:]))[-5:]:
        path = DAYS / f"{d}.json"
        day = load(path, {})
        chain = day.get("chain")
        if not chain or any(r[3] is not None for rows in chain.values() for r in rows):
            continue
        previous = load(DAYS / f"{before}.json", {}).get("chain")
        if not previous:
            old = attempt(f"{before} 選擇權未平倉", fetch_old_chain, before)
            previous = old and {m: [[s, *v] for s, v in k.items()] for m, k in old.items()}
        if previous:
            day["chain"] = chain_rows({m: {r[0]: r[1:3] for r in rows} for m, rows in chain.items()}, previous)
            save(path, day)
            log(f"  已補上 {d} 選擇權與 {before} 的增減")


def fetch_otc():
    """櫃買指數日線：[日期, 收盤, 漲跌, 開, 高, 低]"""
    out = []
    for r in request(TPEX + "tpex_index"):
        if num(r["Close"]):
            out.append([iso(r["Date"]), num(r["Close"]), num(r["Change"]),
                        num(r["Open"]), num(r["High"]), num(r["Low"])])
    if not out:
        raise NoData("櫃買指數沒有資料")
    return out


def fetch_otc_value(start, end):
    """櫃買指數日線加上成交金額（元）：[日期, 收盤, 漲跌, 開, 高, 低, 成交金額]，櫃買的開放資料沒有金額歷史"""
    return [[r["date"], r["close"], r["spread"], r["open"], r["max"], r["min"], r["Trading_money"]]
            for r in finmind("TaiwanStockPrice", "TPEx", start, end) if r["close"]]


def update_otc_index(old, today):
    """櫃買指數日線。指數以櫃買中心為準，成交金額用 FinMind，第一次會補齊全部日期。"""
    rows = {r[0]: r for r in old}
    rows.update({r[0]: r + (rows.get(r[0]) or [])[6:] for r in attempt("櫃買指數", fetch_otc) or []})
    done = [d for d in rows if len(rows[d]) > 6]
    # 櫃買中心只給當月，更早的日線由 FinMind 補齊約 4 年，週K、月K 才夠畫
    start = (date.fromisoformat(max(done)) - timedelta(days=10) if done else today - timedelta(days=1500)).isoformat()
    for r in attempt("櫃買成交金額", fetch_otc_value, start, today.isoformat()) or []:
        rows[r[0]] = rows.get(r[0], r)[:6] + r[6:]
    return rows


@functools.lru_cache(maxsize=None)
def otc_rows(name):
    """櫃買中心開放資料的每檔資料，只有最新一天：(日期, [每檔])"""
    rows = [x for x in request(TPEX + name) if re.match(r"\d", text(x["SecuritiesCompanyCode"]))]
    dates = {iso(x["Date"]) for x in rows}
    if not rows:
        raise NoData("尚未公布")
    if len(dates) != 1:
        raise ValueError(f"{name} 混有不同日期：{sorted(dates)}")
    return dates.pop(), rows


def fetch_otc_flow():
    """上櫃每檔的外資買賣超（股），不含外資自營商，跟上市的算法一致。不收權證。"""
    d, rows = otc_rows("tpex_3insti_daily_trading")
    key = next(k for k in rows[0] if re.sub(r"\s", "", k).endswith("(ForeignDealersexcluded)-Difference"))
    return d, {text(x["SecuritiesCompanyCode"]): num(x[key]) for x in rows
               if re.match(r"[1-9]\d{3}$|00", text(x["SecuritiesCompanyCode"]))}


def fetch_otc_trust():
    """上櫃每檔的投信買賣超（股），只存不是 0 的。"""
    d, rows = otc_rows("tpex_3insti_daily_trading")
    key = next(k for k in rows[0] if re.sub(r"\s", "", k) == "SecuritiesInvestmentTrustCompanies-Difference")
    return d, {text(x["SecuritiesCompanyCode"]): num(x[key]) for x in rows
               if re.fullmatch(r"[1-9]\d{3}", text(x["SecuritiesCompanyCode"])) and num(x[key])}


def fetch_otc_quotes():
    """上櫃每檔行情，只收股票：[代號, 名稱, 成交股數, 成交金額, 開, 高, 低, 收, 漲跌]，順序和上市的 stocks 相同"""
    d, rows = otc_rows("tpex_mainboard_quotes")
    return d, [[text(x["SecuritiesCompanyCode"]), text(x["CompanyName"])]
               + [num(x[k]) for k in ("TradingShares", "TransactionAmount", "Open", "High", "Low", "Close", "Change")]
               for x in rows if re.fullmatch(r"[1-9]\d{3}", text(x["SecuritiesCompanyCode"]))]


def seed_otc():
    """補上開始收錄以前的上櫃個股資料。開放資料只有最新一天，較早的整理在 otc-seed.json.gz，已經有的不會覆蓋。"""
    if not OTC_SEED.exists():
        return
    for d, old in json.loads(gzip.decompress(OTC_SEED.read_bytes())).items():
        day = load(DAYS / f"{d}.json", None)
        lack = {k: v for k, v in old.items() if k not in day} if day else None
        if lack:
            save(DAYS / f"{d}.json", {**day, **lack})
            log(f"  已補上 {d}")


def fetch_otc_margin():
    """上櫃融資融券。官方開放資料只有每檔的張數，市場合計由每檔相加，沒有融資金額。"""
    d, rows = otc_rows("tpex_mainboard_margin_balance")
    fin = ("MarginPurchase", "MarginSales", "CashRedemption", "MarginPurchaseBalancePreviousDay", "MarginPurchaseBalance")
    short = ("ShortConvering", "ShortSale", "StockRedemption", "ShortSaleBalancePreviousDay", "ShortSaleBalance")

    def add(k):
        return sum(num(x[k]) or 0 for x in rows)

    return d, {"stats": [[add(k) for k in fin], [add(k) for k in short]],
                         "stocks": {text(x["SecuritiesCompanyCode"]): [num(x[k]) for k in (fin[4], fin[3], short[4], short[3])]
                                    + [text(x["CompanyName"])] for x in rows}}


def update_otc(key, fetch):
    """上櫃資料存進它所屬那一天的檔案。"""
    d, data = fetch()
    path = DAYS / f"{d}.json"
    day = load(path, None)
    if day is None:
        raise NoData(f"沒有收錄 {d}")
    if day.get(key) != data:
        day[key] = data
        save(path, day)
        log(f"  已更新 {d}")


def fetch_holders():
    """最新一週的股權分散表。傳回 (日期, {代號: [400張以上%, 1000張以上%, 10張以下%, 股東人數, 千張大戶人數]})

    持股分級：1-3 是 1 萬股以下，12-15 是超過 40 萬股，15 是超過 100 萬股，17 是合計。
    占比用股數重新計算，因為原始資料的占比只到小數第二位，相加會有誤差。
    """
    try:
        rows = request(TDCC)
    except RuntimeError as e:
        log(f"  改用 CSV：{e}")
        rows = request(TDCC_CSV, lambda s: list(csv.DictReader(io.StringIO(s))))
    day, table = None, {}
    for r in rows:
        r = {k.strip("\ufeff \""): v for k, v in r.items() if k}
        code = text(r["證券代號"])
        if not re.fullmatch(r"[1-9]\d{3}", code):   # 只留普通股
            continue
        day = day or text(r["資料日期"])
        table.setdefault(code, {})[int(r["持股分級"])] = (num(r["人數"]) or 0, num(r["股數"]) or 0)
    if not day or len(table) < 500:
        raise ValueError(f"股權分散表只有 {len(table)} 檔股票")
    out = {}
    for code, t in table.items():
        people, total = t.get(17, (0, 0))
        if not total:
            continue
        pct = lambda levels: round(sum(t.get(i, (0, 0))[1] for i in levels) / total * 100, 2)
        out[code] = [pct(range(12, 16)), pct([15]), pct(range(1, 4)), people, t.get(15, (0, 0))[0]]
    return iso(day), out


def update_holder_series(files):
    """把每週的大戶持股整理成一個小檔，網頁用來算近幾週增減與連續增加：{"dates", "s": {代號: [400張以上%[], 1000張以上%[]]}}"""
    weeks = {f.stem: load(f, {}) for f in sorted(HOLDERS.glob("*.json"))[-SERIES_WEEKS:]}
    codes = sorted({s[0] for s in load(files[-1], {})["stocks"]} & {c for w in weeks.values() for c in w})
    save(DATA / "holders-series.json", {"dates": list(weeks), "s": {
        c: [[w[c][i] if c in w else None for w in weeks.values()] for i in (0, 1)] for c in codes}})


def update_holders(today):
    """每週更新一次。距離上一份資料未滿 7 天就不用抓。"""
    HOLDERS.mkdir(parents=True, exist_ok=True)
    files = sorted(HOLDERS.glob("*.json"))
    if not files or (today - date.fromisoformat(files[-1].stem)).days >= 7:
        got = attempt("大戶持股", fetch_holders)
        if got and not (HOLDERS / f"{got[0]}.json").exists():
            save(HOLDERS / f"{got[0]}.json", got[1])
            log(f"  已儲存 {got[0]} 的大戶持股（{len(got[1])} 檔）")
    files = sorted(HOLDERS.glob("*.json"))
    for f in files[:-KEEP_WEEKS]:
        f.unlink()
    save(DATA / "holders.json", {"dates": [f.stem for f in files[-KEEP_WEEKS:]]})


def load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def update_market(market, today):
    """補齊大盤走勢。本月一定重抓，之前的月份缺了才抓。"""
    have = {d[:7] for d in market}
    first = today.replace(day=1)
    for i in range(CHART_MONTHS):
        # 月初幾天連上個月一起重抓，避免漏掉月底
        if i == 0 or (i == 1 and today.day <= 7) or first.isoformat()[:7] not in have:
            try:
                for row in month_market(first.isoformat()):
                    market[row[0]] = row
            except NoData:
                pass  # 月初第一個交易日之前沒有資料
        first = (first - timedelta(days=1)).replace(day=1)


def fetch_kline_month(first_day, market):
    """一個月的加權指數日 K：[日期, 開, 高, 低, 收, 成交金額]"""
    bars = [[roc(r["日期"]), num(r["開盤指數"]), num(r["最高指數"]), num(r["最低指數"]), num(r["收盤指數"])]
            for r in as_dicts(get("TAIEX/MI_5MINS_HIST", date=ymd(first_day)))]
    value = {d: r[3] for d, r in market.items()}
    if any(b[0] not in value for b in bars):
        value.update({r[0]: r[3] for r in month_market(first_day)})
    return [b + [value.get(b[0])] for b in bars]


def update_kline(market, files, today):
    """整理 K 線資料：日 K 逐月補齊，分 K 由每日檔案的 5 分 K 組成。"""
    old = load(DATA / "kline.json", {})
    daily = {r[0]: r for r in old.get("day", [])}
    have = {d[:7] for d in daily}
    first = today.replace(day=1)
    for i in range(KLINE_MONTHS):
        month = first.isoformat()[:7]
        if i == 0 or (i == 1 and today.day <= 7) or month not in have:
            for row in attempt(f"日 K {month}", fetch_kline_month, first.isoformat(), market) or []:
                daily[row[0]] = row
        first = (first - timedelta(days=1)).replace(day=1)
    minute = {}
    for f in files[-KLINE_MINUTE_DAYS:]:
        x = load(f, {})
        bars = (x.get("intra") or {}).get("k5")
        if bars:
            minute[x["date"]] = bars
            if x["date"] not in daily:  # 官方日 K 還沒公布時，先用分 K 合成
                daily[x["date"]] = [x["date"], bars[0][0], max(b[1] for b in bars), min(b[2] for b in bars),
                                    x["taiex"]["close"], x["taiex"]["value"]]
    save(DATA / "kline.json", {"day": [daily[d] for d in sorted(daily)], "m5": minute})


def attempt(label, fn, *args):
    """一項失敗不影響其他項，但最後要回報。沒有資料回傳 None。"""
    try:
        return fn(*args)
    except NoData as e:
        log(f"  {label} 沒有資料：{e}")
    except Exception as e:
        log(f"  {label} 失敗：{type(e).__name__} {e}")
        failures.append(f"{label}：{type(e).__name__} {str(e)[:200]}")
    return None


def update_day(d, intraday):
    """抓一天。已有的部分不重抓，尚未公布的部分留空，下次再補。"""
    path = DAYS / f"{d}.json"
    day, changed = load(path, None), False
    if day is None:
        day, changed = fetch_quotes(d), True

    def fill(key, fn, *args):
        nonlocal changed
        value = attempt(f"{d} {key}", fn, d, *args)
        if value is not None:
            day[key], changed = value, True

    if not day.get("inst"):
        fill("inst", fetch_inst)
    if len(next(iter((day.get("flow") or {}).values()), [])) < 4:  # 舊檔案沒有自營商，重抓一次
        fill("flow", fetch_flow)
    if "stats" not in (day.get("margin") or {}):  # 舊檔案沒有買進賣出與個股明細，重抓一次
        fill("margin", fetch_margin)
    if intraday and "k5" not in (day.get("intra") or {}):
        fill("intra", fetch_intraday)
    if changed:
        save(path, day)
        log(f"  已儲存 {d}（{len(day['stocks'])} 檔）")
    return day


def update_derivatives(trading):
    """期貨與選擇權。開放資料只有最新交易日，所以從第一次執行那天開始逐日累積。

    傳回 (期交所目前的最新交易日, 是不是新資料)。沒有新資料時，後面的大檔案就不用下載。
    """
    parts = {}
    tx = attempt("期交所 tx", fetch_tx) or {}
    latest = max(tx, default=None)
    day = load(DAYS / f"{latest}.json", {}) if latest else {}
    if day.get("chain") and day.get("atm") and all((day.get("fut") or {}).get(k) for k in ("tx", "inst", "opt", "pc", "large")) \
            and not day["fut"]["pc"].get("volSrc"):
        log(f"  期交所最新還是 {latest}，已經有了")
        return latest, False
    for key, fn in (("tx", lambda: tx), ("inst", fetch_fut_inst), ("opt", fetch_opt_inst), ("pc", fetch_pc),
                    ("large", fetch_large)):
        for d, value in (attempt(f"期交所 {key}", fn) or {}).items():
            parts.setdefault(d, {})[key] = value
    chains = attempt("期交所 chain", fetch_chain) or {}
    for d in sorted(set(parts) | set(chains)):
        path = DAYS / f"{d}.json"
        day = load(path, None)
        if day is None:
            continue
        before = json.dumps([day.get("fut"), day.get("chain")])
        new = parts.get(d, {})
        if new.get("pc"):
            new["pc"] = merge_pc((day.get("fut") or {}).get("pc"), new["pc"])
        day["fut"] = {**(day.get("fut") or {}), **new}
        if any(any(v) for k in chains.get(d, {}).values() for v in k.values()):
            earlier = [x for x in trading if x < d]
            previous = load(DAYS / f"{earlier[-1]}.json", {}).get("chain") if earlier else None
            day["chain"] = chain_rows(chains[d], previous)
        if json.dumps([day["fut"], day.get("chain")]) != before:
            save(path, day)
            log(f"  已更新 {d}")
    fill_chain_changes(trading)
    return latest, True


def finmind(dataset, code, start, end):
    query = urllib.parse.urlencode({"dataset": dataset, "data_id": code, "start_date": start, "end_date": end})
    body = request(FINMIND + "?" + query)
    if body.get("status") != 200:
        raise RuntimeError(f"FinMind：{body.get('msg')}")
    return body["data"]


def net_oi(r):
    return r["long_open_interest_balance_volume"] - r["short_open_interest_balance_volume"]


def who(r):
    return next(WHO[v[:2]] for v in map(str, r.values()) if v[:2] in WHO)


def fetch_futures_history(start, end):
    """只留網頁要畫的數字：主力月份行情、各月份未平倉、三大法人部位"""
    out = {}
    for r in finmind("TaiwanFuturesDaily", "TX", start, end):
        month = str(r["contract_date"])
        if r["trading_session"] == "position" and re.fullmatch(r"\d{6}", month):
            day = out.setdefault(r["date"], {})
            day.setdefault("months", {})[month] = r["open_interest"]
            if r["close"] and (not day.get("tx") or r["open_interest"] > day["tx"][4]):  # 未平倉最多的是主力月
                day["tx"] = [month, r["close"], r["spread"], r["volume"], r["open_interest"]]
    for r in finmind("TaiwanFuturesInstitutionalInvestors", "TX", start, end):
        out.setdefault(r["date"], {}).setdefault("inst", {})[who(r)] = net_oi(r)
    for r in finmind("TaiwanOptionInstitutionalInvestors", "TXO", start, end):
        side = "call" if "買權" in r.values() or "call" in r.values() else "put"
        out.setdefault(r["date"], {}).setdefault("opt", {}).setdefault(who(r), {})[side] = [
            r["long_open_interest_balance_volume"], r["short_open_interest_balance_volume"],
            r["long_open_interest_balance_amount"], r["short_open_interest_balance_amount"]]
    return out


def fetch_small_futures(start, end):
    """三大法人在小台、微台的淨未平倉口數：{日期: {"mtx": {法人: 口數}, "tmf": {法人: 口數}}}"""
    out = {}
    for code in ("MTX", "TMF"):
        for r in finmind("TaiwanFuturesInstitutionalInvestors", code, start, end):
            out.setdefault(r["date"], {}).setdefault(code.lower(), {})[who(r)] = net_oi(r)
    return out


def update_futures_history(files, today):
    """期貨與選擇權的每日紀錄。第一次補齊，之後只補最近幾天；期交所有公布的日子以期交所為準。"""
    old = load(DATA / "futures.json", {})
    if old.get("version") != FUTURES_VERSION:
        old = {}
    rows = {r["date"]: r for r in old.get("rows", [])}
    first = today - timedelta(days=FUTURES_DAYS)
    start = date.fromisoformat(max(rows)) - timedelta(days=10) if old.get("complete") else first
    found = attempt("期貨歷史", fetch_futures_history, start.isoformat(), today.isoformat())
    for d, value in (found or {}).items():
        rows[d] = {**rows.get(d, {}), **value, "date": d}
    # 小台、微台第一次也要補齊全部日期
    small = date.fromisoformat(max(rows)) - timedelta(days=10) if any("tmf" in r for r in rows.values()) else first
    for d, value in (attempt("小台與微台", fetch_small_futures, small.isoformat(), today.isoformat()) or {}).items():
        rows[d] = {**rows.get(d, {}), **value, "date": d}
    for f in files[-FUTURES_DAYS:]:
        x = load(f, {})
        fut = x.get("fut") or {}
        row = {k: fut[k] for k in ("inst", "large") if fut.get(k)}
        if isinstance(((fut.get("opt") or {}).get("foreign") or {}).get("call"), list):
            row["opt"] = fut["opt"]
        if fut.get("tx"):
            m = max(fut["tx"], key=lambda r: r[5] or 0)
            row["tx"] = [m[0], m[1], m[2], m[3], m[5]]
            row["months"] = {r[0]: r[5] for r in fut["tx"]}
        if row:
            rows[x["date"]] = {**rows.get(x["date"], {}), **row, "date": x["date"]}
    keep = sorted(d for d in rows if d >= first.isoformat() and rows[d].get("tx"))
    save(DATA / "futures.json", {"version": FUTURES_VERSION, "complete": bool(old.get("complete") or (found and keep)),
                                 "rows": [rows[d] for d in keep]})


def read_themes(path=THEMES, required=True):
    """讀取名單，每行是「名稱: 代號 代號 …」。"""
    out = []
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.split("#")[0].strip()
        if not line:
            continue
        name, sep, codes = line.replace("：", ":").partition(":")
        codes = list(dict.fromkeys(re.findall(r"[0-9A-Z]{4,6}", codes.upper())))
        if not sep or not name.strip() or not codes:
            raise ValueError(f"看不懂這一行：{line}")
        out.append({"name": name.strip(), "codes": codes})
    if not out and required:
        raise ValueError(f"{path.name} 沒有任何內容")
    return out


def is_active(code):
    return bool(re.fullmatch(r"00\d{3}A", code))


def fetch_etf_top(files):
    """市值前幾大的主動式股票 ETF（代號是 00xxxA）：(日期, [[代號, 名稱, 市值（億元）], ...])。

    市值 = 證交所公布的發行股數 x 收盤價。多列幾檔，名次變動時才不會中斷紀錄，網頁只顯示前 ETF_TOP 檔。
    """
    for f in files[:-4:-1]:          # 發行股數晚一天公布，往前找
        try:
            body = get("fund/MI_QFIIS", date=ymd(f.stem), selectType="0099P")
            check_date(body, f.stem)
        except NoData:
            continue
        close = {s[0]: (s[1], s[7]) for s in load(f, {})["stocks"]}
        rows = [[c, *close[c]] + [num(r["發行股數"])] for r in as_dicts(body)
                if is_active(c := text(r["證券代號"])) and c in close]
        rows = [[c, name, round(px * n / 1e8)] for c, name, px, n in rows if px and n]
        if len(rows) >= ETF_TOP:
            return f.stem, sorted(rows, key=lambda r: -r[2])[:ETF_TOP * 2]
    raise NoData("還沒有公布發行股數")


def fetch_etf_history(code, start, end):
    """一檔 ETF 的歷史：({日期: 外資買賣超（張）}, {日期: 融資餘額（張）})"""
    flow = {}
    for r in finmind("TaiwanStockInstitutionalInvestorsBuySell", code, start, end):
        if r["name"] == "Foreign_Investor":      # 不含外資自營商，跟證交所 T86 的算法一致
            flow[r["date"]] = round((r["buy"] - r["sell"]) / 1000)
    return flow, {r["date"]: r["MarginPurchaseTodayBalance"]
                  for r in finmind("TaiwanStockMarginPurchaseShortSale", code, start, end)}


def update_etf(files, market):
    """ETF 每天的外資買賣超與融資餘額（張）。歷史用 FinMind 補一次，之後用證交所每天的資料。"""
    path, dates = DATA / "etf.json", sorted(market)[-ETF_DAYS:]
    old = load(path, {})
    asof, top = attempt("ETF 市值", fetch_etf_top, files) or (old.get("asof"), [t for t in old.get("top") or [] if is_active(t[0])])
    own = read_themes(MARGIN_LIST, required=False)
    used = {c for g in own for c in g["codes"]}
    items = own + [{"name": name, "codes": [c]} for c, name, _ in top[:ETF_TOP] if c not in used]
    codes = list(dict.fromkeys(c for g in items for c in g["codes"]))
    full, hist = set(old.get("full") or []), {}
    for c in codes:
        was = (old.get("stocks") or {}).get(c)
        hist[c] = tuple(dict(zip(old["dates"], v)) for v in was) if was else ({}, {})
        if c not in full:
            got = attempt(f"ETF {c} 歷史", fetch_etf_history, c, dates[0], dates[-1])
            if got:
                hist[c] = got
                full.add(c)
    for f in files[-ETF_DAYS:]:
        day = load(f, {})
        flow, margin = day.get("flow"), (day.get("margin") or {}).get("stocks")
        listed = {s[0] for s in day.get("stocks", [])}
        for c in codes:
            if flow and c in listed:
                hist[c][0][f.stem] = round((flow.get(c, [0])[0] or 0) / 1000)   # 不在名單上代表當天沒有買賣
            if margin and c in margin:
                hist[c][1][f.stem] = margin[c][0]
    save(path, {"dates": dates, "asof": asof, "top": top, "items": items, "full": sorted(full & set(codes)),
                "stocks": {c: [[h.get(d) for d in dates] for h in hist[c]] for c in codes}})


# ---------- 主動式 ETF 的每日買賣 ----------
# 投信每天公布完整持股（申購買回清單），今天減昨天就是當天的買賣。只在收盤後各查一次，被拒絕就停，不繞過。

def opener():
    """有些投信要先開過網頁才查得到資料，所以要保留 cookie"""
    return urllib.request.build_opener(urllib.request.HTTPSHandler(context=SSL_CTX),
                                       urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def number(v):
    return float(str(v).replace(",", "").rstrip("%"))


def snapshot(d, units, nav, rows):
    """整理一天的持股：{"date", "units" 發行單位, "nav" 淨資產, "hold": {代號: [名稱, 股數, 權重%]}}"""
    hold = {}
    for code, name, shares, weight in rows:
        code = re.sub(r"[<>&\"']", "", text(str(code)))
        if not code or code in hold:
            raise RuntimeError(f"持股代號空白或重複：{code}")
        hold[code] = [text(str(name)), round(number(shares)), number(weight)]
    total = sum(x[2] for x in hold.values())
    if not 40 <= total <= 105 or min(x[1] for x in hold.values()) < 0:
        raise RuntimeError(f"持股資料異常，權重合計 {total:.1f}%")
    return {"date": d, "units": number(units), "nav": number(nav), "hold": hold}


@functools.lru_cache(maxsize=None)
def president_site():
    """統一投信：(保留 cookie 的連線, {ETF 代號: 基金代碼})"""
    web = opener()
    page = request("https://www.ezmoney.com.tw/ETF/Transaction/PCF", str, opener=web)
    found = re.search(r"id=['\"]DataFundList['\"][^>]*data-content=['\"](.*?)['\"]", page, re.S)
    if not found:
        raise RuntimeError("統一投信的網頁格式改變了")
    return web, {text(x["sStockNo"]): x["sFundCode"] for x in json.loads(html.unescape(found[1])) if x.get("sStockNo")}


def fetch_president(code, d, trading):
    web, funds = president_site()
    after = next((x for x in trading if x > d), None)   # 查詢用的是公告日，也就是持股日的下一個交易日
    day = date.fromisoformat(after) if after else datetime.now(TPE).date() + timedelta(days=3)
    body = request("https://www.ezmoney.com.tw/ETF/Transaction/GetPCF", opener=web, body={
        "fundCode": funds[code], "date": f"{day.year - 1911}/{day:%m/%d}", "specificDate": bool(after)})
    info = {x["PCFCode"]: x for x in body.get("pcf") or []}
    rows = next((x["Details"] for x in body.get("asset") or [] if x["AssetCode"] == "ST"), None)
    if not rows or "NAV" not in info or net_date(info["NAV"]["TranDate"]) != d:
        raise NoData("尚未公布")
    return snapshot(d, info["OUT_UNIT"]["Amount"], info["NAV"]["Amount"],
                    [(x["DetailCode"], x["DetailName"], x["Share"], x["NavRate"]) for x in rows])


def net_date(v):
    """2026-08-04T00:00:00 或 /Date(1785772800000)/"""
    ms = re.search(r"Date\((\d+)", str(v))
    return datetime.fromtimestamp(int(ms[1]) / 1000, TPE).date().isoformat() if ms else str(v)[:10]


@functools.lru_cache(maxsize=None)
def ctbc_site():
    """中信投信：(網站發給每個訪客的代碼, {ETF 代號: 基金代碼})"""
    site = "https://www.ctbcinvestments.com.tw/API/"
    token = request(site + "home/AuthToken?token=www.ctbcinvestments.com", twice, body={})["Data"]["token"]
    ask = lambda path, body: request(f"{site}etf/{path}?" + urllib.parse.urlencode({"token": token}), twice, body=body)
    return ask, {x["ETF_ID"]: x["FID"] for x in ask("ETFList", {})["Data"]["Data"] if x.get("ETF_ID")}


def twice(s):
    """中信的回應有時是包在字串裡的 JSON"""
    v = json.loads(s)
    return json.loads(v) if isinstance(v, str) else v


def fetch_ctbc(code, d, trading):
    ask, funds = ctbc_site()
    body = ask("ETFHoldingWeight", {"FID": funds[code], "StartDate": d.replace("-", "/")})
    data = body.get("Data") or {}
    info = (data.get("FundAssets") or [{}])[0]
    rows = next((x["Data"] for x in data.get("FundAssetsDetail") or [] if x["Code"] == "STOCK"), None)
    if body.get("ResultCode") != 0 or not rows or info.get("資料日期", "").replace("/", "-") != d:
        raise NoData("尚未公布")
    return snapshot(d, info["基金在外流通單位數"], info["基金淨資產"],
                    [(x["code_"], x["name_"], x["qty_"], x["weights_"]) for x in rows])


@functools.lru_cache(maxsize=None)
def fuhhwa_funds():
    return {text(x["etf002"]): x["fundID"] for x in request("https://www.fhtrust.com.tw/api/fundList?ec001=3")["result"] if x.get("etf002")}


def fetch_fuhhwa(code, d, trading):
    body = request("https://www.fhtrust.com.tw/api/assets?" + urllib.parse.urlencode({"fundID": fuhhwa_funds()[code], "qDate": d.replace("-", "/")}))
    info = (body.get("result") or [{}])[0]
    rows = [x for x in info.get("detail") or [] if x["ftype"] == "股票" and x.get("stockid")]
    if not rows or (info.get("dDate") or "").replace("/", "-") != d:
        raise NoData("尚未公布")
    return snapshot(d, info["pcf_FundQissue"], info["pcf_FundNav"],
                    [(x["stockid"], x["stockname"], x["qshare"], x["prate_addaccint"]) for x in rows])


@functools.lru_cache(maxsize=None)
def capital_latest(code):
    site = "https://www.capitalfund.com.tw/CFWeb/api/etf/"
    funds = capital_funds(site)
    return request(site + "buyback", body={"fundId": funds[code]}).get("data") or {}


@functools.lru_cache(maxsize=None)
def capital_funds(site):
    return {text(x["stockNo"]): x["fundNo"] for x in request(site + "items", body={})["data"] if x.get("stockNo")}


def fetch_capital(code, d, trading):
    """群益投信只提供最新一天，不能補之前的"""
    data = capital_latest(code)
    info, rows = data.get("pcf") or {}, data.get("stocks")
    if not rows or info.get("date2") != d:
        raise NoData("尚未公布，或已經不提供")
    return snapshot(d, info["totUnit"], info["nav"], [(x["stocNo"], x["stocName"], x["share"], x["weight"]) for x in rows])


ISSUERS = {"統一": fetch_president, "中信": fetch_ctbc, "復華": fetch_fuhhwa, "群益": fetch_capital}


def compare(was, now, day):
    """兩天的持股相減：[[代號, 名稱, 增減股數, 目前股數, 目前權重%, 估計金額（元）], ...]，金額大的在前面。

    金額 = 增減股數 x 收盤價。證交所沒有收盤價的（上櫃、海外）用權重回推價格，是估計值。
    """
    close = {s[0]: (s[1], s[7]) for s in day.get("stocks", [])}
    rows = []
    for code in {**was["hold"], **now["hold"]}:
        a, b = was["hold"].get(code, [None, 0, 0]), now["hold"].get(code, [None, 0, 0])
        if a[1] == b[1]:
            continue
        price = close.get(code, (None, None))[1]
        if not price:
            ref, snap = (b, now) if b[1] else (a, was)
            price = snap["nav"] * ref[2] / 100 / ref[1] if ref[1] else 0
        rows.append([code, close.get(code, (None,))[0] or b[0] or a[0], b[1] - a[1], b[1], b[2], round((b[1] - a[1]) * price)])
    return {"date": now["date"], "from": was["date"], "units": now["units"], "unitsWas": was["units"], "n": len(now["hold"]),
            "rows": sorted(rows, key=lambda r: -abs(r[5]))}


def update_active(files, market):
    """前幾大主動式 ETF 每天買賣的股票。第一次補前幾天，之後每天一次。"""
    path, trading = DATA / "active.json", sorted(market)
    top, old = load(DATA / "etf.json", {}).get("top") or [], load(path, {}).get("etfs") or {}
    stems, out = {f.stem: f for f in files}, {}
    for rank, (code, name, _) in enumerate(top):
        # 掉出前幾名的繼續記錄，名次回來時才不會中斷。群益不能補之前的，所以接近的也先記錄
        if rank >= ETF_TOP and code not in old and not name.startswith("主動群益"):
            continue
        e = {"days": [], **(old.get(code) or {}), "name": name}
        fetch = next((fn for key, fn in ISSUERS.items() if name.startswith("主動" + key)), None)
        e["issuer"] = next((key for key in ISSUERS if name.startswith("主動" + key)), None)
        last = e.get("last")
        for d in [x for x in trading[-ACTIVE_BACK:] if fetch and (not last or x > last["date"])]:
            bad = len(failures)
            now = attempt(f"{name} {d} 持股", fetch, code, d, trading)
            if len(failures) > bad:
                break
            if now:
                if last:
                    e["days"] = [*e["days"], compare(last, now, load(stems[d], {}) if d in stems else {})][-ACTIVE_DAYS:]
                last = now
        out[code] = {**e, "last": last}
    save(path, {"show": [t[0] for t in top[:ETF_TOP]], "etfs": out})


def fetch_sector_values(d):
    """各類股的成交金額（元）：[電子, 金融, 航運, 其餘類股]"""
    body = get("afterTrading/BFIAMU", date=ymd(d))
    check_date(body, d)
    v = {text(r["分類指數名稱"]).removesuffix("類指數"): num(r["成交金額"]) or 0 for r in as_dicts(body)}
    # 電子底下的 8 個子類股、化學生技醫療（化學加生技醫療）都是重複計算，不能再加一次
    parts = {"半導體", "電腦及週邊設備", "光電", "通信網路", "電子零組件", "電子通路", "資訊服務", "其他電子"}
    main = {"電子", "金融保險", "航運業"}
    if missing := (parts | main) - set(v):
        raise RuntimeError(f"{d} 缺少類股：{'、'.join(sorted(missing))}")
    if abs(sum(v[k] for k in parts) - v["電子"]) > v["電子"] * .001:
        raise RuntimeError(f"{d} 電子類股加總不符")
    return [v["電子"], v["金融保險"], v["航運業"], sum(x for k, x in v.items() if k not in parts | main | {"化學生技醫療"})]


def update_sectors(files, market):
    """類股成交金額（百萬元）：[日期, 大盤, 電子, 金融, 航運, 其餘類股（含重電）, 重電]。

    重電不是官方分類，用 themes.txt 裡「重電」那一行的股票加總，網頁再從其餘類股扣掉，剩下的是傳產。
    """
    path, dates = DATA / "sectors.json", sorted(market)[-SECTOR_DAYS:]
    old = load(path, {})
    rows = {r[0]: r for r in old.get("rows", []) if r[0] >= dates[0]}
    for d in [d for d in reversed(dates) if d not in rows]:
        try:
            rows[d] = [d, round(market[d][3] / 1e6), *(round(x / 1e6) for x in fetch_sector_values(d)), None]
        except NoData:
            continue
        except Exception as e:              # 連線有問題就先停，下次再補
            failures.append(f"類股成交比重 {d}：{type(e).__name__} {str(e)[:150]}")
            break
    heavy = next((t["codes"] for t in read_themes() if t["name"] == "重電"), [])
    if heavy != old.get("heavy"):
        for r in rows.values():
            r[6] = None
    for f in files:
        if f.stem in rows and rows[f.stem][6] is None and heavy:
            rows[f.stem][6] = round(sum(s[3] or 0 for s in load(f, {})["stocks"] if s[0] in heavy) / 1e6)
    lack = sorted(d for d in rows if rows[d][6] is None)
    if lack and heavy:
        total = {}
        for c in heavy:
            got = attempt(f"重電 {c} 歷史", finmind, "TaiwanStockPrice", c, lack[0], lack[-1])
            if got is None:                 # 少一檔，加總就不對，下次再補
                total = {}
                break
            for r in got:
                total[r["date"]] = total.get(r["date"], 0) + r["Trading_money"]
        for d in lack:
            if d in total:
                rows[d][6] = round(total[d] / 1e6)
    save(path, {"heavy": heavy, "rows": [rows[d] for d in sorted(rows)]})


def build_themes(recent):
    """題材股每天的金額（萬元）：[外資, 投信, 成交金額, 自營商自行買賣, 自營商避險]。

    買賣超金額以股數乘收盤價估算。
    """
    themes = read_themes()
    codes = {c for t in themes for c in t["codes"]}
    rows = {c: [[None] * len(recent) for _ in range(5)] for c in codes}
    for i, day in enumerate(recent):
        flow = day.get("flow")
        for s in day["stocks"]:
            if s[0] not in codes:
                continue
            close, r = s[7], rows[s[0]]
            r[2][i] = round((s[3] or 0) / 1e4)
            if flow:
                width = len(next(iter(flow.values())))
                for j, n in zip((0, 1, 3, 4), flow.get(s[0], [0] * width)):  # 不在名單上代表當天沒有買賣
                    r[j][i] = round((n or 0) * (close or 0) / 1e4)
    missing = sorted(c for c in codes if all(v is None for v in rows[c][2]))
    if missing:
        log("題材名單裡查不到行情的代號：" + "、".join(missing))
    save(DATA / "themes.json", {"dates": [x["date"] for x in recent],
                                "market": [round(x["taiex"]["value"] / 1e4) for x in recent],
                                "themes": themes, "missing": missing,
                                "stocks": {c: rows[c] for c in sorted(codes) if c not in missing}})


def summarize(files, trading):
    """由每日檔案整理出 10 日累計買賣超、個股收盤走勢與各項趨勢。"""
    days = [load(f, {}) for f in files]
    for i, day in enumerate(days):
        window = days[max(0, i - 9):i + 1]
        if day.get("flow10") or len(window) < 10 or not all(x.get("flow") for x in window):
            continue
        if [x["date"] for x in window] != [d for d in trading if d <= day["date"]][-10:]:
            continue  # 中間缺了某一天，累計會不正確
        total = {}
        for x in window:
            for code, (foreign, trust, *_) in x["flow"].items():
                t = total.setdefault(code, [0, 0])
                t[0] += foreign or 0
                t[1] += trust or 0
        day["flow10"] = {code: total.get(code, [0, 0]) for code in day["flow"]}
        save(files[i], day)

    recent, closes, volumes = days[-HISTORY_DAYS:], {}, {}
    for i, day in enumerate(recent):
        for s in day["stocks"] + (day.get("otc") or []):   # 上市加上櫃
            closes.setdefault(s[0], [None] * len(recent))[i] = s[7]
            if re.fullmatch(r"[1-9]\d{3}", s[0]):   # 只算股票，不含 ETF
                volumes.setdefault(s[0], [None] * len(recent))[i] = round(s[2] / 1000)
    save(DATA / "history.json", {"dates": [x["date"] for x in recent], "close": closes})
    save(DATA / "volume.json", {"dates": [x["date"] for x in recent], "s": volumes})   # 每天成交幾張，用來找成交量突然增加的股票
    attempt("題材資金流向", build_themes, recent)

    trend = []
    for x in recent:
        fut = x.get("fut") or {}
        margin = {k: v for k, v in (x.get("margin") or {}).items() if k not in ("stats", "stocks")} or None
        trend.append({"date": x["date"], "inst": x.get("inst"), "margin": margin,
                      "pc": fut.get("pc")})
    return trend


failures = []


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days", type=int, default=20, help="補齊最近幾個交易日（預設 20）")
    args = ap.parse_args()
    now = datetime.now(TPE)
    today = now.date()

    old = load(DATA / "index.json", {})
    market = {r[0]: r for r in old.get("market", [])}
    log("大盤走勢")
    update_market(market, today)

    wanted = sorted(market)[-args.days:]
    # 收盤後大盤月報可能還沒列出今天，直接試抓今天
    if today.isoformat() not in market and today.weekday() < 5 and now.hour >= 14:
        wanted.append(today.isoformat())
    for i, d in enumerate(wanted):
        log(d)
        left = len(wanted) - i
        day = attempt(d, update_day, d, left <= INTRADAY_DAYS)
        if day:
            t = day["taiex"]
            market.setdefault(d, [d, t["close"], t["chg"], t["value"]])
    log("P/C 比與價平和")
    update_from_finmind(sorted(market))
    log("期貨與選擇權")
    latest, fresh = update_derivatives(sorted(market))
    if fresh:
        update_atm(sorted(market))
    log("價平和歷史")
    update_straddle(market)
    log("波動率指數")
    update_vix(market)

    log("櫃買指數")
    otc = update_otc_index(old.get("otc", []), today)

    log("上櫃融資融券與外資買賣超")
    attempt("上櫃融資融券", update_otc, "marginOtc", fetch_otc_margin)
    attempt("上櫃外資買賣超", update_otc, "flowOtc", fetch_otc_flow)
    attempt("上櫃投信買賣超", update_otc, "trustOtc", fetch_otc_trust)
    attempt("上櫃個股行情", update_otc, "otc", fetch_otc_quotes)
    attempt("上櫃個股歷史", seed_otc)

    files = sorted(DAYS.glob("*.json"))
    for f in files[:-KEEP_DAYS]:
        f.unlink()
    files = files[-KEEP_DAYS:]
    if not files:
        sys.exit("沒有抓到任何交易日的資料")
    trend = summarize(files, sorted(market))
    log("ETF 累積趨勢")
    attempt("ETF 累積趨勢", update_etf, files, market)
    log("主動式 ETF 每日買賣")
    attempt("主動式 ETF 每日買賣", update_active, files, market)
    log("類股成交比重")
    attempt("類股成交比重", update_sectors, files, market)
    log("大戶持股")
    update_holders(today)
    attempt("大戶持股走勢", update_holder_series, files)
    log("台指期全日盤")
    update_ticks(latest)
    update_option_ticks(latest)
    update_tx_kline(files, today)
    log("期貨歷史")
    update_futures_history(files, today)
    log("K 線")
    update_kline(market, files, today)
    save(DATA / "index.json", {"updated": now.strftime("%Y/%m/%d %H:%M"), "days": [f.stem for f in reversed(files)],
                               "market": [market[d] for d in sorted(market)][-KEEP_DAYS:],
                               "otc": [otc[d] for d in sorted(otc)][-1000:], "trend": trend})
    save(DATA / "status.json", {"updated": now.strftime("%Y/%m/%d %H:%M"), "failures": failures})
    log(f"完成，最新交易日 {files[-1].stem}")
    if failures:
        sys.exit("以下項目失敗，下次執行會再補：\n" + "\n".join(failures))


if __name__ == "__main__":
    main()
