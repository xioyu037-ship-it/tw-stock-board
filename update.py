#!/usr/bin/env python3
"""抓取臺灣證券交易所每日收盤資料，存成 site/data/*.json 給網頁讀取。

只用 Python 內建套件，需要 Python 3.9 以上。
  python update.py             補齊最近 20 個交易日缺少的資料
  python update.py --days 60   補齊最近 60 個交易日
"""
import argparse
import json
import re
import ssl
import sys
import time
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

BASE = "https://www.twse.com.tw/rwd/zh/"
DATA = Path(__file__).resolve().parent / "site" / "data"
DAYS = DATA / "days"
TPE = timezone(timedelta(hours=8))
PAUSE = 4            # 每次請求間隔秒數，太快會被證交所暫時封鎖
KEEP_DAYS = 250      # 保留幾個交易日的完整檔案
HISTORY_DAYS = 60    # 個股走勢圖用幾個交易日
CHART_MONTHS = 6     # 大盤走勢圖回補幾個月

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


class NoData(Exception):
    """證交所沒有這一天的資料（假日，或尚未公布）。"""


def log(*a):
    print(*a, flush=True)


def get(path, **params):
    """抓一個 API，失敗時重試。"""
    global _last
    url = BASE + path + "?" + urllib.parse.urlencode({"response": "json", **params})
    error = None
    for attempt in range(4):
        wait = PAUSE - (time.monotonic() - _last)
        if wait > 0:
            time.sleep(wait)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (tw-stock-board)"})
            with urllib.request.urlopen(req, timeout=60, context=SSL_CTX) as r:
                body = json.loads(r.read().decode("utf-8"))
            _last = time.monotonic()
            if body.get("stat", "OK") != "OK":
                raise NoData(body["stat"])
            return body
        except (OSError, ValueError) as e:
            _last = time.monotonic()
            error = e
            log(f"  第 {attempt + 1} 次失敗：{e}")
            if attempt < 3:
                time.sleep(15 * (attempt + 1))
    raise RuntimeError(f"無法取得 {url}：{error}")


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
    """每檔股票的外資、投信買賣超（股）：{代號: [外資, 投信]}"""
    body = get("fund/T86", date=ymd(d), selectType="ALLBUT0999")
    check_date(body, d)
    return {text(r["證券代號"]): [num(r["外陸資買賣超股數(不含外資自營商)"]), num(r["投信買賣超股數"])]
            for r in as_dicts(body)}


def fetch_margin(d):
    """融資融券餘額（張、張、仟元）"""
    body = get("marginTrading/MI_MARGN", date=ymd(d), selectType="MS")
    check_date(body, d)
    table = next((t for t in body["tables"] if t.get("data") and "今日餘額" in t.get("fields", [])), None)
    if not table:
        raise NoData("尚未公布")
    r = {text(x["項目"])[:4]: (num(x["今日餘額"]), num(x["前日餘額"])) for x in as_dicts(table)}
    fin, short, amt = r["融資(交"], r["融券(交"], r["融資金額"]
    if not fin[0]:
        raise NoData("尚未公布")
    return {"finLots": fin[0], "finLotsPrev": fin[1], "shortLots": short[0], "shortLotsPrev": short[1],
            "finAmt": amt[0], "finAmtPrev": amt[1]}


def fetch_exdiv():
    """除權息預告：[日期, 代號, 名稱, 息/權, 現金股利]"""
    body = get("exRight/TWT48U")
    out = [[roc(r[0]), text(r[1]), text(r[2]), text(r[3]), num(r[7])] for r in body["data"]]
    return sorted(out)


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
        if i == 0 or first.isoformat()[:7] not in have:
            try:
                for row in month_market(first.isoformat()):
                    market[row[0]] = row
            except NoData:
                pass  # 月初第一個交易日之前沒有資料
        first = (first - timedelta(days=1)).replace(day=1)


def update_day(d):
    """抓一天。已有的部分不重抓，尚未公布的部分留 None，下次再補。"""
    path = DAYS / f"{d}.json"
    day, changed = load(path, None), False
    if day is None:
        day = {**fetch_quotes(d), "inst": None, "flow": None, "margin": None}
        changed = True
    for key, fn in (("inst", fetch_inst), ("flow", fetch_flow), ("margin", fetch_margin)):
        if day[key] is None:
            try:
                day[key] = fn(d)
                changed = True
            except NoData:
                log(f"  {d} {key} 尚未公布")
            except Exception as e:  # 一項失敗不影響其他項，但最後要回報
                log(f"  {d} {key} 失敗：{e}")
                failures.append(f"{d} {key}")
    if changed:
        save(path, day)
        log(f"  已儲存 {d}（{len(day['stocks'])} 檔）")
    return day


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
    for d in reversed(wanted):
        log(d)
        try:
            t = update_day(d)["taiex"]
            market.setdefault(d, [d, t["close"], t["chg"], t["value"]])
        except NoData as e:
            log(f"  {d} 沒有資料：{e}")
        except Exception as e:
            log(f"  {d} 失敗：{type(e).__name__} {e}")
            failures.append(d)

    exdiv = old.get("exdiv", [])
    log("除權息預告")
    try:
        exdiv = fetch_exdiv()
    except Exception as e:
        log(f"  失敗：{e}")
        failures.append("除權息")

    files = sorted(DAYS.glob("*.json"))
    for f in files[:-KEEP_DAYS]:
        f.unlink()
    files = files[-KEEP_DAYS:]
    if not files:
        sys.exit("沒有抓到任何交易日的資料")

    dates, closes = [f.stem for f in files[-HISTORY_DAYS:]], {}
    for i, d in enumerate(dates):
        for s in load(DAYS / f"{d}.json", {})["stocks"]:
            closes.setdefault(s[0], [None] * len(dates))[i] = s[7]
    save(DATA / "history.json", {"dates": dates, "close": closes})
    save(DATA / "index.json", {"updated": now.strftime("%Y/%m/%d %H:%M"), "days": [f.stem for f in reversed(files)],
                               "market": [market[d] for d in sorted(market)][-KEEP_DAYS:], "exdiv": exdiv})
    log(f"完成，最新交易日 {files[-1].stem}")
    if failures:
        sys.exit("以下項目失敗，下次執行會再補：" + "、".join(failures))


if __name__ == "__main__":
    main()
