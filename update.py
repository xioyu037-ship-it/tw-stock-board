#!/usr/bin/env python3
"""抓取證交所、櫃買中心與期交所的每日收盤資料，存成 site/data/*.json 給網頁讀取。

只用 Python 內建套件，需要 Python 3.9 以上。
  python update.py             補齊最近 20 個交易日缺少的資料
  python update.py --days 60   補齊最近 60 個交易日
"""
import argparse
import csv
import io
import json
import re
import ssl
import sys
import time
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

BASE = "https://www.twse.com.tw/rwd/zh/"          # 證交所
TAIFEX = "https://www.taifex.com.tw/cht/3/"       # 期交所
TPEX = "https://www.tpex.org.tw/openapi/v1/"      # 櫃買中心開放資料
DATA = Path(__file__).resolve().parent / "site" / "data"
DAYS = DATA / "days"
TPE = timezone(timedelta(hours=8))
PAUSE = 4            # 每次請求間隔秒數，太快會被暫時封鎖
KEEP_DAYS = 250      # 保留幾個交易日的完整檔案
HISTORY_DAYS = 60    # 個股走勢圖用幾個交易日
CHART_MONTHS = 6     # 大盤走勢圖回補幾個月
INTRADAY_DAYS = 5    # 回補幾天的分時走勢
OPTION_DAYS = 6      # 回補幾天的選擇權未平倉分布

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


def request(url, form=None, timeout=60):
    """送出一次請求並回傳原始內容，失敗時重試。有 form 就用 POST。"""
    global _last
    data = urllib.parse.urlencode(form).encode() if form else None
    error = None
    for attempt in range(4):
        wait = PAUSE - (time.monotonic() - _last)
        if wait > 0:
            time.sleep(wait)
        try:
            req = urllib.request.Request(url, data=data, headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"})
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as r:
                body = r.read()
            if not form:
                body = json.loads(body.decode("utf-8-sig"))
            return body
        except (OSError, ValueError) as e:
            error = e
            log(f"  第 {attempt + 1} 次失敗：{e}")
        finally:
            _last = time.monotonic()
        if attempt < 3:
            time.sleep(15 * (attempt + 1))
    raise RuntimeError(f"無法取得 {url}：{error}")


def get(path, **params):
    """證交所 JSON"""
    body = request(BASE + path + "?" + urllib.parse.urlencode({"response": "json", **params}))
    if body.get("stat", "OK") != "OK":
        raise NoData(body["stat"])
    return body


def taifex(page, start, end, **form):
    """期交所下載頁的 CSV，回傳 list[dict]。沒有資料時期交所會回 HTML 網頁。"""
    raw = request(TAIFEX + page, {"queryStartDate": start.replace("-", "/"),
                                  "queryEndDate": end.replace("-", "/"), **form}, timeout=120)
    content = raw.decode("cp950", errors="replace").strip()
    if content.startswith("<") or "DateTime error" in content:
        raise NoData("期交所沒有資料")
    rows = [r for r in csv.reader(io.StringIO(content)) if r and r[0].strip()]
    head = [h.strip() for h in rows[0]]
    if len(rows) < 2:
        raise NoData("期交所沒有資料")
    return [{k: v.strip() for k, v in zip(head, r)} for r in rows[1:]]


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
    """融資融券餘額（張、張、仟元），exEtf 是扣除 ETF 等受益憑證後的張數"""
    body = get("marginTrading/MI_MARGN", date=ymd(d), selectType="ALL")
    check_date(body, d)
    tables = [t for t in body["tables"] if t.get("data") and t.get("fields")]
    total = next((t for t in tables if "項目" in t["fields"]), None)
    detail = next((t for t in tables if t["fields"].count("今日餘額") == 2), None)
    if not total or not detail:
        raise NoData("尚未公布")
    r = {text(x["項目"])[:4]: (num(x["今日餘額"]), num(x["前日餘額"])) for x in as_dicts(total)}
    fin, short, amt = r["融資(交"], r["融券(交"], r["融資金額"]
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
    index = sample(body["data"], body["fields"].index("發行量加權股價指數"))
    body = get("afterTrading/MI_5MINS", date=ymd(d))
    check_date(body, d)
    total = sample(body["data"], body["fields"].index("累積成交金額"))
    if None in index or None in total:
        raise RuntimeError(f"{d} 分時資料不完整")
    return {"index": index, "value": [total[0]] + [b - a for a, b in zip(total, total[1:])]}


WHO = {"外資": "foreign", "投信": "trust", "自營": "dealer"}


def fetch_futures(start, end):
    """一段日期的台指期行情、三大法人留倉與 P/C 比：{日期: {...}}"""
    out = {}

    def day(r, key="日期"):
        return out.setdefault(datetime.strptime(r[key], "%Y/%m/%d").date().isoformat(), {})

    # 台指期各月份：[月份, 收盤, 漲跌, 成交量, 結算價, 未平倉]，只取日盤、不含價差單
    for r in taifex("futDataDown", start, end, down_type="1", commodity_id="TX", commodity_id2=""):
        month = r["到期月份(週別)"]
        if r["交易時段"] == "一般" and re.fullmatch(r"\d{6}", month) and num(r["未沖銷契約數"]) is not None:
            day(r, "交易日期").setdefault("tx", []).append(
                [month, num(r["收盤價"]), num(r["漲跌價"]), num(r["成交量"]), num(r["結算價"]), num(r["未沖銷契約數"])])
    for r in taifex("futContractsDateDown", start, end, commodityId="TXF"):
        day(r).setdefault("inst", {})[WHO[r["身份別"][:2]]] = num(r["多空未平倉口數淨額"])
    for r in taifex("callsAndPutsDateDown", start, end, commodityId="TXO"):
        side = "call" if r["買賣權別"] in ("CALL", "買權") else "put"
        day(r).setdefault("opt", {}).setdefault(WHO[r["身份別"][:2]], {})[side] = num(r["未平倉口數買賣淨額"])
    for r in taifex("pcRatioDown", start, end):
        day(r)["pc"] = {"vol": num(r["買賣權成交量比率%"]), "oi": num(r["買賣權未平倉量比率%"]),
                        "putOI": num(r["賣權未平倉量"]), "callOI": num(r["買權未平倉量"])}
    return out


def expiry(month):
    """由契約代碼推算到期日：202612=第三個週三，202612W1=第一個週三，202612F1=第一個週五"""
    y, m, kind, n = int(month[:4]), int(month[4:6]), month[6:7], month[7:8]
    weekday, nth = (4 if kind == "F" else 2), int(n or 3)
    first = date(y, m, 1)
    return (first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (nth - 1))).isoformat()


def fetch_options(d, previous):
    """臺指選擇權各履約價未平倉：{到期月份: [[履約價, 買權, 賣權, 買權增減, 賣權增減], ...]}"""
    chain = {}
    for r in taifex("optDataDown", d, d, down_type="1", commodity_id="TXO", commodity_id2=""):
        month, oi = r["到期月份(週別)"], num(r["未沖銷契約數"])
        if r["交易時段"] == "一般" and oi is not None and re.fullmatch(r"\d{6}([WF]\d)?", month):
            side = 0 if r["買賣權"] in ("買權", "Call") else 1
            chain.setdefault(month, {}).setdefault(num(r["履約價"]), [0, 0])[side] = oi
    if not any(sum(v) for k in chain.values() for v in k.values()):
        raise NoData("尚未公布")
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


def fetch_otc():
    """櫃買指數日線：[日期, 收盤, 漲跌]"""
    out = []
    for r in request(TPEX + "tpex_index"):
        s = re.sub(r"\D", "", r["Date"])
        y, rest = (int(s[:-4]) + 1911 if len(s) == 7 else int(s[:-4])), s[-4:]
        if num(r["Close"]):
            out.append([f"{y}-{rest[:2]}-{rest[2:]}", num(r["Close"]), num(r["Change"])])
    if not out:
        raise NoData("櫃買指數沒有資料")
    return out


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


def update_day(d, intraday, previous):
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
    if not day.get("flow"):
        fill("flow", fetch_flow)
    if "exEtf" not in (day.get("margin") or {}):
        fill("margin", fetch_margin)
    if intraday and not day.get("intra"):
        fill("intra", fetch_intraday)
    if previous is not False and not day.get("chain"):
        fill("chain", fetch_options, previous)
    if changed:
        save(path, day)
        log(f"  已儲存 {d}（{len(day['stocks'])} 檔）")
    return day


def update_futures(dates):
    """期貨與法人留倉可以一次查一段日期，只查缺少的範圍，每次最多 28 天。"""
    parts = ("tx", "inst", "opt", "pc")
    missing = [d for d in dates if not all(k in (load(DAYS / f"{d}.json", {}).get("fut") or {}) for k in parts)]
    while missing:
        start = missing[0]
        limit = (date.fromisoformat(start) + timedelta(days=28)).isoformat()
        group = [d for d in missing if d < limit]
        missing = missing[len(group):]
        log(f"期貨與選擇權 {start} 至 {group[-1]}")
        found = attempt("期貨與法人留倉", fetch_futures, start, group[-1]) or {}
        for d in group:
            if found.get(d):
                day = load(DAYS / f"{d}.json", {})
                day["fut"] = {**(day.get("fut") or {}), **found[d]}
                save(DAYS / f"{d}.json", day)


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
            for code, (foreign, trust) in x["flow"].items():
                t = total.setdefault(code, [0, 0])
                t[0] += foreign or 0
                t[1] += trust or 0
        day["flow10"] = {code: total.get(code, [0, 0]) for code in day["flow"]}
        save(files[i], day)

    recent, closes = days[-HISTORY_DAYS:], {}
    for i, day in enumerate(recent):
        for s in day["stocks"]:
            closes.setdefault(s[0], [None] * len(recent))[i] = s[7]
    save(DATA / "history.json", {"dates": [x["date"] for x in recent], "close": closes})

    trend = []
    for x in recent:
        fut = x.get("fut") or {}
        front = max(fut.get("tx") or [[None] * 6], key=lambda r: r[5] or 0)
        trend.append({"date": x["date"], "inst": x.get("inst"), "margin": x.get("margin"),
                      "tx": front[1], "fut": fut.get("inst"), "opt": fut.get("opt"), "pc": fut.get("pc")})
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
    chain = load(DAYS / f"{wanted[-OPTION_DAYS - 1]}.json", {}).get("chain") if len(wanted) > OPTION_DAYS else None
    done = []
    for i, d in enumerate(wanted):
        log(d)
        left = len(wanted) - i
        day = attempt(d, update_day, d, left <= INTRADAY_DAYS, chain if left <= OPTION_DAYS else False)
        if day:
            t = day["taiex"]
            market.setdefault(d, [d, t["close"], t["chg"], t["value"]])
            chain = day.get("chain")
            done.append(d)
    update_futures(done)

    log("櫃買指數")
    otc = {r[0]: r for r in old.get("otc", [])}
    otc.update({r[0]: r for r in attempt("櫃買指數", fetch_otc) or []})

    files = sorted(DAYS.glob("*.json"))
    for f in files[:-KEEP_DAYS]:
        f.unlink()
    files = files[-KEEP_DAYS:]
    if not files:
        sys.exit("沒有抓到任何交易日的資料")
    trend = summarize(files, sorted(market))
    save(DATA / "index.json", {"updated": now.strftime("%Y/%m/%d %H:%M"), "days": [f.stem for f in reversed(files)],
                               "market": [market[d] for d in sorted(market)][-KEEP_DAYS:],
                               "otc": [otc[d] for d in sorted(otc)][-KEEP_DAYS:], "trend": trend})
    save(DATA / "status.json", {"updated": now.strftime("%Y/%m/%d %H:%M"), "failures": failures})
    log(f"完成，最新交易日 {files[-1].stem}")
    if failures:
        sys.exit("以下項目失敗，下次執行會再補：\n" + "\n".join(failures))


if __name__ == "__main__":
    main()
