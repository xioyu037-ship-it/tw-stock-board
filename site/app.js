'use strict';
/* ---------- 工具 ---------- */
const $ = i => document.getElementById(i);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const ok = v => typeof v === 'number' && Number.isFinite(v);
const f = (v, d = 2) => ok(v) ? v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const sg = (v, d = 2) => ok(v) ? (v > 0 ? '+' : '') + f(v, d) : '—';
const cl = v => v > 0 ? 'up' : v < 0 ? 'down' : '';
const tri = v => v > 0 ? '▲' : v < 0 ? '▼' : '';
const col = (v, d = 0, u = '') => `<span class="${cl(v)}">${sg(v, d)}${ok(v) ? u : ''}</span>`;
const md = d => d.slice(5).replace('-', '/');
const slash = d => d.replaceAll('-', '/');
const diff = (a, b) => ok(a) && ok(b) ? a - b : null;
const E = 1e8;                      // 億
const PAGE = 10;                    // 個股排行顯示幾檔
const TREND = 20;                   // 趨勢圖顯示幾個交易日
const NONE = '<p class="note">尚未取得資料，下次更新會補上。</p>';
const getJSON = async url => {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
};
const table = (head, rows, cls = '') => `<table class="${cls}"><thead><tr>${head.map((h, i) => `<th class="${cls && i === 1 ? 'nm' : ''}">${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td class="${cls && i === 1 ? 'nm' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

let site = null, cur = null, hist = null, stocks = [], otcs = [], futRows = [];   // otcs：上櫃個股，只用在成交量突然增加
let optUnit = 'lots', largeTab = 'week';
let tab = 'value', q = '', kind = 'stock';
const flowTab = { foreign: 'buy', trust: 'buy' };
let fav = new Set();
try { fav = new Set(JSON.parse(localStorage.getItem('fav') || '[]')); } catch { /* 無痕模式 */ }

/* ---------- 還沒公布的資料先用前幾個交易日的 ---------- */
let today = null, olds = [];          // olds 只在看最新一天時才有，由新到舊
const NEED = [d => d.inst, d => d.flow, d => d.margin, d => d.margin?.stats, d => d.marginOtc, d => d.fut?.pc, d => d.chain, d => d.atm, d => d.txk, d => Object.values(d.atm || {}).some(a => a.t)];
const having = has => [today, ...olds].find(has);
// 用「有這項資料的那一天」畫一個區塊，畫完換回來。標題旁標出資料日期
function withDay(has, heads, draw) {
  const d = having(has) || today, keep = [cur, stocks];
  if (d !== today) { cur = d; stocks = d.stocks.map(toStock); }
  try { draw(); } finally { [cur, stocks] = keep; }
  heads.forEach(h => mark(h, has(d) ? d.date : null));
}
// 標出資料日期。比選擇的日期舊就用黃框（old），weekly 是每週才有一次的資料，不算舊
function mark(h, date, weekly = false) {
  h.querySelector('.day,.old')?.remove();
  if (!date) return;
  h.insertAdjacentHTML('beforeend', `<span class="${date === today.date || weekly ? 'day' : 'old'}">${md(date)} 資料</span>`);
}
const headOf = id => $(id).closest('.card').querySelector('h3');
const lastRow = has => { const past = futRows.filter(r => r.date <= today.date); return olds.length ? past.findLast(has) : past.find(r => r.date === today.date && has(r)); };

/* ---------- 圖表 ---------- */
const charts = new Map();
const ro = new ResizeObserver(es => es.forEach(e => charts.get(e.target)?.()));
function mount(id, draw) {
  const el = $(id);
  if (el.firstElementChild?.tagName !== 'svg') el.innerHTML = '<svg role="img"></svg><div class="tip" hidden></div>';
  while (el.children[2]) el.children[2].remove();   // 圖例與控制列
  el.classList.remove('k');
  el.children[1].hidden = true;
  Object.assign(el.children[0], { onpointerdown: null, onpointerup: null, onpointercancel: null });
  charts.set(el, () => { if (el.clientWidth) draw(el.children[0], el.children[1], el.clientWidth, el.children[0].clientHeight); });
  ro.observe(el);
  charts.get(el)();
}
function empty(id, text = NONE) { const el = $(id); if (PERIODS[id.slice(2)]) Draw.detach(id.slice(2)); charts.delete(el); el.classList.remove('k'); el.innerHTML = text; }
const WAIT = '<p class="note">資料還不到兩天，走勢圖會在下次更新後出現。</p>';
function scale(values, zero) {
  const v = values.filter(ok);
  let lo = Math.min(...v), hi = Math.max(...v);
  if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (hi === lo) { hi += Math.abs(hi) * .01 || 1; lo -= Math.abs(lo) * .01 || 1; }
  const raw = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find(m => m * mag >= raw) * mag;
  lo = Math.floor(lo / step + 1e-9) * step; hi = Math.ceil(hi / step - 1e-9) * step;
  const ticks = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(+t.toPrecision(12));
  return { lo, hi, ticks };
}
const short = v => Math.abs(v) >= 1e4 ? +(v / 1e4).toFixed(2) + '萬' : f(v, Math.abs(v) < 10 && v % 1 ? 1 : 0);
function hover(svg, tip, L, step, n, x0, W, html) {
  const guide = svg.querySelector('.guide');
  svg.onpointermove = e => {
    const x = e.clientX - svg.getBoundingClientRect().left, i = Math.max(0, Math.min(n - 1, Math.round((x - x0) / (step || 1))));
    const gx = x0 + i * step;
    guide.setAttribute('d', `M${gx},8V${svg.clientHeight - 22}`);
    tip.innerHTML = html(i); tip.hidden = false;
    tip.style.left = gx > W / 2 ? 'auto' : gx + 10 + 'px'; tip.style.right = gx > W / 2 ? W - gx + 10 + 'px' : 'auto';
  };
  svg.onpointerleave = () => { tip.hidden = true; guide.setAttribute('d', ''); };
}
/* 折線（左右雙軸）與堆疊長條。series: {name, color, v, right, digits, unit, area}；area 是墊在後面的面積圖，bar 是右軸的正負長條 */
function plot(id, dates, series, { bars = false, zero = false, legend = true, fill = false, lf = short, rf = short, tickAt = null, name = null, lines = [] } = {}) {
  const count = Math.max(0, ...series.map(s => s.v.filter(ok).length));
  if (count < 2) return empty(id, count ? WAIT : NONE);
  mount(id, (svg, tip, W, H) => {
    const two = series.some(s => s.right), L = 48, R = two ? 48 : 12, T = 10, B = 22, n = dates.length;
    const band = (W - L - R) / n, X = i => L + band * (i + .5);
    let left;
    if (bars) {
      const sum = sign => dates.map((_, i) => series.reduce((a, s) => a + (s.v[i] * sign > 0 ? s.v[i] : 0), 0));
      left = scale([...sum(1), ...sum(-1)], true);
    } else left = scale(series.filter(s => !s.right).flatMap(s => s.v), zero);
    const rv = series.filter(s => s.right).flatMap(s => s.v), most = Math.max(...rv.filter(ok).map(Math.abs), 0);
    const right = two && scale(series.some(s => s.bar) ? [most, -most] : rv);
    const Y = (v, a) => T + (a.hi - v) / (a.hi - a.lo) * (H - T - B);
    let s = left.ticks.map(t => `<path d="M${L},${Y(t, left)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t, left) + 4}" text-anchor="end">${lf(t)}</text>`).join('');
    s += lines.map(i => `<path d="M${X(i).toFixed(1)},${T}V${H - B}" stroke="var(--line)" stroke-width=".8"/>`).join('');
    if (right) s += right.ticks.map(t => `<text x="${W - R + 6}" y="${Y(t, right) + 4}">${rf(t)}</text>`).join('');
    const every = Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 70)));
    const spots = tickAt || Array.from({ length: Math.ceil(n / every) }, (_, k) => n - 1 - k * every);
    for (const i of spots) s += `<text x="${n > 130 ? Math.min(X(i), W - 26) : X(i)}" y="${H - 5}" text-anchor="middle">${name ? name(i) : n > 130 ? dates[i].slice(0, 7).replace('-', '/') : md(dates[i])}</text>`;
    if (bars) {
      const w = Math.min(16, band * .68);
      dates.forEach((_, i) => {
        let p = 0, m = 0;
        series.forEach(k => {
          const v = k.v[i]; if (!ok(v) || !v) return;
          const a = v > 0 ? p : m, b = a + v, y1 = Y(Math.max(a, b), left), y2 = Y(Math.min(a, b), left);
          s += `<rect x="${X(i) - w / 2}" y="${y1}" width="${w}" height="${Math.max(.5, y2 - y1)}" fill="${k.color}"/>`;
          v > 0 ? p = b : m = b;
        });
      });
      s += `<path d="M${L},${Y(0, left)}H${W - R}" stroke="var(--mute)"/>`;
    } else {
      if (left.lo < 0 && left.hi > 0) s += `<path d="M${L},${Y(0, left)}H${W - R}" stroke="var(--mute)" stroke-dasharray="4 3"/>`;
      [...series.filter(k => k.area || k.bar), ...series.filter(k => !k.area && !k.bar)].forEach(k => {
        if (k.bar) {
          const w = Math.min(14, band * .55), z = Y(0, right);
          k.v.forEach((v, i) => { if (ok(v) && v) s += `<rect x="${(X(i) - w / 2).toFixed(1)}" y="${Math.min(z, Y(v, right)).toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(.5, Math.abs(Y(v, right) - z)).toFixed(1)}" fill="var(${v > 0 ? '--up' : '--blue'})" opacity=".28"/>`; });
          return;
        }
        const a = k.right ? right : left, pts = k.v.map((v, i) => ok(v) ? [X(i), Y(v, a)] : null).filter(Boolean);
        if (!pts.length) return;
        if (pts.length === 1) s += `<circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="3.5" fill="${k.color}"/>`;
        const d = pts.map(p => p.map(z => z.toFixed(1)).join(',')).join('L');
        if (fill || k.area) s += `<path d="M${pts[0][0]},${H - B}L${d}L${pts.at(-1)[0]},${H - B}Z" fill="${k.color}" opacity=".12"/>`;
        s += `<path d="M${d}" fill="none" stroke="${k.color}" stroke-width="${k.area || k.faint ? 1.3 : 2}" stroke-linejoin="round"${k.faint ? ' opacity=".45"' : ''}/>`;
      });
    }
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, band, n, X(0), W, i => `${name ? name(i) : slash(dates[i])}<br>` + series.map(k => `<span class="dot" style="background:${k.color}"></span>${k.name} ${f(k.v[i], k.digits ?? 0)}${k.unit || ''}`).join('<br>'));
  });
  if (legend) {
    const el = $(id);
    el.insertAdjacentHTML('beforeend', `<div class="leg">${series.map(k => `<span><span class="dot" style="background:${k.color}"></span>${k.name}</span>`).join('')}</div>`);
  }
}
/* 加權指數分時：上方走勢、下方成交金額 */
const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const NIGHT = 840;                  // 台指期夜盤 15:00-05:00 的分鐘數，後面接日盤 08:45-13:45
const txMinute = i => i < NIGHT ? (900 + i) % 1440 : 525 + i - NIGHT;
const TW_DAY = { marks: [10, 11, 12, 13].map(h => [(h - 9) * 60, h + ':00']), time: i => hm(540 + i), vol: v => `${f(v / 100, 1)} 億`, digits: 2, name: '加權指數', from: 1 };
const TX_DAY = { marks: [[180, '18:00'], [360, '21:00'], [540, '00:00'], [720, '03:00'], [NIGHT, '08:45'], [NIGHT + 195, '12:00']], time: i => `${i < NIGHT ? '夜盤' : '日盤'} ${hm(txMinute(i))}`, vol: v => `${f(v, 0)} 口`, digits: 0, split: NIGHT, name: '台指期', from: 0 };
// 櫃買指數沒有免費的盤中資料，用同一種畫法畫近 60 個交易日。rows 的第一筆是起算基準
function otcDays(id, rows) {
  const show = rows.slice(1);
  if (show.length < 2) return empty(id);
  const day = i => show[i][0], marks = show.map((r, i) => [i, md(r[0])]).filter(m => m[0] % 10 === 5);
  intraday(id, { index: show.map(r => r[1]), value: show.map(r => r[6] ?? 0) }, rows[0][1], { marks, digits: 2, name: '櫃買指數', daily: true,
    tip: i => `${slash(day(i))}<br>櫃買指數 ${f(show[i][1])}（${sg((show[i][1] / rows[i][1] - 1) * 100)}%）${ok(show[i][6]) ? `<br>成交 ${f(show[i][6] / E, 0)} 億` : ''}` },
    { group: 'day', keys: show.map(r => r[0]), label: i => slash(day(i)) });
  $(id).insertAdjacentHTML('beforeend', `<p class="note">虛線是 ${md(rows[0][0])} 收盤，右邊的 % 從那天起算。下方是每日成交金額。</p>`);
}
function intraday(id, d, prev, o = TW_DAY, dw = null) {
  const first = d.index.findIndex(ok), p = d.index.map(v => ok(v) ? v : d.index[first]), vol = d.value;
  // 日成本均線：從開盤累計，每分鐘價格以成交量加權平均（加權指數用成交金額）。加權指數第 0 筆是昨收，不列入
  let paid = 0, amount = 0;
  const cost = p.map((v, i) => { if (!o.daily && i >= o.from && vol[i] > 0) { paid += v * vol[i]; amount += vol[i]; } return amount ? paid / amount : null; });
  mount(id, (svg, tip, W, H) => {
    const L = 52, R = 56, T = 10, B = 22, H1 = (H - B) * .72, V0 = H1 + 16, V1 = H - B, n = p.length, step = (W - L - R) / (n - 1), X = i => L + i * step;
    const a = scale([...p, prev]), Y = v => T + (a.hi - v) / (a.hi - a.lo) * (H1 - T);
    const vm = Math.max(...(o.daily ? vol : vol.slice(1, -1)), 1), VY = v => V1 - Math.min(1, v / vm) * (V1 - V0);
    let s = a.ticks.map(t => { const c = t > prev ? 'var(--up)' : t < prev ? 'var(--down)' : 'var(--mute)'; return `<path d="M${L},${Y(t)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end" style="fill:${c}">${f(t, 0)}</text><text x="${W - R + 6}" y="${Y(t) + 4}" style="fill:${c}">${sg((t / prev - 1) * 100, o.daily ? 1 : 2)}%</text>`; }).join('');
    let lastX = -99;
    o.marks.forEach(([i, t]) => { s += `<path d="M${X(i)},${T}V${V1}" stroke="var(${i === o.split ? '--mute' : '--line'})"/>`; if (X(i) - lastX > 40) { s += `<text x="${X(i)}" y="${H - 5}" text-anchor="middle">${t}</text>`; lastX = X(i); } });
    const line = p.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('L');
    s += `<path d="M${L},${H1}L${line}L${W - R},${H1}Z" fill="var(--blue)" opacity=".1"/><path d="M${line}" fill="none" stroke="var(--blue)" stroke-width="1.8" stroke-linejoin="round"/>`;
    s += `<path d="M${L},${Y(prev)}H${W - R}" stroke="var(--ink)" stroke-dasharray="6 4"/><path d="M${L},${V1}H${W - R}" stroke="var(--line)"/>`;
    if (cost.some(ok)) s += `<path d="M${cost.map((v, i) => ok(v) ? `${X(i).toFixed(1)},${Y(v).toFixed(1)}` : null).filter(Boolean).join('L')}" fill="none" stroke="var(--pink)" stroke-width="1.8" stroke-linejoin="round"/>`;
    s += `<path d="${vol.map((v, i) => v > 0 ? `M${X(i).toFixed(1)},${V1}V${VY(v).toFixed(1)}` : '').join('')}" stroke="var(--amber)" stroke-width="${Math.max(1, step * .7)}"/>`;
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, step, n, L, W, o.tip || (i => `${o.time(i)}<br>${o.name} ${f(p[i], o.digits)}（${sg((p[i] / prev - 1) * 100)}%）${ok(cost[i]) ? `<br>日成本均線 ${f(cost[i], o.digits)}` : ''}<br>成交 ${o.vol(vol[i])}`));
    if (dw) Draw.attach(id.slice(2), svg, { group: dw.group, keys: dw.keys, end: dw.keys.at(-1), unit: 1, digits: o.digits, label: dw.label, ohlc: p.map(v => [v]), left: L, right: W - R, top: T, bottom: H1,
      X, Y, gx: x => (x - L) / step, py: y => a.hi - (y - T) / (H1 - T) * (a.hi - a.lo) });
  });
  if (cost.some(ok)) $(id).insertAdjacentHTML('beforeend', `<div class="leg"><span><span class="dot" style="background:var(--blue)"></span>${o.name}</span><span><span class="dot" style="background:var(--pink)"></span>日成本均線 ${f(cost.at(-1), o.digits)}</span></div>`);
}

/* ---------- K 線 ---------- */
const PERIODS = { tw: [['line', '走勢'], ['5', '5分K'], ['15', '15分K'], ['30', '30分K'], ['60', '60分K'], ['D', '日K'], ['W', '週K'], ['M', '月K']],
  otc: [['line', '近60日'], ['D', '日K'], ['W', '週K'], ['M', '月K']] };
PERIODS.txf = PERIODS.tw;
const MA = [[5, 'var(--amber)'], [20, 'var(--blue)'], [60, 'var(--pink)']];
const period = { tw: 'line', otc: 'line', txf: 'line' }, view = { tw: {}, otc: {}, txf: {} };
try { const p = JSON.parse(localStorage.getItem('period') || '{}'); for (const k in period) if (PERIODS[k].some(x => x[0] === p[k])) period[k] = p[k]; } catch { /* 無痕模式 */ }
let kline = null, klineTx = null;

// 合併多根 K 棒。b: {label, key, o, h, l, c, v}
const merge = (bars, keyOf) => {
  const out = [];
  bars.forEach(b => {
    const k = keyOf(b), t = out.at(-1);
    if (t && t.k === k) { t.h = Math.max(t.h, b.h); t.l = Math.min(t.l, b.l); t.c = b.c; t.v = ok(t.v) && ok(b.v) ? t.v + b.v : null; t.to = b.to; }
    else out.push({ ...b, k });
  });
  return out;
};
const monday = d => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - (x.getUTCDay() + 6) % 7); return x.toISOString().slice(0, 10); };
function bars(key, p) {
  if (key === 'txf' && /^\d+$/.test(p)) {
    const n = +p, all = Object.entries(klineTx?.m5 || {}).filter(x => x[0] <= cur.date).sort((a, b) => a[0] < b[0] ? -1 : 1)
      .flatMap(([d, k]) => k.map((b, i) => b && { d, i, from: txMinute(i * 5), to: txMinute(i * 5) + 5, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] }).filter(Boolean));
    return merge(all, b => b.d + (b.i * 5 < NIGHT ? 'N' + Math.floor(b.i * 5 / n) : 'D' + Math.floor((b.i * 5 - NIGHT) / n)))
      .map(b => ({ ...b, name: `${slash(b.d)} ${b.i * 5 < NIGHT ? '夜盤' : '日盤'} ${hm(b.from)}–${hm(b.to % 1440)}` }));
  }
  if (/^\d+$/.test(p)) {
    const n = +p, all = Object.entries(kline?.m5 || {}).filter(x => x[0] <= cur.date).sort((a, b) => a[0] < b[0] ? -1 : 1)
      .flatMap(([d, k]) => k.map((b, i) => ({ d, i, from: 540 + i * 5, to: 545 + i * 5, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] / 100 })));
    return merge(all, b => b.d + Math.floor(b.i * 5 / n)).map(b => ({ ...b, name: `${slash(b.d)} ${hm(b.from)}–${hm(b.to)}` }));
  }
  const raw = key === 'tw' ? (kline?.day || []).map(r => ({ d: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: ok(r[5]) ? r[5] / E : null }))
    : key === 'txf' ? (klineTx?.day || []).map(r => ({ d: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }))
    : (site.otc || []).map(r => ({ d: r[0], o: r[3], h: r[4], l: r[5], c: r[1], v: ok(r[6]) ? r[6] / E : null }));
  const day = raw.filter(b => b.d <= cur.date && [b.o, b.h, b.l, b.c].every(ok)).map(b => ({ ...b, to: b.d }));
  if (p === 'D') return day.map(b => ({ ...b, name: slash(b.d) }));
  return merge(day, b => p === 'W' ? monday(b.d) : b.d.slice(0, 7)).map(b => ({ ...b, name: b.d === b.to ? slash(b.d) : `${slash(b.d)}–${md(b.to)}` }));
}
function candles(key, all, p) {
  const id = 'c-' + key;
  if (all.length < 2) return empty(id);
  const v = view[key], minute = /^\d+$/.test(p), hasVol = all.some(b => ok(b.v)), dg = key === 'txf' ? 0 : 2, group = minute ? 'min' : 'day';
  const keys = all.map(b => minute ? `${b.d} ${String(b.i).padStart(4, '0')}` : b.d);
  const avg = MA.map(([n]) => { let s = 0; return all.map((b, i) => { s += b.c - (i >= n ? all[i - n].c : 0); return i >= n - 1 ? s / n : null; }); });
  mount(id, (svg, tip, W, H) => {
    const L = 52, R = 10, T = 8, B = 22, H1 = hasVol ? (H - B) * .76 : H - B, V0 = H1 + 12, V1 = H - B, inner = W - L - R;
    const n = Math.max(2, Math.min(all.length, v.n || Math.max(24, Math.round(inner / 9))));
    // 畫線時可以往未來多拖三分之一，等週期線和對稱線才看得到之後的時間
    const least = Draw.open(key) ? -Math.floor(n / 3) : 0;
    v.shown = n; v.off = Math.max(least, Math.min(all.length - n, v.off || 0));
    const s0 = all.length - n - Math.round(v.off), show = all.slice(s0, s0 + n), band = inner / n, X = i => L + band * (i + .5);
    const seen = [...show.flatMap(b => [b.h, b.l]), ...avg.flatMap(m => m.slice(s0, s0 + n))].filter(ok);
    const a = scale([...seen, ...Draw.room(key, group, Math.min(...seen), Math.max(...seen))]), Y = z => T + (a.hi - z) / (a.hi - a.lo) * (H1 - T);
    let s = a.ticks.map(t => `<path d="M${L},${Y(t)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${f(t, t % 1 ? 1 : 0)}</text>`).join('');
    // 時間軸：分 K 標日期與整點，日 K 標月份，週 K 與月 K 標年月
    const marks = [], put = (i, t) => { const x = X(i); if (x < L + 16 || x > W - R - 16 || marks.some(m => Math.abs(m[0] - x) < 54)) return; marks.push([x, t]); };
    const last = i => s0 + i > 0 ? all[s0 + i - 1] : null;
    show.forEach((b, i) => { const q0 = last(i); if (!q0) return; if (minute ? q0.d !== b.d : q0.d.slice(0, 7) !== b.d.slice(0, 7)) put(i, minute ? md(b.d) : b.d.slice(0, 7).replace('-', '/')); });
    if (minute) show.forEach((b, i) => { if (key === 'txf' ? b.from % 180 === 0 || b.from === 525 : b.from % 60 === 0 && b.from > 540) put(i, hm(b.from)); });
    if (!marks.length) show.forEach((b, i) => put(i, minute ? hm(b.from) : md(b.d)));
    s += marks.map(m => `<text x="${m[0]}" y="${H - 5}" text-anchor="middle">${m[1]}</text>`).join('');
    const vm = Math.max(...show.map(b => b.v || 0), 1e-9), w = Math.max(1, Math.min(18, band * .7));
    show.forEach((b, i) => {
      const x = X(i), c = b.c > b.o ? 'var(--up)' : b.c < b.o ? 'var(--down)' : 'var(--mute)', y = Y(Math.max(b.o, b.c)), h = Math.max(1, Math.abs(Y(b.o) - Y(b.c)));
      s += `<path d="M${x.toFixed(1)},${Y(b.h).toFixed(1)}V${Y(b.l).toFixed(1)}" stroke="${c}"/><rect x="${(x - w / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${c}"/>`;
      if (ok(b.v)) { const vh = b.v / vm * (V1 - V0); s += `<rect x="${(x - w / 2).toFixed(1)}" y="${(V1 - vh).toFixed(1)}" width="${w.toFixed(1)}" height="${vh.toFixed(1)}" fill="${c}" opacity=".5"/>`; }
    });
    avg.forEach((m, k) => {
      const pts = m.slice(s0, s0 + n).map((z, i) => ok(z) ? `${X(i).toFixed(1)},${Y(z).toFixed(1)}` : null).filter(Boolean);
      if (pts.length > 1) s += `<path d="M${pts.join('L')}" fill="none" stroke="${MA[k][1]}" stroke-width="1.5"/>`;
    });
    s += `<path d="M${L},${V1}H${W - R}" stroke="var(--line)"/>`;
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, band, show.length, X(0), W, i => {
      const b = show[i], q0 = last(i), g = q0 ? b.c - q0.c : null;
      return `${b.name}<br>開 ${f(b.o, dg)}　高 ${f(b.h, dg)}<br>低 ${f(b.l, dg)}　收 ${f(b.c, dg)}` + (ok(g) ? `<br>漲跌 ${col(g, dg)}（${col(g / q0.c * 100, 2, '%')}）` : '') + (ok(b.v) ? (key === 'txf' ? `<br>成交 ${f(b.v, 0)} 口` : `<br>成交 ${f(b.v, b.v < 100 ? 1 : 0)} 億`) : '')
        + '<br>' + MA.map((m, k) => ok(avg[k][s0 + i]) ? `<span style="color:${m[1]}">MA${m[0]} ${f(avg[k][s0 + i], dg)}</span>` : '').filter(Boolean).join('<br>');
    });
    // 左右拖曳看更早的 K 線
    const tipMove = svg.onpointermove, redraw = charts.get($(id));
    svg.onpointerdown = e => { v.drag = { x: e.clientX, off: v.off }; svg.setPointerCapture(e.pointerId); };
    svg.onpointerup = svg.onpointercancel = () => { v.drag = null; };
    svg.onpointermove = e => {
      if (!v.drag) return tipMove(e);
      const off = Math.max(least, Math.min(all.length - n, v.drag.off + Math.round((e.clientX - v.drag.x) / band)));
      if (off !== v.off) { v.off = off; redraw(); }
    };
    Draw.attach(key, svg, { group, keys, end: minute ? all.at(-1).d : all.at(-1).to, unit: minute ? +p / 5 : { D: 1, W: 5, M: 21 }[p], digits: dg, label: i => all[i]?.name || '', ohlc: all.map(b => [b.o, b.h, b.l, b.c]),
      left: L, right: W - R, top: T, bottom: H1, X: i => X(i - s0), Y, gx: x => (x - L) / band - .5 + s0, py: y => a.hi - (y - T) / (H1 - T) * (a.hi - a.lo) });
  });
  const el = $(id);
  el.classList.add('k');
  el.insertAdjacentHTML('beforeend', `<div class="kbar">${MA.map(m => `<span style="color:${m[1]}">MA${m[0]}</span>`).join('')}<span class="mute">左右拖曳看更早</span><span class="r"><button class="sm" data-k="${key}" data-z="old" aria-label="往前">◀</button><button class="sm" data-k="${key}" data-z="new" aria-label="往後">▶</button><button class="sm" data-k="${key}" data-z="in" aria-label="放大 K 棒">＋</button><button class="sm" data-k="${key}" data-z="out" aria-label="縮小 K 棒">－</button></span></div>`);
}
// 當天台指期主力月份 [月份, 收盤, 漲跌, 日盤成交量, 未平倉]
function txOf(d) {
  const a = (d?.fut?.tx || []).slice().sort((x, y) => y[5] - x[5])[0];
  return a ? [a[0], a[1], a[2], a[3], a[5]] : futRows.find(r => r.date === d?.date)?.tx;
}
// 價差 = 台指期主力月 - 加權指數。每日用收盤價，當日用每分鐘的價格
let gapTab = null;
function gapChart() {
  const idx = new Map(site.market.map(m => [m[0], m[1]])), rows = upTo(futRows).filter(x => ok(x.tx?.[1]) && idx.has(x.date)).map(x => [x.date, x.tx[1] - idx.get(x.date)]);
  const live = having(d => d.txk && d.intra), T = [...(live ? [['day', live === today ? '當日' : md(live.date)]] : []), ['20', '20日'], ['60', '60日'], ['120', '120日']];
  const t = T.some(x => x[0] === gapTab) ? gapTab : T[0][0],
    // 數字、日期跟圖要是同一天
    till = t === 'day' ? rows.filter(x => x[0] <= live.date) : rows, last = till.at(-1), was = till.at(-2), use = last && (last[0] === cur.date || olds.length);
  mark(headOf('gap'), use ? last[0] : null);
  $('p-gap').innerHTML = T.map(x => `<button data-g="${x[0]}" aria-pressed="${x[0] === t}">${x[1]}</button>`).join('');
  $('gap').innerHTML = use ? `<span class="big ${cl(last[1])}">${sg(last[1])}</span><span class="${cl(last[1])}">${last[1] >= 0 ? '正價差' : '逆價差'}</span>${was ? `<span class="r">前一日 ${col(was[1], 2)}</span>` : ''}` : '';
  const line = v => [{ name: '價差', color: 'var(--blue)', v, digits: 2, unit: ' 點' }], opt = { zero: true, fill: false, legend: false };
  if (t === 'day') {
    // 加權指數第 m 筆是 09:00 起第 m 分鐘整點的值；第 0 筆是昨收，不使用
    const m = Array.from({ length: 270 }, (_, i) => i + 1), base = NIGHT + 540 - 525, v = m.map(i => ok(live.txk.line[base + i - 1]) ? live.txk.line[base + i - 1] - live.intra.index[i] : null);
    // n 分鐘平均：最近 n 分鐘價差的平均
    const mean = n => v.map((_, i) => { const a = v.slice(i + 1 - n, i + 1); return i + 1 >= n && a.every(ok) ? a.reduce((x, y) => x + y, 0) / n : null; });
    const avg = (n, color) => ({ name: `${n} 分鐘平均`, color: `var(--${color})`, v: mean(n), digits: 2, unit: ' 點' });
    plot('c-gap', m, [{ ...line(v)[0], faint: true }, avg(5, 'amber'), avg(15, 'pink')], { ...opt, legend: true, lines: Array.from({ length: 17 }, (_, k) => 14 + k * 15), tickAt: [59, 119, 179, 239], name: i => hm(541 + i) });
    if (live !== today) $('c-gap').insertAdjacentHTML('beforeend', `<p class="note">${md(today.date)} 的每分鐘走勢還沒公布，先顯示 ${md(live.date)} 的資料。${md(today.date)} 收盤的價差可以看「20日」。</p>`);
    return;
  }
  const show = rows.slice(-t);
  plot('c-gap', show.map(x => x[0]), line(show.map(x => x[1])), opt);
}
// 畫線工具用的時間：日期加上當天第幾分鐘
const minuteKeys = (d, n, o) => ({ group: 'line', keys: Array.from({ length: n }, (_, i) => `${d} ${String(i).padStart(4, '0')}`), label: i => `${md(d)} ${o.time(i)}` });
async function drawIndex(key) {
  const p = period[key], id = 'c-' + key;
  if (key === 'txf') {
    // 數字、日期跟圖要是同一天。走勢還沒公布時，整張卡片都顯示走勢圖那一天
    const d = p === 'line' && having(d => d.txk && txOf(d)) || having(txOf), x = txOf(d);
    mark(headOf('txf'), d?.date);
    $('txf').innerHTML = x ? headline(x[1], x[2], `<span class="r">${esc(x[0])}</span>`, 0) : '';
  }
  $('p-' + key).innerHTML = PERIODS[key].map(x => `<button data-k="${key}" data-p="${x[0]}" aria-pressed="${x[0] === p}">${x[1]}</button>`).join('');
  if (p === 'line') {
    const t = cur.taiex;
    if (key === 'tw' && cur.intra) return intraday(id, cur.intra, t.close - t.chg, TW_DAY, minuteKeys(cur.date, cur.intra.index.length, TW_DAY));
    const k = key === 'txf' && having(d => d.txk && txOf(d)), x = k && txOf(k);
    if (x) {
      intraday(id, { index: k.txk.line, value: k.txk.vol }, x[1] - x[2], TX_DAY, minuteKeys(k.date, k.txk.line.length, TX_DAY));
      if (k !== today) $(id).insertAdjacentHTML('beforeend', `<p class="note">${md(today.date)} 的每分鐘走勢還沒公布，先顯示 ${md(k.date)} 的資料。${md(today.date)} 的收盤價可以看日K。</p>`);
      return;
    }
    if (key === 'otc') return otcDays(id, upTo(site.otc || []).slice(-61));
    const m = key === 'txf' ? upTo(futRows).slice(-60).map(r => [r.date, r.tx?.[1]]) : upTo(site.market).slice(-60);
    Draw.detach(key);
    return plot(id, m.map(r => r[0]), [{ name: '收盤', color: 'var(--blue)', v: m.map(r => r[1]), digits: 2 }], { fill: true, legend: false });
  }
  if (key === 'tw' && !kline) {
    try { kline = await getJSON('data/kline.json'); } catch { return empty(id); }
    if (period[key] !== p) return;
  }
  if (key === 'txf' && !klineTx) {
    try { klineTx = await getJSON('data/kline-tx.json'); } catch { return empty(id); }
    if (period[key] !== p) return;
  }
  candles(key, bars(key, p), p);
}

/* ---------- 各區塊 ---------- */
const upTo = rows => rows.filter(r => (r.date || r[0]) <= cur.date);
const headline = (v, g, extra = '', d = 2) => `<span class="big ${cl(g)}">${f(v, d)}</span><span class="${cl(g)}">${tri(g)} ${f(Math.abs(g), d)}　${sg(g / (v - g) * 100)}%</span>${extra}`;

/* ---------- 每日振幅 ---------- */
const AMP_N = 20, ampDays = { tw: 20, txf: 20 };   // AMP_N 是移動平均的天數
async function amplitude(key) {
  const day = cur.date, tx = key === 'txf', dg = tx ? 0 : 2, id = 'c-a-' + key;
  try { tx ? klineTx ||= await getJSON('data/kline-tx.json') : kline ||= await getJSON('data/kline.json'); } catch { return empty(id); }
  if (cur.date !== day) return;
  // 振幅 = 當日最高 - 最低；百分比以前一日收盤為分母
  const k = ((tx ? klineTx : kline).day || []).filter(r => r[0] <= day && ok(r[2]) && ok(r[3]));
  const rows = k.map((r, i) => ({ d: r[0], v: r[2] - r[3], p: i ? (r[2] - r[3]) / k[i - 1][4] * 100 : null }));
  const mean = a => a.length === AMP_N && a.every(ok) ? a.reduce((x, y) => x + y, 0) / AMP_N : null;
  rows.forEach((r, i) => { const w = rows.slice(Math.max(0, i + 1 - AMP_N), i + 1); r.avg = mean(w.map(x => x.v)); r.avgP = mean(w.map(x => x.p)); });
  const now = rows.at(-1)?.d === day || olds.length ? rows.at(-1) : null, t = ampDays[key];
  mark(headOf('a-' + key), now?.d);
  $('a-' + key).innerHTML = now ? `<span class="big">${f(now.v, dg)}</span><span>點${ok(now.p) ? `　${f(now.p)}%` : ''}</span>${ok(now.avg) ? `<span class="r">${AMP_N} 日平均 ${f(now.avg, dg)}</span>` : ''}` : '';
  $('p-a-' + key).innerHTML = [20, 60, 120].map(n => `<button data-a="${key}" data-at="${n}" aria-pressed="${n === t}">${n}日</button>`).join('');
  $('t-a-' + key).innerHTML = '';
  const show = rows.slice(-t);
  if (show.length < 2) return empty(id);
  mount(id, (svg, tip, W, H) => {
    const L = 48, R = 12, T = 10, B = 22, n = show.length, band = (W - L - R) / n, X = i => L + band * (i + .5), a = scale(show.flatMap(r => [r.v, r.avg]), true), Y = z => T + (a.hi - z) / (a.hi - a.lo) * (H - T - B), every = Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 64)));
    let s = a.ticks.map(z => `<path d="M${L},${Y(z)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(z) + 4}" text-anchor="end">${short(z)}</text>`).join('');
    show.forEach((r, i) => { if ((n - 1 - i) % every === 0) s += `<text x="${Math.min(X(i), W - 18)}" y="${H - 5}" text-anchor="middle">${md(r.d)}</text>`; });
    s += `<path d="${show.map((r, i) => `M${X(i).toFixed(1)},${H - B}V${Y(r.v).toFixed(1)}`).join('')}" stroke="var(--blue)" opacity=".6" stroke-width="${Math.min(16, band * .68).toFixed(2)}"/>`;
    const line = show.map((r, i) => ok(r.avg) ? `${X(i).toFixed(1)},${Y(r.avg).toFixed(1)}` : null).filter(Boolean);
    if (line.length > 1) s += `<path d="M${line.join('L')}" fill="none" stroke="var(--pink)" stroke-width="2" stroke-linejoin="round"/>`;
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, band, n, X(0), W, i => `${slash(show[i].d)}<br>振幅 ${f(show[i].v, dg)} 點${ok(show[i].p) ? `（${f(show[i].p)}%）` : ''}${ok(show[i].avg) ? `<br>${AMP_N} 日平均 ${f(show[i].avg, dg)} 點` : ''}`);
  });
  $(id).insertAdjacentHTML('beforeend', `<div class="leg"><span><span class="dot" style="background:var(--blue)"></span>每日振幅</span><span><span class="dot" style="background:var(--pink)"></span>${AMP_N} 日移動平均</span></div>`);
  const two = (x, y) => `${x}<br><small class="mute">${y}</small>`;
  const end = rows.at(-1), last = rows.slice(-AMP_N), hi = last.reduce((a, r) => r.v > a.v ? r : a), lo = last.reduce((a, r) => r.v < a.v ? r : a);
  if (ok(end.avg)) $('t-a-' + key).innerHTML = table([`${AMP_N} 日平均`, '比前一日', `${AMP_N} 日最大`, `${AMP_N} 日最小`], [[two(f(end.avg, dg), ok(end.avgP) ? f(end.avgP) + '%' : ''), col(diff(end.avg, rows.at(-2)?.avg), 1), two(f(hi.v, dg), md(hi.d)), two(f(lo.v, dg), md(lo.d))]]);
}
/* ---------- 類股成交比重 ---------- */
// rows 是 [日期, 大盤, 電子, 金融, 航運, 其餘類股（含重電）, 重電]，單位百萬元
const SECS = [['電子', r => r[2]], ['金融', r => r[3]], ['重電', r => r[6]], ['航運', r => r[4]], ['傳產', r => ok(r[6]) ? r[5] - r[6] : null]];
let sectors = null, secPick = 0;
function sectorShare() {
  const card = $('sec').closest('.card'), rows = (sectors?.rows || []).filter(r => r[0] <= cur.date && r[1]);
  card.hidden = !sectors;
  if (!sectors) return;
  const mean = (v, i, n) => { const w = v.slice(Math.max(0, i + 1 - n), i + 1); return w.length === n && w.every(ok) ? w.reduce((a, b) => a + b, 0) / n : null; };
  const all = SECS.map(([name, pick]) => { const v = rows.map(r => ok(pick(r)) ? pick(r) / r[1] * 100 : null); return { name, v, m5: v.map((_, i) => mean(v, i, 5)), m20: v.map((_, i) => mean(v, i, 20)) }; });
  const s = all[secPick], end = rows.length - 1, pc = v => ok(v) ? f(v) + '%' : '—', gap = v => ok(v) ? `<span class="${cl(v)}">${sg(v)}</span>` : '—';
  mark(headOf('sec'), rows[end]?.[0]);
  $('b-sec').innerHTML = SECS.map((x, i) => `<button data-sec="${i}" aria-pressed="${i === secPick}">${x[0]}</button>`).join('');
  $('sec').innerHTML = end >= 0 ? `<span>${s.name}佔大盤 <span class="big">${pc(s.v[end])}</span></span><span>比前一日 ${gap(diff(s.v[end], s.v[end - 1]))}</span><span class="r">5 日平均 ${pc(s.m5[end])}　20 日平均 ${pc(s.m20[end])}</span>` : '';
  const from = Math.max(0, rows.length - 60), cut = v => v.slice(from);
  plot('c-sec', rows.slice(from).map(r => r[0]), [
    { name: '每日比重', color: 'var(--blue)', v: cut(s.v), digits: 2, unit: '%', faint: true },
    { name: '5 日平均', color: 'var(--amber)', v: cut(s.m5), digits: 2, unit: '%' },
    { name: '20 日平均', color: 'var(--pink)', v: cut(s.m20), digits: 2, unit: '%' },
  ], { lf: v => +v.toFixed(2) + '%' });
  $('t-sec').innerHTML = end >= 0 ? table(['類股', '成交億元', '當日', '5 日平均', '20 日平均', '5 日減 20 日'], all.map((x, i) => [x.name, f(ok(SECS[i][1](rows[end])) ? SECS[i][1](rows[end]) / 100 : null, 0), pc(x.v[end]), pc(x.m5[end]), pc(x.m20[end]), gap(diff(x.m5[end], x.m20[end]))])) : '';
}
function market(tr) {
  const t = cur.taiex, b = cur.breadth, id = having(d => d.inst), i = id?.inst, gd = having(d => d.margin), g = gd?.margin;
  $('tw').innerHTML = headline(t.close, t.chg, `<span class="r">${f(t.value / E, 0)} 億</span>`);
  view.tw.off = view.otc.off = view.txf.off = 0;
  mark(headOf('tw'), cur.date);
  drawIndex('tw'); drawIndex('otc'); drawIndex('txf'); gapChart(); amplitude('tw'); amplitude('txf'); sectorShare();
  const td = having(txOf), x = txOf(td);
  const last = upTo(site.otc || []).at(-1);
  const otcOk = last && (last[0] === cur.date || olds.length);
  mark(headOf('otc'), otcOk ? last[0] : null);
  $('otc').innerHTML = otcOk ? headline(last[1], last[2], ok(last[6]) ? `<span class="r">${f(last[6] / E, 0)} 億</span>` : '') : '';

  const front = x, pd = having(d => d.fut?.pc), pc = pd?.fut.pc, on = d => d ? `<em class="${d === today ? 'day' : 'old'}">${md(d.date)}</em>` : '';
  $('tiles').innerHTML = [
    ['上漲家數', `<span class="up">${f(b.up, 0)}</span>`, `漲停 ${b.upLimit}`, today],
    ['下跌家數', `<span class="down">${f(b.down, 0)}</span>`, `跌停 ${b.downLimit}`, today],
    ['三大法人', i ? col(i.total / E, 1, ' 億') : '—', i ? `外資 ${sg(i.foreign / E, 1)}` : '尚未公布', id],
    ['融資增減', g ? col((g.finAmt - g.finAmtPrev) / 1e5, 1, ' 億') : '—', g ? `餘額 ${f(g.finAmt / 1e5, 0)} 億` : '尚未公布', gd],
    ['台指期', front ? `<span class="${cl(front[2])}">${f(front[1], 0)}</span>` : '—', front ? `${sg(front[2], 0)} 點` : '尚未取得', td],
    ['P/C 未平倉比', pc ? f(pc.oi, 1) + '%' : '—', pc ? `成交量比 ${f(pc.vol, 1)}%` : '尚未取得', pd],
  ].map(r => `<div class="tile"><span>${r[0]}${on(r[3])}</span><b>${r[1]}</b><small class="mute">${r[2]}</small></div>`).join('');
}

function institutions() {
  withDay(d => d.inst, [headOf('t-inst')], () => drawInst(upTo(site.trend || []).slice(-TREND)));
  flows('foreign', 0); flows('trust', 1);
}
function drawInst(tr) {
  const v = k => tr.map(x => x.inst ? (k === 'dealer' ? x.inst.dealerSelf + x.inst.dealerHedge : x.inst[k]) / E : null);
  plot('c-inst', tr.map(x => x.date), [['外資', 'teal', 'foreign'], ['投信', 'amber', 'trust'], ['自營商', 'pink', 'dealer']].map(k => ({ name: k[0], color: `var(--${k[1]})`, v: v(k[2]), digits: 1, unit: ' 億' })), { bars: true });
  const sum = (k, n) => { const a = v(k).slice(-n); return a.length === n && a.every(ok) ? a.reduce((x, y) => x + y, 0) : null; };
  $('t-inst').innerHTML = table([md(cur.date), '外資', '投信', '自營商', '合計'], [1, 5].map(n => [`近 ${n} 日`, ...['foreign', 'trust', 'dealer', 'total'].map(k => col(sum(k, n), 1))]));
}
const flows = (who, j) => withDay(d => d.flow, [headOf('t-' + who)], () => drawFlows(who, j));
function drawFlows(who, j) {
  const T = [['buy', '當日買超'], ['sell', '當日賣超'], ['buy10', '10日買超'], ['sell10', '10日賣超']], t = flowTab[who];
  $('b-' + who).innerHTML = T.map(x => `<button data-w="${who}" data-t="${x[0]}" aria-pressed="${x[0] === t}">${x[1]}</button>`).join('');
  const src = t.endsWith('10') ? cur.flow10 : cur.flow, dir = t.startsWith('buy') ? 1 : -1;
  if (!src) { $('t-' + who).innerHTML = NONE; return; }
  const by = new Map(stocks.map(s => [s.code, s]));
  const r = Object.entries(src).filter(x => x[1][j] * dir > 0 && by.has(x[0])).sort((a, b) => (b[1][j] - a[1][j]) * dir).slice(0, 8);
  $('t-' + who).innerHTML = table(['', '股票', '收盤', '當日', '累計10日'], r.map(([c], n) => [n + 1, `<button class="link" data-c="${esc(c)}">${esc(by.get(c).name)}</button>`, f(by.get(c).c), col((cur.flow?.[c]?.[j] ?? 0) / 1000), cur.flow10 ? col((cur.flow10[c]?.[j] ?? 0) / 1000) : '—']), 'fix');
}

function margins(tr) {
  withDay(d => d.margin, [headOf('t-mg'), headOf('t-mx')], () => drawMargins(tr));
  withDay(d => d.margin?.stats, [headOf('t-ms')], () => creditTable('ms', cur.margin?.stats));
  withDay(d => d.marginOtc, [headOf('t-mo')], () => creditTable('mo', cur.marginOtc?.stats));
  drawEtf(); drawActive(); marginTop('tse'); marginTop('otc');
}
function drawMargins(tr) {
  const d = tr.map(x => x.date), rows = (name, now, was, digits) => [name, f(now, digits), col(diff(now, was), digits), col(was ? (now / was - 1) * 100 : null, 2, '%')], head = [md(cur.date), '今日', '增減', '增減率'];
  plot('c-mg', d, [{ name: '融券張數', color: 'var(--blue)', v: tr.map(x => x.margin?.shortLots) }, { name: '融資億元', color: 'var(--up)', right: true, digits: 2, v: tr.map(x => ok(x.margin?.finAmt) ? x.margin.finAmt / 1e5 : null) }]);
  const g = cur.margin, x = g?.exEtf;
  $('t-mg').innerHTML = g ? table(head, [rows('融資（億元）', g.finAmt / 1e5, g.finAmtPrev / 1e5, 2), rows('融資（張）', g.finLots, g.finLotsPrev, 0), rows('融券（張）', g.shortLots, g.shortLotsPrev, 0)]) : NONE;
  plot('c-mx', d, [{ name: '融券張數', color: 'var(--blue)', v: tr.map(x => x.margin?.exEtf?.shortLots) }, { name: '融資張數', color: 'var(--up)', right: true, v: tr.map(x => x.margin?.exEtf?.finLots) }]);
  $('t-mx').innerHTML = x ? table(head, [rows('融資（張）', x.finLots, x.finLotsPrev, 0), rows('融券（張）', x.shortLots, x.shortLotsPrev, 0), ['券資比', f(x.shortLots / x.finLots * 100) + '%', col((x.shortLots / x.finLots - x.shortLotsPrev / x.finLotsPrev) * 100, 2, '%'), '']]) : '';
}
// 信用交易統計。每列是 [買進, 賣出, 償還, 前日餘額, 今日餘額]，依序是融資（張）、融券（張）、融資金額（仟元，顯示成億元；上櫃沒有）
const CREDIT = ['融資（張）', '融券（張）', '融資（億元）'];
function creditTable(id, rows) {
  const word = (name, v, digits, unit) => `<span class="${cl(v)}">${name}${v < 0 ? '減' : '增'} <span class="big">${f(Math.abs(v), digits)}</span> ${unit}</span>`, gap = r => r[4] - r[3];
  $(id).innerHTML = rows ? (rows[2] ? word('資', gap(rows[2]) / 1e5, 2, '億') : word('資', gap(rows[0]), 0, '張')) + word('券', gap(rows[1]), 0, '張') : '';
  // 手機放不下 7 欄，改成直的（.upright），兩種都畫，由 CSS 決定顯示哪一個
  const head = ['', '買進', '賣出', '償還', '前日餘額', '今日餘額', '增減'], body = (rows || []).map((r, i) => [CREDIT[i], ...r.map(v => i === 2 ? f(v / 1e5) : f(v, 0)), i === 2 ? col(gap(r) / 1e5, 2) : col(gap(r))]);
  $('t-' + id).innerHTML = rows ? `<div class="flat">${table(head, body)}</div><div class="upright">${table(['', ...body.map(r => r[0])], head.slice(1).map((h, j) => [h, ...body.map(r => r[j + 1])]))}</div>` : id === 'mo' ? '<p class="note">上櫃資料從第一次更新後開始累積，之前的日期沒有。</p>' : NONE;
}
// 每檔的資券增減。r 是 [融資今日, 融資前日, 融券今日, 融券前日]，foreign 是外資買賣超股數。
// 手機放不下 6 欄，餘額改放在增減下方（.under）
const mgHead = ['股票', '融資增減', '融資餘額', '融券增減', '融券餘額', '外資買賣超'];
const mgRow = (code, name, r, foreign) => [stocks.some(s => s.code === code) ? `<button class="link" data-c="${esc(code)}">${esc(name)}<small>${esc(code)}</small></button>` : `<span class="nl">${esc(name)}<small>${esc(code)}</small></span>`,
  ...(r ? [0, 2].flatMap(k => [`${col(diff(r[k], r[k + 1]))}<small class="under">${f(r[k], 0)}</small>`, f(r[k], 0)]) : ['—', '—', '—', '—']), ok(foreign) ? col(Math.round(foreign / 1000)) : '—'];
// 前十大只排個股，不含 ETF
const mgTab = { tse: 0, otc: 0 };   // 0 依融資增加排，2 依融券增加排
function marginTop(who) {
  const otc = who === 'otc', j = mgTab[who];
  withDay(d => otc ? d.marginOtc : d.margin?.stocks, [headOf('t-top-' + who)], () => {
    const own = (otc ? cur.marginOtc : cur.margin)?.stocks, by = new Map(stocks.map(s => [s.code, s.name])), up = c => diff(own[c][j], own[c][j + 1]);
    $('b-top-' + who).innerHTML = [[0, '融資增加'], [2, '融券增加']].map(t => `<button data-top="${who}" data-j="${t[0]}" aria-pressed="${t[0] === j}">${t[1]}</button>`).join('');
    if (!own) { $('t-top-' + who).innerHTML = otc ? '<p class="note">上櫃資料從 12/24 開始累積，之前的日期沒有。</p>' : NONE; return; }
    const r = Object.keys(own).filter(c => /^[1-9]\d{3}$/.test(c) && up(c) > 0).sort((a, b) => up(b) - up(a)).slice(0, PAGE);
    $('t-top-' + who).innerHTML = r.length ? table(mgHead, r.map(c => mgRow(c, own[c][4] || by.get(c) || '', own[c], otc ? cur.flowOtc?.[c] : cur.flow && (cur.flow[c]?.[0] ?? 0)))) : '<p class="note">這一天沒有增加的股票。</p>';
  });
}

/* ---------- ETF 累積趨勢 ---------- */
// 每天的增減畫圓柱（左軸），從期間第一天累加畫折線（右軸）。兩軸的 0 對齊在同一條線上
function barLine(id, dates, bar, line, tip) {
  if (bar.filter(ok).length < 2) return empty(id);
  mount(id, (svg, box, W, H) => {
    const L = 48, R = 52, T = 10, B = 22, n = dates.length, band = (W - L - R) / n, X = i => L + band * (i + .5), high = H - T - B;
    const a = scale(bar, true), b = scale(line, true), low = x => -x.lo / (x.hi - x.lo), z = (low(a) + low(b)) / 2;
    const fit = x => {
      const step = x.ticks[1] - x.ticks[0], size = Math.max(x.lo < 0 ? -x.lo / z : 0, x.hi > 0 ? x.hi / (1 - z) : 0), lo = -z * size, hi = lo + size, ticks = [];
      for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-6; k++) ticks.push(+(k * step).toPrecision(12));
      return { lo, hi, ticks, Y: v => T + (hi - v) / size * high };
    };
    const l = fit(a), q = fit(b), every = Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 64)));
    let s = l.ticks.map(t => `<path d="M${L},${l.Y(t).toFixed(1)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${(l.Y(t) + 4).toFixed(1)}" text-anchor="end">${short(t)}</text>`).join('');
    s += q.ticks.map(t => `<text x="${W - R + 6}" y="${(q.Y(t) + 4).toFixed(1)}">${short(t)}</text>`).join('');
    dates.forEach((d, i) => { if ((n - 1 - i) % every === 0) s += `<text x="${X(i).toFixed(1)}" y="${H - 5}" text-anchor="middle">${md(d)}</text>`; });
    for (const [up, color] of [[1, '--up'], [-1, '--down']]) s += `<path d="${bar.map((v, i) => ok(v) && v * up > 0 ? `M${X(i).toFixed(1)},${l.Y(0).toFixed(1)}V${l.Y(v).toFixed(1)}` : '').join('')}" stroke="var(${color})" opacity=".55" stroke-width="${Math.min(16, band * .68).toFixed(2)}"/>`;
    s += `<path d="M${L},${l.Y(0).toFixed(1)}H${W - R}" stroke="var(--mute)"/><path d="M${line.map((v, i) => `${X(i).toFixed(1)},${q.Y(v).toFixed(1)}`).join('L')}" fill="none" stroke="var(--blue)" stroke-width="2.2" stroke-linejoin="round"/>`;
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, box, L, band, n, X(0), W, i => `${slash(dates[i])}<br>${tip(i)}`);
  });
  $(id).insertAdjacentHTML('beforeend', '<div class="leg"><span><span class="dot" style="background:var(--up)"></span>當日增加</span><span><span class="dot" style="background:var(--down)"></span>當日減少</span><span><span class="dot" style="background:var(--blue)"></span>累積（右）</span></div>');
}
let etf = null, etfPick = 0, etfN = 20;
// 一個項目的每日增減。j 是 0 外資買賣超、1 融資增減；同一項有多檔時張數相加
function etfSeries(item, j) {
  const sum = i => { const v = item.codes.map(c => etf.stocks[c]?.[j][i]).filter(ok); return v.length ? v.reduce((a, b) => a + b, 0) : null; };
  const raw = etf.dates.map((_, i) => sum(i)), day = j ? raw.map((v, i) => i ? diff(v, raw[i - 1]) : null) : raw;
  let end = etf.dates.length - 1;
  while (end >= 0 && (etf.dates[end] > cur.date || !ok(day[end]))) end--;
  const from = Math.max(1, end - etfN + 1), dates = etf.dates.slice(from, end + 1), bar = day.slice(from, end + 1);
  let t = 0;
  return { dates, bar, line: bar.map(v => t += v || 0), have: raw.slice(from, end + 1), last: bar.at(-1), total: t, now: raw[end] };
}
function drawEtf() {
  const card = $('etf-s').closest('.card');
  card.hidden = !etf?.items.length;
  if (card.hidden) return;
  const cap = Object.fromEntries((etf.top || []).map((t, i) => [t[0], [i + 1, t[2]]])), label = x => x.codes.length > 1 ? x.name : `${x.name}（${x.codes[0]}）`;
  etfPick = Math.min(etfPick, etf.items.length - 1);
  $('etf-s').innerHTML = etf.items.map((x, i) => `<option value="${i}">${esc(label(x))}</option>`).join(''); $('etf-s').value = etfPick;
  $('p-etf').innerHTML = [5, 20, 60].map(n => `<button data-etfn="${n}" aria-pressed="${n === etfN}">${n}日</button>`).join('');
  const item = etf.items[etfPick];
  [['ef', '外資買賣超'], ['em', '融資增減']].forEach(([id, name], j) => {
    const s = etfSeries(item, j), h = $('h-' + id);
    mark(h, s.dates.at(-1));
    $(id).innerHTML = s.dates.length ? `<span>近 ${s.dates.length} 日累積 <span class="big ${cl(s.total)}">${sg(s.total, 0)}</span> 張</span><span class="r">當日 ${col(s.last)}${j ? `　餘額 ${f(s.now, 0)}` : ''}</span>` : '';
    barLine('c-' + id, s.dates, s.bar, s.line, i => `${name} ${ok(s.bar[i]) ? sg(s.bar[i], 0) : '—'} 張<br>累積 ${sg(s.line[i], 0)} 張${j && ok(s.have[i]) ? `<br>融資餘額 ${f(s.have[i], 0)} 張` : ''}`);
  });
  $('t-etf').innerHTML = table(['ETF', '外資當日', `外資 ${etfN} 日`, '融資當日', `融資 ${etfN} 日`, '融資餘額'], etf.items.map((x, i) => {
    const a = etfSeries(x, 0), b = etfSeries(x, 1), size = x.codes.map(c => cap[c]).filter(Boolean);
    return [`<button class="link" data-etf="${i}" aria-pressed="${i === etfPick}">${esc(x.name)}<small>${x.codes.map(esc).join('＋')}${size.length === 1 && x.codes.length === 1 ? `<span class="cap">　主動式第 ${size[0][0]}，${f(size[0][1], 0)} 億</span>` : ''}</small></button>`, col(a.last), col(a.dates.length ? a.total : null), col(b.last), col(b.dates.length ? b.total : null), f(b.now, 0)];
  }));
}

// 主動式 ETF 每日買賣：前後兩天的持股相減。rows 是 [代號, 名稱, 增減股數, 目前股數, 權重%, 估計金額]
let active = null, actPick = 0;
function drawActive() {
  const card = $('t-act').closest('.card'), list = (active?.show || []).filter(c => active.etfs[c]);
  card.hidden = !list.length;
  if (card.hidden) return;
  actPick = Math.min(actPick, list.length - 1);
  $('b-act').innerHTML = list.map((c, i) => `<button data-act="${i}" aria-pressed="${i === actPick}">${esc(active.etfs[c].name.replace(/^主動/, ''))}<small>${esc(c)}</small></button>`).join('');
  const e = active.etfs[list[actPick]], x = e.days.findLast(d => d.date <= cur.date), sum = s => x.rows.reduce((a, r) => r[2] * s > 0 ? a + Math.abs(r[5]) : a, 0) / E;
  mark(headOf('t-act'), x?.date);
  $('act').innerHTML = $('act-n').innerHTML = '';
  if (!x) { $('t-act').innerHTML = `<p class="note">${!e.issuer ? '這家投信的持股資料還沒有支援。' : e.last && e.last.date <= cur.date ? `${md(e.last.date)} 是第一份持股，要再過一個交易日才能比較出買賣。` : e.days.length ? '這一天還沒有開始記錄。' : '尚未取得持股資料，下次更新會補上。'}</p>`; return; }
  const buy = sum(1), sell = sum(-1), tw = c => /^\d{4,6}[A-Z]?$/.test(c), n = (v, c, s) => tw(c) ? (s ? sg : f)(v / 1000, v % 1000 ? 1 : 0) : (s ? sg : f)(v, 0) + ' 股';
  const side = s => { const r = x.rows.filter(r => r[2] * s > 0); return `<div><h4>${s > 0 ? '買進' : '賣出'} ${r.length} 檔</h4>` + (r.length ? table(['股票', '增減（張）', '約（億）', '持有（張）', '權重'], r.map(([c, name, d, now, w, amt]) => {
    const tag = !now ? '出清' : now === d ? '新增' : '';
    return [`${stocks.some(k => k.code === c) ? `<button class="link" data-c="${esc(c)}">${esc(name)}<small>${esc(c)}</small></button>` : `<span class="nl">${esc(name)}<small>${esc(c)}</small></span>`}${tag ? `<em class="tag ${cl(d)}">${tag}</em>` : ''}`, `<span class="${cl(d)}">${n(d, c, true)}</span>`, f(Math.abs(amt) / E, 2), now ? n(now, c) : '0', now ? f(w, 2) + '%' : '—'];
  })) : `<p class="note">沒有${s > 0 ? '買進' : '賣出'}任何股票。</p>`) + '</div>'; };
  const u = x.unitsWas ? (x.units / x.unitsWas - 1) * 100 : null;
  $('act').innerHTML = `<span>買進約 <b class="up">${f(buy, 1)}</b> 億</span><span>賣出約 <b class="down">${f(sell, 1)}</b> 億</span><span>買超 <b class="${cl(buy - sell)}">${sg(buy - sell, 1)}</b> 億</span><span class="r mute">共持有 ${x.n} 檔　發行單位 ${sg(u, 2)}%</span>`;
  $('t-act').innerHTML = side(1) + side(-1);
  const days = site.market.map(m => m[0]), gap = days.indexOf(x.date) - days.indexOf(x.from);
  $('act-n').textContent = (gap > 1 ? `這是 ${md(x.from)} 到 ${md(x.date)} 共 ${gap} 個交易日的合計。` : '') + '增減是前後兩天公布的持股相減，金額用收盤價估算，不是實際成交價。投資人申購或贖回 ETF、股票配股或分割也會讓股數改變。不含期貨與選擇權。';
}

/* ---------- 題材資金流向 ---------- */
const TH_N = [[1, '當日'], [3, '近 3 日'], [5, '近 5 日'], [10, '近 10 日']], TH_W = [['all', '三大法人'], ['f', '外資'], ['t', '投信'], ['d', '自營商']],
  TH_D = [['self', '自行買賣'], ['hedge', '避險'], ['both', '合計']], TH_ROW = { all: [0, 1, 3, 4], f: [0], t: [1], self: [3], hedge: [4], both: [3, 4] };   // themes.json 的欄位
let themeData = null, thN = 1, thW = 'all', thD = 'self', thPick = null;
const themes = () => withDay(d => d.flow, [$('theme').querySelector('h2')], drawThemes);
function drawThemes() {
  const btn = (list, key, on) => list.map(x => `<button data-${key}="${x[0]}" aria-pressed="${x[0] === on}">${x[1]}</button>`).join('');
  $('th-n').innerHTML = btn(TH_N, 'n', thN); $('th-w').innerHTML = btn(TH_W, 'who', thW); $('th-d').innerHTML = thW === 'd' ? btn(TH_D, 'dealer', thD) : '';
  const T = themeData, at = T ? T.dates.indexOf(cur.date) : -1;
  $('th-h').textContent = $('th-u').textContent = $('th-note').textContent = $('th-stocks').innerHTML = '';
  if (at < 0) { $('th-list').innerHTML = T ? '<p class="note">這一天沒有題材資料，請選較近的日期。</p>' : NONE; return; }
  const by = new Map(stocks.map(s => [s.code, s])), who = TH_ROW[thW === 'd' ? thD : thW];
  // 期間內任何一天缺資料就不顯示，避免金額少算
  const net = (code, end = at) => {
    if (end + 1 < thN) return null;
    let sum = 0;
    for (let i = end + 1 - thN; i <= end; i++) for (const j of who) {
      const v = T.stocks[code]?.[j][i];
      if (ok(v)) sum += v; else if (ok(T.stocks[code]?.[2][i])) return null;
    }
    return sum / 1e4;
  };
  const total = a => a.length && a.every(ok) ? a.reduce((x, y) => x + y, 0) : null, was = at - thN, before = thN === 1 ? '前日' : `前 ${thN} 日`;
  const share = (codes, i) => i < 0 ? null : codes.reduce((a, c) => a + (T.stocks[c]?.[2][i] || 0), 0) / T.market[i] * 100;
  const list = T.themes.map(t => {
    const codes = t.codes.filter(c => T.stocks[c]), sum = total(codes.map(c => net(c))), prev = total(codes.map(c => net(c, was))), up = codes.map(c => by.get(c)?.p).filter(ok);
    const old = at >= 5 ? [1, 2, 3, 4, 5].reduce((a, k) => a + share(codes, at - k), 0) / 5 : null, now = share(codes, at);
    return { name: t.name, codes, net: sum, prev, gap: diff(sum, prev), p: up.length ? up.reduce((a, b) => a + b, 0) / up.length : null, share: now, more: ok(old) ? Math.round((now - old) * 10) / 10 || 0 : null };
  }).filter(t => t.codes.length).sort((a, b) => (b.net ?? -1e9) - (a.net ?? -1e9));
  if (!list.length) { $('th-list').innerHTML = NONE; return; }
  if (!list.some(t => t.name === thPick)) thPick = list[0].name;
  const most = Math.max(...list.map(t => Math.abs(t.net || 0)), 1e-9);
  const bar = v => {
    if (!ok(v)) return `<span class="fl"><em style="left:54%">${at + 1 < thN ? '天數不足' : '尚未公布'}</em></span>`;
    const side = v < 0 ? 'right' : 'left', w = `(50% - 60px)*${(Math.abs(v) / most).toFixed(4)}`;
    return `<span class="fl"><i style="${side}:50%;width:calc(${w});background:var(--${v < 0 ? 'down' : 'up'})"></i><em class="${cl(v)}" style="${side}:calc(50% + ${w} + 5px)">${sg(v, 1)}</em></span>`;
  };
  $('th-list').innerHTML = list.map(t => `<button class="th" data-th="${esc(t.name)}" aria-pressed="${t.name === thPick}"><span>${esc(t.name)}</span>${bar(t.net)}<span>${col(t.prev, 1)}</span><span>${col(t.gap, 1)}</span><span>${col(t.p, 2, '%')}</span><span>${f(t.share, 1)}%<small>${sg(t.more, 1)}</small></span></button>`).join('');
  const label = TH_N.find(x => x[0] === thN)[1];
  $('th-note').innerHTML = `金額 = 買賣超股數 × 當日收盤價，為估算值。${thW === 'all' ? '三大法人 = 外資 + 投信 + 自營商（自行買賣與避險）。' : thW === 'd' ? '避險是券商因發行權證等商品而調節部位，不代表看多或看空。' : ''}${thN === 1 ? '較前日 = 當日買賣超 − 前一個交易日買賣超' : `較${before} = ${label}買賣超 − 再往前 ${thN} 個交易日的買賣超`}，正數代表資金轉強。<span class="xs">漲跌為當日成分股平均。成交比重為當日占大盤成交值，小字是與前 5 日平均的差距。</span>同一檔股票可能屬於多個題材，金額不能相加。`;
  $('th-prev').textContent = before; $('th-gap').textContent = '較' + before;
  const pick = list.find(t => t.name === thPick);
  $('th-h').textContent = pick.name; mark($('th-h'), cur.date); $('th-u').textContent = `億元，${label}，${TH_W.find(x => x[0] === thW)[1]}${thW === 'd' ? `（${TH_D.find(x => x[0] === thD)[1]}）` : ''}`;
  const rows = pick.codes.map(c => ({ c, s: by.get(c), net: net(c), gap: diff(net(c), net(c, was)) })).filter(r => r.s).sort((a, b) => (b.net ?? -1e9) - (a.net ?? -1e9));
  $('th-stocks').innerHTML = table(['股票', '收盤', '漲跌幅', '買賣超', '較' + before], rows.map(r => [`<button class="link" data-c="${esc(r.c)}">${esc(r.s.name)}<small>${esc(r.c)}</small></button>`, f(r.s.c), col(r.s.p, 2, '%'), col(r.net, 1), col(r.gap, 1)]));
}

/* ---------- 大戶持股（每週） ---------- */
const HO_M = [['up', '增加最多'], ['run', '連續增加'], ['most', '4 週裡有 3 週增加']];
const HO_T = [[0, '400 張以上'], [1, '1000 張以上']];   // 每週檔案的欄位：0 是 400 張以上，1 是 1000 張以上，2 是 10 張以下，3 是股東人數
let holdS = { dates: [], s: {} }, hoT = 0, hoN = 1, hoW = '', hoRun = 0, hoMode = 'up';   // hoN：看近幾週的增減。hoW：選了哪一週，空白是最新一週
const holdFiles = new Map();
const holdWeek = async d => {
  if (!d) return null;
  if (!holdFiles.has(d)) holdFiles.set(d, await getJSON(`data/holders/${d}.json`).catch(() => null));
  return holdFiles.get(d);
};
const hoName = s => `<button class="link" data-c="${esc(s.code)}">${esc(s.name)}<small>${esc(s.code)}</small></button>`;
async function holders() {
  const day = cur.date, run = ++hoRun, all = holdS.dates.filter(d => d <= day), pick = all.includes(hoW) ? hoW : all.at(-1), i = all.indexOf(pick);
  const before = all[i - hoN], [now, old] = await Promise.all([holdWeek(pick), holdWeek(before)]);
  if (run !== hoRun) return;
  $('ho-w').innerHTML = all.slice(1).reverse().map((d, k) => `<option value="${d}"${d === pick ? ' selected' : ''}>${slash(d)}${k ? '' : '（最新）'}</option>`).join('');
  $('ho-w').hidden = all.length < 2;
  $('ho-n').hidden = all.length < 2 || hoMode !== 'up';   // 看近幾週只用在增加最多
  $('ho-m').innerHTML = HO_M.map(([k, t]) => `<button data-m="${k}" aria-pressed="${k === hoMode}">${t}</button>`).join('');
  $('ho-t').innerHTML = HO_T.map(x => `<button data-t="${x[0]}" aria-pressed="${x[0] === hoT}">${x[1]}</button>`).join('');
  mark(headOf('ho-up'), now ? pick : null, true);
  $('ho-d').textContent = hoMode === 'up' && now && old ? `${slash(pick)}，與 ${slash(before)} 比較` : '';
  $('ho-note').textContent = '';
  if (i < 0) { $('ho-up').innerHTML = holdS.dates.length ? `<p class="note">大戶持股從 ${slash(holdS.dates[0])} 開始累積，請選之後的日期。</p>` : NONE; return; }
  const least = +$('ho-v').value;   // 成交量濾網（張），用目前顯示那天的成交量
  const list = stocks.filter(s => !s.etf && s.vol > least && holdS.s[s.code]), at = (s, k) => holdS.s[s.code][hoT][k], gap = (s, k, n = 1) => diff(at(s, k), at(s, k - n));
  const only = least ? `只列 ${md(day)} 成交量超過 ${f(least, 0)} 張的股票。` : '', pt = (v, n = 2) => ok(v) ? col(v, n) : '—';

  if (hoMode === 'up') {
    if (!now || !old) $('ho-up').innerHTML = `<p class="note">${i < hoN ? `${slash(pick)} 之前的資料不到 ${hoN} 週，請選較近的週次。` : '大戶持股讀取失敗，請重新整理。'}</p>`;
    else {
      const r = list.filter(s => gap(s, i, hoN) > 0).sort((a, b) => gap(b, i, hoN) - gap(a, i, hoN)).slice(0, PAGE), past = [0, 1, 2, 3].filter(k => k < i && (k || hoN > 1));
      $('ho-up').innerHTML = r.length ? table(['股票', '大戶', hoN > 1 ? `近 ${hoN} 週` : '週增減', ...past.map(k => md(all[i - k])), '散戶增減', '人數增減'],
        r.map(s => [hoName(s), f(at(s, i)) + '%', `<b>${pt(gap(s, i, hoN))}</b>`, ...past.map(k => pt(gap(s, i - k))), ...[2, 3].map(j => pt(diff(now[s.code]?.[j], old[s.code]?.[j]), j === 2 ? 2 : 0))]))
        : `<p class="note">沒有${least ? '符合條件的' : ''}股票大戶持股增加。</p>`;
      $('ho-note').textContent = `${only}${past.length ? '日期欄位是那一週的大戶增減。' : ''}${hoN > 1 ? `散戶與人數也是近 ${hoN} 週的增減。` : ''}增減單位是百分點。大戶包含外資、基金與公司派；散戶指持股 10 張以下；人數是全部股東人數。現金增資或減資也會讓比例變動。`;
    }
    return;
  }
  if (hoMode === 'most') {   // 最近 4 週至少 3 週增加，比 4 週合計
    const last = [0, 1, 2, 3], ups = s => last.filter(k => gap(s, i - k) > 0).length;
    const r = i < 4 ? [] : list.map(s => [s, ups(s)]).filter(x => x[1] > 2 && gap(x[0], i, 4) > 0).sort((a, b) => gap(b[0], i, 4) - gap(a[0], i, 4)).slice(0, PAGE * 2);
    $('ho-up').innerHTML = r.length ? table(['股票', '增加週數', '近 4 週', ...last.map(k => md(all[i - k])), '大戶'], r.map(([s, n]) => [hoName(s), `<em class="tag ${n === 4 ? 'up' : 'mute'}">${n === 4 ? '4 週全增' : '3 週增'}</em>`, `<b>${pt(gap(s, i, 4))}</b>`, ...last.map(k => pt(gap(s, i - k))), f(at(s, i)) + '%']))
      : `<p class="note">${i < 4 ? `${slash(pick)} 之前的資料不到 4 週，請選較近的週次。` : `沒有${least ? '符合條件的' : ''}股票在 4 週裡有 3 週增加。`}</p>`;
    $('ho-note').textContent = r.length ? `${only}最近 4 週裡至少有 3 週增加，照 4 週合計的增加幅度排序。日期欄位是那一週的大戶增減，單位是百分點。` : '';
    return;
  }

  // 大戶連續增加：從選的那一週往前數，週數多的在前面，一樣多的比累計增加
  const weeks = s => { let n = 0; while (gap(s, i - n) > 0) n++; return n; };
  const runs = list.map(s => [s, weeks(s)]).filter(x => x[1] > 1).sort((a, b) => b[1] - a[1] || gap(b[0], i, b[1]) - gap(a[0], i, a[1])).slice(0, PAGE * 2);
  $('ho-up').innerHTML = runs.length ? table(['股票', '連續增加', '累計增加', '本週增減', '大戶', '起算'], runs.map(([s, n]) => [hoName(s), `<b>${n} 週</b>${n === i ? ' 以上' : ''}`, pt(gap(s, i, n)), pt(gap(s, i)), f(at(s, i)) + '%', slash(all[i - n])])) : `<p class="note">沒有${least ? '符合條件的' : ''}股票連續增加 2 週以上。</p>`;
  $('ho-note').textContent = runs.length ? `${only}大戶持股比例每週都比前一週高才算連續，只要有一週持平或減少就重新計算。每週只增加一點點也會算，所以請一起看累計增加多少。起算日是開始增加前的那一週，資料最早到 ${slash(holdS.dates[0])}。` : '';
}

function toStock(r) {
  const [code, name, vol, val, o, h, l, c, g, pe] = r;
  return { code, name, vol: vol / 1000, val: val / E, o, h, l, c, g, pe, p: ok(c) && ok(g) && c - g > 0 ? g / (c - g) * 100 : null, etf: !/^[1-9]\d{3}/.test(code) };
}
const TABS = [['value', '成交值'], ['gain', '漲幅'], ['loss', '跌幅'], ['vol', '成交量'], ['fav', '自選股']];
// 當日開高低收。左右兩端是跌停與漲停（±10%），中間直線是昨收
function dayBar(s) {
  if (![s.o, s.h, s.l, s.c, s.g].every(ok)) return '—';
  const W = 116, base = s.c - s.g, X = v => W / 2 + Math.max(-1, Math.min(1, (v / base - 1) / .1)) * (W / 2 - 3), a = X(Math.min(s.o, s.c)), b = X(Math.max(s.o, s.c));
  const c = s.c > s.o ? 'var(--up)' : s.c < s.o ? 'var(--down)' : 'var(--mute)';
  return `<svg width="${W}" height="26" role="img" aria-label="開 ${f(s.o)} 高 ${f(s.h)} 低 ${f(s.l)} 收 ${f(s.c)}"><title>開 ${f(s.o)}　高 ${f(s.h)}　低 ${f(s.l)}　收 ${f(s.c)}</title><path d="M3,13H${W - 3}" stroke="var(--line)"/><path d="M${W / 2},3V23" stroke="var(--mute)"/><path d="M${X(s.l).toFixed(1)},13H${X(s.h).toFixed(1)}" stroke="${c}" stroke-width="2"/><rect x="${a.toFixed(1)}" y="7" width="${Math.max(2, b - a).toFixed(1)}" height="12" fill="${c}"/></svg>`;
}
// 當日走勢連到 Yahoo 股市，上市股票代號後面加 .TW
const yahoo = code => `<a href="https://tw.stock.yahoo.com/quote/${encodeURIComponent(code)}.TW" target="_blank" rel="noopener">Yahoo 股市 ↗</a>`;
function rank() {
  const k = q.trim().toLowerCase();
  mark($('rank').querySelector('h2'), cur.date);
  $('tabs').innerHTML = TABS.map(t => `<button data-t="${t[0]}" aria-pressed="${t[0] === tab}">${t[1]}</button>`).join('');
  let r = stocks.slice();
  // 搜尋與自選股不受類型篩選影響
  if (k) r = r.filter(s => s.code.toLowerCase().includes(k) || s.name.toLowerCase().includes(k));
  else if (tab === 'fav') r = r.filter(s => fav.has(s.code));
  else {
    if (kind !== 'all') r = r.filter(s => s.etf === (kind === 'etf'));
    if (tab === 'gain') r = r.filter(s => s.p > 0);
    if (tab === 'loss') r = r.filter(s => s.p < 0);
  }
  r.sort({ gain: (a, b) => b.p - a.p, loss: (a, b) => a.p - b.p, vol: (a, b) => b.vol - a.vol }[tab] || ((a, b) => b.val - a.val));
  $('rows').innerHTML = r.slice(0, k || tab === 'fav' ? 50 : PAGE).map(s => {
    const c = cl(s.p), e = esc(s.code), on = fav.has(s.code), lim = !s.etf && Math.abs(s.p) >= 9.7 && Math.abs(s.p) <= 10.05;
    return `<tr><td class="name"><button class="st" data-f="${e}" aria-pressed="${on}" aria-label="自選 ${esc(s.name)}">${on ? '★' : '☆'}</button><button class="link" data-c="${e}">${esc(s.name)}<small>${e}</small></button></td>`
      + `<td class="${c}">${f(s.c)}</td><td class="${c}">${sg(s.g)}</td><td class="${c}"><span class="${lim ? 'lim ' + c : ''}">${ok(s.p) ? sg(s.p) + '%' : '—'}</span></td><td>${f(s.val, s.val < 1 ? 2 : 1)}</td><td>${f(s.vol, 0)}</td><td class="g">${dayBar(s)}</td><td class="g">${yahoo(s.code)}</td></tr>`;
  }).join('') || `<tr><td colspan="8" class="mute">${k ? '找不到這檔股票。這裡只收上市股票與 ETF，不含上櫃。' : tab === 'fav' ? '還沒有自選股。點股票左邊的星號加入，會記在這個瀏覽器。' : '沒有符合的股票。'}</td></tr>`;
}

/* ---------- 成交量突然增加 ---------- */
let volS = { dates: [], s: {} }, suN = 5;   // suN：和前幾個交易日的平均比
// 某一天的外資（j=0）或投信（j=1）買賣超股數。上櫃的投信只存不是 0 的
const netOf = (day, s, j) => !s.otc ? day.flow?.[s.code]?.[j] : !ok(day.flowOtc?.[s.code]) ? null : j ? day.trustOtc && (day.trustOtc[s.code] ?? 0) : day.flowOtc[s.code];
function surge() {
  const i = volS.dates.indexOf(cur.date), least = +$('su-v').value, way = +$('su-p').value, where = $('su-m').value, N = suN;
  mark(headOf('su'), i < 0 ? null : cur.date);
  $('su-n').innerHTML = [5, 20].map(n => `<button data-n="${n}" aria-pressed="${n === N}">和前 ${n} 日平均比</button>`).join('');
  $('su-d').textContent = $('su-note').textContent = '';
  if (i < N) { $('su').innerHTML = volS.dates.length ? `<p class="note">${slash(cur.date)} 之前的成交量資料不到 ${N} 個交易日，請選較近的日期。</p>` : NONE; return; }
  const all = [], late = where !== 'tw' && !otcs.length;   // late：上櫃這一天還沒公布
  for (const s of [...where === 'otc' ? [] : stocks, ...where === 'tw' ? [] : otcs]) {
    const past = volS.s[s.code]?.slice(i - N, i);
    if (!past || !past.every(ok) || past.filter(v => !v).length > N / 5 || !(s.vol > least) || (way && !(s.p * way > 0))) continue;   // 剛上市或停牌很多天的不算
    const avg = past.reduce((a, b) => a + b, 0) / N;
    if (avg && s.vol / avg >= 2) all.push({ s, avg, x: s.vol / avg, was: past.at(-1) });
  }
  const r = all.sort((a, b) => b.x - a.x).slice(0, PAGE * 2), lots = (s, j) => { const v = netOf(cur, s, j); return ok(v) ? col(v / 1000) : '—'; };
  $('su-d').textContent = `2 倍以上共 ${all.length} 檔${all.length > r.length ? `，列出前 ${r.length} 檔` : ''}`;
  $('su').innerHTML = r.length ? table(['股票', '倍數', '漲跌幅', '成交量', `前 ${N} 日平均`, '前一日', '收盤', '外資', '投信'], r.map(({ s, avg, x, was }) => [hoName(s) + (s.otc ? ' <em class="tag mute">櫃</em>' : ''), `<b>${f(x, 1)} 倍</b>`, ok(s.p) ? col(s.p, 2, '%') : '—', f(s.vol, 0), f(avg, 0), f(was, 0), f(s.c), lots(s, 0), lots(s, 1)])) : `<p class="note">${late && where === 'otc' ? '這一天的上櫃資料還沒公布，下次更新會補上。' : '沒有符合條件的股票。'}</p>`;
  $('su-note').textContent = `${late ? '上櫃資料還沒公布，下次更新會補上。' : ''}倍數 = 當天成交量 ÷ 前 ${N} 個交易日的平均成交量（不含當天）。只列 ${md(cur.date)} 成交量超過 ${f(least, 0)} 張的股票，單位是張。外資與投信是當天買賣超。價格沒什麼變、外資和投信又一買一賣時，可能只是法人之間換手，不一定是市場追價。`;
}

const NAMES = [['foreign', '外資', 'teal'], ['trust', '投信', 'amber'], ['dealer', '自營商', 'pink']];
// 合成部位。a: 買權 [買, 賣]，b: 賣權 [買, 賣]
const synth = (a, b) => a && b ? { long: a[0] + b[1], short: a[1] + b[0] } : {};
const kM = v => Math.abs(v) >= 1e6 ? +(v / 1e6).toFixed(2) + 'M' : Math.abs(v) >= 1e3 ? +(v / 1e3).toFixed(1) + 'k' : f(v, 0);
function synthChart(id, rows, pick, unit) {
  const p = rows.map(r => pick(r) || {});
  plot(id, rows.map(r => r.date), [
    { name: '合成多單', color: 'var(--up)', v: p.map(x => x.long), unit },
    { name: '合成空單', color: 'var(--down)', v: p.map(x => x.short), unit },
    { name: '多空淨額', color: 'color-mix(in srgb,var(--up) 35%,var(--card))', right: true, bar: true, v: p.map(x => diff(x.long, x.short)), unit },
  ], { zero: true, lf: kM, rf: kM });
}
const cell2 = (v, was) => `<td>${f(v, 0)}<small class="${cl(diff(v, was)) || 'mute'}">${ok(diff(v, was)) ? `(${sg(v - was, 0)})` : '&nbsp;'}</small></td>`;
function optionTable() {
  const row = lastRow(r => r.opt) || {}, prev = futRows.findLast(r => r.date < row.date) || {};
  [subOf('t-opt'), headOf('c-ol'), headOf('c-oa')].forEach(h => mark(h, row.date));
  const k = optUnit === 'lots' ? 0 : 2;
  $('b-opt').innerHTML = [['lots', '口數'], ['amount', '金額']].map(x => `<button data-u="${x[0]}" aria-pressed="${x[0] === optUnit}">${x[1]}</button>`).join('');
  $('u-opt').textContent = k ? '單位：千元' : '單位：口';
  $('t-opt').innerHTML = !row.opt ? NONE : `<table class="two"><thead><tr><th class="name" rowspan="2">${md(row.date)}</th>${NAMES.map(n => `<th colspan="3">${n[1]}</th>`).join('')}</tr><tr>${NAMES.map(() => '<th>買方</th><th>賣方</th><th>買賣差額</th>').join('')}</tr></thead><tbody>`
    + [['call', '買權'], ['put', '賣權']].map(s => `<tr><td class="name">${s[1]}</td>${NAMES.map(n => {
      const a = row.opt[n[0]]?.[s[0]] || [], b = prev.opt?.[n[0]]?.[s[0]] || [], net = diff(a[k], a[k + 1]);
      return cell2(a[k], b[k]) + cell2(a[k + 1], b[k + 1]) + `<td class="${cl(net)}">${f(net, 0)}</td>`;
    }).join('')}</tr>`).join('') + '</tbody></table>';
}
const subOf = id => $(id).closest('.grid').previousElementSibling;   // 上方的小標題
function large() {
  const past = upTo(futRows), row = lastRow(r => r.large) || {}, prev = futRows.findLast(r => r.date < row.date) || {};
  mark(subOf('t-lg'), row.date);
  const code = row.large?.code, T = [['week', '週選'], ['month', '月選'], ['all', '全部']], label = T.find(t => t[0] === largeTab)[1];
  $('b-lg').innerHTML = T.map(t => `<button data-l="${t[0]}" aria-pressed="${t[0] === largeTab}">${t[1]}${t[0] === 'month' && code ? ' ' + esc(code) : ''}</button>`).join('');
  const now = row.large?.[largeTab], was = prev.large?.[largeTab];
  const C = [['all', 0, '前五大'], ['all', 2, '前十大'], ['inst', 0, '前五特法'], ['inst', 2, '前十特法']];
  $('t-lg').innerHTML = !now ? NONE : `<table class="two"><thead><tr><th class="name" rowspan="2">${md(row.date)}</th>${C.map(c => `<th colspan="2">${c[2]}</th>`).join('')}<th rowspan="2">全市場未沖銷</th></tr><tr>${C.map(() => '<th>買方</th><th>賣方</th>').join('')}</tr></thead><tbody>`
    + [['call', '買權'], ['put', '賣權']].map(s => `<tr><td class="name">${s[1]}</td>${C.map(c => { const a = now[c[0]]?.[s[0]] || [], b = was?.[c[0]]?.[s[0]] || []; return cell2(a[c[1]], b[c[1]]) + cell2(a[c[1] + 1], b[c[1] + 1]); }).join('')}${cell2(now.all?.[s[0]]?.[4], was?.all?.[s[0]]?.[4])}</tr>`).join('') + '</tbody></table>';
  [['l5', '前五大', 0], ['l10', '前十大', 2]].forEach(([id, name, k]) => {
    $('h-' + id).textContent = `${name}${label}合成部位（口數）`;
    mark($('h-' + id), row.date);
    synthChart('c-' + id, past.slice(-30), r => { const a = r.large?.[largeTab]?.all; return a?.call && a.put ? synth(a.call.slice(k, k + 2), a.put.slice(k, k + 2)) : null; }, ' 口');
  });
}
// 每個月份合約成為近月的第一天：上個月合約結算後的下一個交易日
function firstDays(past) {
  const front = r => Object.keys(r.months || {}).sort()[0], out = [];
  past.forEach((r, i) => {
    const m = front(r), old = i && front(past[i - 1]);
    if (!m || out.some(x => x.month === m)) return;
    const before = `${+m.slice(4) === 1 ? m.slice(0, 4) - 1 : m.slice(0, 4)}${String((+m.slice(4) + 10) % 12 + 1).padStart(2, '0')}`;
    // 資料一開始那個月不知道第一天是哪天，所以不列
    if (old && (old !== m || past[i - 1].date === expiry(before)) && r.date > expiry(before)) out.push({ month: m, row: r });
  });
  return out;
}
// 目前近月合約：第一天與現在的比較，放在台指期方框下方
function monthFirst(past) {
  const c = firstDays(past).at(-1), now = past.findLast(r => r.months && ok(bigTotal(r, 'foreign'))) || past.at(-1);
  if (!c || !now) { $('t-first').innerHTML = ''; return; }
  const end = expiry(c.month), dated = d => `${slash(d)}（${'日一二三四五六'[new Date(d + 'T00:00Z').getUTCDay()]}）`;
  const rows = [['未平倉（大台）', c.row.months[c.month], now.months?.[c.month]], ...NAMES.map(n => [n[1] + '淨口數', bigTotal(c.row, n[0]), bigTotal(now, n[0])])];
  $('t-first').innerHTML = `<h4>${esc(c.month)} 近月第一天比較</h4>` + table(['口數', `第一天 ${md(c.row.date)}`, md(now.date), '增減'], rows.map(r => [r[0], f(r[1], 0), f(r[2], 0), col(diff(r[2], r[1]))])) + `<p class="note">法人淨口數是大台 + 小台 ÷ 4 + 微台 ÷ 20 的換算合計。</p>`
    + `<h4>${esc(c.month)} 合約日期</h4>` + table(['項目', '日期'], [['開始（成為近月第一天）', dated(c.row.date)], ['結算（最後交易日）', dated(end)]])
    + `<p class="note">結算日是當月第三個週三，遇到休市會順延到下一個交易日。</p>`;
}
// 各月份合約每天的未平倉口數，最新的在最上面
function monthLog(past) {
  const rows = past.filter(r => r.months).slice(-21), show = rows.slice(-TREND);
  mark(headOf('t-months'), show.at(-1)?.date);
  if (!show.length) { $('t-months').innerHTML = NONE; return; }
  // 還在交易的月份在前，已到期的放最後
  const live = m => ok(show.at(-1).months[m]) ? 0 : 1, months = [...new Set(show.flatMap(r => Object.keys(r.months)))].sort((a, b) => live(a) - live(b) || (a < b ? -1 : 1));
  $('t-months').innerHTML = `<table><thead><tr><th>日期</th>${months.map(m => `<th>${esc(m)}</th>`).join('')}</tr></thead><tbody>` + show.slice().reverse().map(r => {
    const was = rows[rows.indexOf(r) - 1]?.months;
    return `<tr><td>${md(r.date)}</td>${months.map(m => ok(r.months[m]) ? cell2(r.months[m], was?.[m]) : '<td class="mute">—</td>').join('')}</tr>`;
  }).join('') + '</tbody></table>';
}
// 三大法人淨口數換算成大台：4 口小台、20 口微台各等於 1 口大台。三種都有資料才算
function bigTotal(r, who) {
  const a = [r?.inst?.[who], r?.mtx?.[who], r?.tmf?.[who]];
  return a.every(ok) ? Math.round(a[0] + a[1] / 4 + a[2] / 20) : null;
}
const FORMULA = '換算合計 = 大台 + 小台 ÷ 4 + 微台 ÷ 20，單位是大台口數。';
// 三大法人在大台、小台、微台的淨口數
function smallFutures(now, was) {
  if (!now.mtx && !now.tmf) return '';
  const all = (r, who) => [r.inst?.[who], r.mtx?.[who], r.tmf?.[who], bigTotal(r, who)];
  const cell = (v, old) => `${col(v)}<small class="mute">${ok(diff(v, old)) ? `(${sg(v - old, 0)})` : '&nbsp;'}</small>`;
  return '<h4>大台、小台、微台淨口數</h4>' + table([md(now.date), '大台', '小台', '微台', '換算合計'], NAMES.map(n => { const a = all(now, n[0]), b = all(was, n[0]); return [n[1], ...a.map((v, i) => cell(v, b[i]))]; }))
    + `<p class="note">${FORMULA}括號是比前一日的增減。</p>`;
}
function futures(tr) {
  drawVix();
  const d = tr.map(r => r.date), names = NAMES, past = upTo(futRows), row = lastRow(r => r.tx) || {}, irow = lastRow(r => ok(bigTotal(r, 'foreign'))) || lastRow(r => r.inst) || {}, prev = past.findLast(r => r.date < irow.date) || {};
  // 期交所有公布的日子用期交所資料；更早的日子用歷史資料，只有主力月份
  const fd = row.date === cur.date ? cur : olds.find(d => d.date === row.date), inst = irow.inst, tx = fd?.fut?.tx || cur.fut?.tx || (row.tx ? [[row.tx[0], row.tx[1], row.tx[2], row.tx[3], null, row.tx[4]]] : []);
  if (tx.length) {
    const front = tx.slice().sort((a, b) => b[5] - a[5])[0], gap = front[1] - (new Map(site.market.map(m => [m[0], m[1]])).get(row.date || cur.date) ?? cur.taiex.close);
    mark(headOf('tx'), row.date);
    $('tx').innerHTML = `<span class="big ${cl(front[2])}">${f(front[1], 0)}</span><span class="${cl(front[2])}">${tri(front[2])} ${f(Math.abs(front[2]), 0)}</span><span class="r">${gap >= 0 ? '正價差' : '逆價差'} ${f(Math.abs(gap), 0)} 點</span>`;
    $('t-tx').innerHTML = table(['月份', '收盤', '漲跌', '成交量', '未平倉'], tx.slice(0, 3).map(r => [esc(r[0]), f(r[1], 0), col(r[2]), f(r[3], 0), f(r[5], 0)]));
  } else { $('tx').innerHTML = ''; $('t-tx').innerHTML = ''; }
  const last = past.slice(-TREND), days = last.map(r => r.date);
  plot('c-tx', days, [{ name: '主力月收盤', color: 'var(--blue)', v: last.map(r => r.tx?.[1]) }], { fill: true, legend: false });
  plot('c-fut', days, names.map(n => ({ name: n[1], color: `var(--${n[2]})`, v: last.map(r => bigTotal(r, n[0])), unit: ' 口' })), { bars: true });
  monthFirst(past); monthLog(past);
  const start = firstDays(past).at(-1)?.row;
  mark(headOf('t-fut'), irow.date);
  $('t-fut').innerHTML = inst ? table([md(irow.date), '換算合計', '比前一日', start ? `比 ${md(start.date)}` : '比第一天'], names.map(n => { const v = bigTotal(irow, n[0]); return [n[1], col(v), col(diff(v, bigTotal(prev, n[0]))), col(diff(v, bigTotal(start, n[0])))]; })) + (start ? `<p class="note">${md(start.date)} 是近月合約的第一天。</p>` : '') + smallFutures(irow, prev) : '';
  // 沒有台指期歷史時，背景改用加權指數
  const fx = new Map(futRows.map(r => [r.date, r.tx?.[1]])), own = d.every(k => ok(fx.get(k))), close = new Map(site.market.map(m => [m[0], m[1]]));
  plot('c-pc', d, [
    { name: '成交量 P/C 比', color: 'var(--blue)', v: tr.map(r => r.pc?.vol), digits: 2, unit: '%' },
    { name: '未平倉量 P/C 比', color: 'var(--up)', v: tr.map(r => r.pc?.oi), digits: 2, unit: '%' },
    { name: own ? '台指期' : '加權指數', color: 'var(--mute)', right: true, area: true, v: d.map(k => own ? fx.get(k) : close.get(k)), digits: own ? 0 : 2 },
  ], { zero: true, lf: v => f(v, 0) + '%', rf: v => f(v / 1000, 1) + 'k' });
  const pd = having(d => d.fut?.pc), pc = pd?.fut.pc, main = txOf(pd);
  mark(headOf('t-pc'), pd?.date);
  $('t-pc').innerHTML = pc ? table(['成交量 P/C 比', '未平倉量 P/C 比', '台指期'], [[f(pc.vol), f(pc.oi), main ? f(main[1], 0) : '—']]) : '';
  synthChart('c-ol', past.slice(-30), r => { const o = r.opt?.foreign; return synth(o?.call, o?.put); }, ' 口');
  synthChart('c-oa', past.slice(-30), r => { const o = r.opt?.foreign; return synth(o?.call?.slice(2), o?.put?.slice(2)); }, ' 千元');
  optionTable(); large();

  chainMenu(); chain();
  if (!atmPick) atmExp = null;
  atmMonths(); atm();
}
// 到期月份選單，預設最近一個還沒到期的
const kindOf = m => m[6] === 'F' ? 'F' : 'W';   // 週三或週五到期。月選在第三個週三到期，算在週三
const KINDS = [['W', '週三到期'], ['F', '週五到期']];
let atmExp = null, atmPick = false, straddle = {};   // atmPick：使用者自己選過週三或週五
function atmMonths() {
  const d = having(x => x.atm || x.straddle) || today, data = { ...d.straddle, ...d.atm }, live = Object.keys(data).map(m => [m, expiry(m)]).filter(m => m[1] >= d.date).sort((a, b) => a[1] < b[1] ? -1 : 1);
  atmExp ||= kindOf((live.find(m => m[1] > d.date) || live[0] || ['202612W1'])[0]);
  $('g-exp2').innerHTML = live.length ? KINDS.map(k => `<button data-kind="${k[0]}" aria-pressed="${k[0] === atmExp}">${k[1]}</button>`).join('') : '';
  expiries('exp2', Object.fromEntries(Object.entries(data).filter(x => kindOf(x[0]) === atmExp)), d.date);
}
// day：以哪一天判斷是否到期
function expiries(id, data, day = today.date) {
  const months = Object.keys(data || {}).map(m => [m, expiry(m)]).filter(m => m[1] >= day).sort((a, b) => a[1] < b[1] ? -1 : 1), sel = $(id), keep = sel.value;
  sel.hidden = !months.length;
  sel.innerHTML = months.map(m => `<option value="${esc(m[0])}">${esc(m[0])}（約 ${md(m[1])} 到期）</option>`).join('');
  const next = months.find(m => m[1] > day) || months[0];
  if (next) sel.value = months.some(m => m[0] === keep) ? keep : next[0];
}
/* 價平選擇權：q 是 [買權, 賣權]，每邊 [開, 高, 低, 收, 結算, 量, 未平倉, 漲跌]；t 是每分鐘成交 [第幾分鐘, 價格, 口數] */
let atmTab = 'day';
const minuteOf = (d, m) => [d.atm?.[m], d.week?.[m]].find(a => a?.t);   // week：期交所沒有報價時，由手動下載的檔案補的走勢
// 波動率指數（估計值）的每日走勢與 5 日、20 日平均
let vix = {};
function drawVix() {
  const d = Object.keys(vix).filter(x => x <= cur.date).sort(), v = d.map(x => vix[x]), end = d.length - 1;
  const mean = n => v.map((_, i) => i + 1 < n ? null : v.slice(i + 1 - n, i + 1).reduce((a, b) => a + b, 0) / n), m5 = mean(5), m20 = mean(20), from = Math.max(0, d.length - 60);
  mark(headOf('vix'), d[end]);
  $('vix').innerHTML = end < 0 ? '' : `<span class="big">${f(v[end])}</span><span>比前一日 ${col(diff(v[end], v[end - 1]), 2)}</span><span class="r">5 日平均 ${ok(m5[end]) ? f(m5[end]) : '—'}　20 日平均 ${ok(m20[end]) ? f(m20[end]) : '—'}</span>`;
  plot('c-vix', d.slice(from), [
    { name: '當日', color: 'var(--blue)', v: v.slice(from), digits: 2 },
    { name: '5 日平均', color: 'var(--amber)', v: m5.slice(from), digits: 2 },
    { name: '20 日平均', color: 'var(--pink)', v: m20.slice(from), digits: 2 },
  ], { lf: x => +x.toFixed(2) });
}
function atm() {
  const m = $('exp2').value;
  withDay(d => d.atm || d.straddle, [headOf('t-atm')], drawAtm);
  withDay(d => atmTab === 'week' ? d.atm || straddle[d.date] : minuteOf(d, m), [headOf('c-atm')], drawAtmLine);
}
function drawAtm() {
  const x = cur.atm?.[$('exp2').value], y = cur.straddle?.[$('exp2').value], fm = y && (!x || x.k === y[0]);   // y：FinMind 算的 [履約價, 收盤, 結算價, 前一日結算價] 價平和
  const top = (k, sum) => `<span class="big">${k}</span><span class="mute">加權指數 ${f(cur.taiex.close)}</span><span class="r">價平和 ${sum} 點</span>`;
  $('atm').innerHTML = '';
  if (fm && !x) {
    const px = v => ok(v) ? f(v, v % 1 ? 1 : 0) : '—', g = diff(y[1], y[3]);
    $('atm').innerHTML = top(y[0], px(y[1]));
    $('t-atm').innerHTML = table(['買權＋賣權', '價平和'], [['收盤', `<b>${px(y[1])}</b>`], ['漲跌', col(g, ok(g) && g % 1 ? 1 : 0)], ['結算價', px(y[2])], ['前一日結算價', px(y[3])]])
      + `<p class="note">${ok(y[1]) ? '' : '這個履約價當天有一邊沒有成交，所以沒有收盤的價平和。'}買權和賣權各自的報價等期交所公布後才會顯示，通常是隔天早上。</p>`;
    return;
  }
  if (!x) { $('t-atm').innerHTML = '<p class="note">這一天沒有報價資料。</p>'; return; }
  const [c, p] = x.q, sum = fm ? y[1] : ok(c[3]) && ok(p[3]) ? c[3] + p[3] : null, px = v => ok(v) ? f(v, v % 1 ? 1 : 0) : '—', n = v => f(v, 0);
  $('atm').innerHTML = top(x.k, px(sum));
  const row = (name, j, g) => [name, g(c[j]), g(p[j])];
  $('t-atm').innerHTML = table(['', '<span class="up">買權 Call</span>', '<span class="down">賣權 Put</span>'], [row('收盤', 3, v => `<b>${px(v)}</b>`), row('漲跌', 7, v => col(v, v % 1 ? 1 : 0)), row('開盤', 0, px), row('最高', 1, px), row('最低', 2, px), row('結算價', 4, px), row('成交量（口）', 5, n), row('未平倉（口）', 6, n)]);
}
// 本週與上週的合約，每個是 [{ d: 日期, w: 星期幾, m: 到期月份, k: 履約價, v: 價平和 }, ...]
const DOW = '日一二三四五六', END = 7, dow = w => w === END ? '到期日' : '週' + DOW[w];   // w 是 0-6 星期幾，7 是到期日
function weekPair(m) {
  const runs = new Map(), add = (d, r, w) => { if (!r) return; if (!runs.has(r[0])) runs.set(r[0], []); runs.get(r[0]).push({ d, w, m: r[0], k: r[1], v: r[2] }); };
  for (const d of Object.keys(straddle).sort()) {
    if (d > cur.date) break;
    add(d, straddle[d][atmExp + 'E'], END);   // 當天到期的合約
    add(d, straddle[d][atmExp], new Date(d + 'T00:00Z').getUTCDay());
  }
  // 選到的合約不在裡面（還沒輪到最近到期）就看最新的
  const list = [...runs.values()], at = list.findIndex(r => r[0].m === m), i = at < 0 ? list.length - 1 : at;
  return [list[i], list[i - 1]];
}
// 上週那一天的每分鐘成交。有才畫，第一次用到時下載，下載完重畫
const weekFiles = new Map();
function weekTicks(ref) {
  if (!ref) return null;
  if (!weekFiles.has(ref.d)) {
    weekFiles.set(ref.d, null);
    getJSON(`data/days/${ref.d}.json`).then(x => { weekFiles.set(ref.d, x); atm(); }).catch(() => {});
  }
  const x = weekFiles.get(ref.d);
  return (x?.atm?.[ref.m] || x?.week?.[ref.m])?.t || null;
}
function drawAtmLine() {
  const x = minuteOf(cur, $('exp2').value) || cur.atm?.[$('exp2').value], T = [['day', '日盤'], ['all', '全日盤'], ['week', '與上週比']];
  $('p-atm').innerHTML = T.map(t => `<button data-atm="${t[0]}" aria-pressed="${t[0] === atmTab}">${t[1]}</button>`).join('');
  $('atm-k').textContent = x ? `${$('exp2').value}　${x.k}` : '';
  $('atm-week').innerHTML = $('t-week').innerHTML = '';
  // 只有當天最近到期的合約才有上週可以比
  const [now, was] = weekPair($('exp2').value), same = now && now.at(-1).d === cur.date && now[0].m === $('exp2').value, ref = same && was?.find(r => r.w === now.at(-1).w);
  if (ref) {
    const a = now.at(-1).v, g = a - ref.v;
    $('atm-week').innerHTML = `<span>${ref.w === END ? '到期日收盤' : '每日結算價'} <b>${f(a, 0)}</b></span><span>上${dow(ref.w).replace('到期日', '週到期日')} ${esc(ref.m)} <b>${f(ref.v, 0)}</b></span><span class="${cl(g)}">${sg(g, 0)} 點（${sg(g / ref.v * 100, 1)}%）</span>`;
  }
  if (atmTab === 'week') {
    if (!now || !was) return empty('c-atm', '<p class="note">還沒有上週的合約可以比較。</p>');
    // 合約成為最近到期後的每個交易日，依星期幾對齊
    const order = [...(atmExp === 'F' ? [5, 1, 2, 3, 4] : [3, 4, 5, 1, 2]), END], at = (rows, w) => rows.find(r => r.w === w)?.v ?? null;
    $('atm-k').textContent = '每日結算價，到期日用收盤價';
    plot('c-atm', order, [{ name: `本週 ${now[0].m}`, color: 'var(--blue)', v: order.map(w => at(now, w)), digits: 1, unit: ' 點' }, { name: `上週 ${was[0].m}`, color: 'var(--pink)', v: order.map(w => at(was, w)), digits: 1, unit: ' 點' }], { zero: true, tickAt: [0, 1, 2, 3, 4, 5], name: i => dow(order[i]) });
    $('t-week').innerHTML = table(['', '本週', '上週', '增減', '增減率'], order.map(w => { const a = at(now, w), b = at(was, w); return [dow(w), f(a, 0), f(b, 0), col(diff(a, b)), ok(a) && b ? col((a / b - 1) * 100, 1, '%') : '—']; }));
    return;
  }
  if (!x?.t) return empty('c-atm', '<p class="note">這一天沒有每分鐘的成交資料，從 12/28 收盤後開始累積。</p>');
  if (!x.t[0].length && !x.t[1].length) return empty('c-atm', '<p class="note">這一檔當天沒有成交。</p>');
  const from = atmTab === 'day' ? NIGHT : 0, n = NIGHT + 300 - from, slots = Array.from({ length: n }, (_, i) => from + i);
  // 沒有成交的分鐘沿用上一筆成交價。價平和要買權和賣權都成交過才算得出來
  const line = side => { const at = new Map(side.map(r => [r[0], r[1]])); let last = null; return slots.map(i => last = at.get(i) ?? last); };
  const both = (a, b) => a.map((v, i) => ok(v) && ok(b[i]) ? v + b[i] : null), old = weekTicks(ref), oldSum = old ? both(line(old[0]), line(old[1])) : null, past = oldSum?.some(ok) ? oldSum : null, flat = ref && !past ? ref.v : null;
  const c = line(x.t[0]), p = line(x.t[1]), sum = both(c, p), pt = v => f(v, v % 1 ? 1 : 0);
  if (!sum.some(ok)) return empty('c-atm', `<p class="note">${from ? '日盤' : '全日盤'}只有${c.some(ok) ? '買權' : p.some(ok) ? '賣權' : '零星'}成交，算不出價平和。</p>`);
  // 成交量：日盤每分鐘一根，全日盤每 5 分鐘一根
  const w = from ? 1 : 5, vol = [0, 1].map(k => { const a = Array(Math.ceil(n / w)).fill(0); x.t[k].forEach(r => { if (r[0] >= from) a[Math.floor((r[0] - from) / w)] += r[2]; }); return a; });
  const marks = (from ? [[15, '09:00'], [75, '10:00'], [135, '11:00'], [195, '12:00'], [255, '13:00']] : TX_DAY.marks);
  mount('c-atm', (svg, tip, W, H) => {
    const L = 48, R = 12, T = 10, B = 22, H1 = (H - B) * .7, V0 = H1 + 18, V1 = H - B, step = (W - L - R) / (n - 1), X = i => L + i * step, a = scale([...sum, ...(past || []), flat]), Y = v => T + (a.hi - v) / (a.hi - a.lo) * (H1 - T);
    const vm = Math.max(...vol[0].map((v, i) => v + vol[1][i]), 1), VY = v => V1 - v / vm * (V1 - V0);
    let s = a.ticks.map(t => `<path d="M${L},${Y(t)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${f(t, 0)}</text>`).join(''), lastX = -99;
    marks.forEach(([i, t]) => { s += `<path d="M${X(i)},${T}V${V1}" stroke="var(${!from && i === NIGHT ? '--mute' : '--line'})"/>`; if (X(i) - lastX > 40) { s += `<text x="${X(i)}" y="${H - 5}" text-anchor="middle">${t}</text>`; lastX = X(i); } });
    s += `<path d="M${L},${V1}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${V0 + 4}" text-anchor="end">${f(vm, 0)}口</text>`;
    const wide = Math.max(1, step * w * .7), at = i => X(Math.min(n - 1, i * w + (w - 1) / 2)).toFixed(1);
    s += `<path d="${vol[0].map((v, i) => v ? `M${at(i)},${V1}V${VY(v).toFixed(1)}` : '').join('')}" stroke="var(--up)" stroke-width="${wide}"/><path d="${vol[1].map((v, i) => v ? `M${at(i)},${VY(vol[0][i]).toFixed(1)}V${VY(vol[0][i] + v).toFixed(1)}` : '').join('')}" stroke="var(--down)" stroke-width="${wide}"/>`;
    s += `<path d="M${sum.map((v, i) => ok(v) ? `${X(i).toFixed(1)},${Y(v).toFixed(1)}` : null).filter(Boolean).join('L')}" fill="none" stroke="var(--blue)" stroke-width="2" stroke-linejoin="round"/>`;
    if (ok(flat)) s += `<path d="M${L},${Y(flat).toFixed(1)}H${W - R}" stroke="var(--pink)" stroke-width="1.8" stroke-dasharray="6 4"/>`;
    if (past) s += `<path d="M${past.map((v, i) => ok(v) ? `${X(i).toFixed(1)},${Y(v).toFixed(1)}` : null).filter(Boolean).join('L')}" fill="none" stroke="var(--pink)" stroke-width="1.8" stroke-linejoin="round"/>`;
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, step, n, L, W, i => { const k = Math.floor(i / w); return `${TX_DAY.time(slots[i])}<br>價平和 ${pt(sum[i])} 點${past ? `<br>上週同時 ${pt(past[i])} 點` : ''}<br>買權 ${pt(c[i])}　賣權 ${pt(p[i])}<br>${w > 1 ? `${w} 分鐘` : ''}成交 買權 ${f(vol[0][k], 0)} 口　賣權 ${f(vol[1][k], 0)} 口`; });
  });
  const real = sum.filter(ok);
  $('c-atm').insertAdjacentHTML('beforeend', `<div class="leg"><span><span class="dot" style="background:var(--blue)"></span>價平和 ${pt(real.at(-1))}</span>${ref ? `<span><span class="dot" style="background:var(--pink)"></span>上${dow(ref.w).replace('到期日', '週到期日')} ${esc(ref.m)} ${past ? '同時' : f(ref.v, 0)}</span>` : ''}<span><span class="dot" style="background:var(--up)"></span>買權成交量</span><span><span class="dot" style="background:var(--down)"></span>賣權成交量</span></div>`);
}
// 由契約代碼推算到期日：無代碼是第三個週三，W 是第幾個週三，F 是第幾個週五
function expiry(m) {
  const y = +m.slice(0, 4), mo = +m.slice(4, 6), wd = m[6] === 'F' ? 5 : 3, n = +(m[7] || 3), first = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay();
  const d = new Date(Date.UTC(y, mo - 1, 1 + (wd - first + 7) % 7 + 7 * (n - 1))).toISOString().slice(0, 10), days = site.market.map(r => r[0]);
  // 遇到休市，順延到下一個交易日
  return days.includes(d) ? d : days.find(x => x > d) || d;
}
// 支撐壓力固定多留一個「前一次到期」的合約，用它到期日當天的收盤資料。expired 是 {month, day: 那一天的檔案}
let expired = null, chainPick = null;
async function findExpired(x) {
  for (const d of site.days.filter(d => d < x.date).slice(0, 8)) {
    let y = olds.find(o => o.date === d);
    try { y ||= await getJSON(`data/days/${d}.json`); } catch { return; }
    if (today !== x) return;   // 讀取時已經換到別天
    const month = Object.keys(y.chain || {}).find(m => expiry(m) === d);
    if (month) { expired = { month, day: y }; chainMenu(); if ($('exp').value === month) chain(); return; }
  }
}
function chainMenu() {
  const sel = $('exp');
  expiries('exp', having(d => d.chain)?.chain);
  if (expired) { sel.insertAdjacentHTML('beforeend', `<optgroup label="前一次到期"><option value="${esc(expired.month)}">${esc(expired.month)}（${md(expired.day.date)} 到期收盤）</option></optgroup>`); sel.hidden = false; }
  if ([...sel.options].some(o => o.value === chainPick)) sel.value = chainPick;
}
function chain() {
  if (!expired || $('exp').value !== expired.month) return withDay(d => d.chain, [headOf('oi')], drawChain);
  const keep = cur;
  cur = expired.day;
  try { drawChain(); } finally { cur = keep; }
  mark(headOf('oi'), expired.day.date, true);
}
function drawChain() {
  const all = cur.chain?.[$('exp').value];
  if (!all) { $('oi').innerHTML = NONE; $('oi-sum').innerHTML = ''; return; }
  const px = cur.taiex.close, top = j => all.reduce((a, r) => r[j] > a[j] ? r : a, all[0]), mc = top(1), mp = top(2);
  let r = all.filter(x => Math.abs(x[0] / px - 1) <= .06 && x[1] + x[2] > 0);
  if (!r.length) r = all;
  const mx = Math.max(...r.flatMap(x => [x[1], x[2]]), 1), near = r.reduce((a, x) => Math.abs(x[0] - px) < Math.abs(a[0] - px) ? x : a, r[0]);
  $('oi-sum').innerHTML = `<span>買權最大 <b class="up">${f(mc[0], 0)}</b></span><span>賣權最大 <b class="down">${f(mp[0], 0)}</b></span><span class="r mute">${md(cur.date)} 加權指數 ${f(px)}</span>`;
  // 未平倉前兩大畫深色，增加最多的加虛線框
  const top2 = j => r.slice().sort((a, b) => b[j] - a[j]).slice(0, 2), grow = j => r.reduce((a, x) => (x[j] || 0) > (a?.[j] || 0) ? x : a, null), T1 = top2(1), T2 = top2(2), G1 = grow(3), G2 = grow(4);
  const cell = (n, dn, big, most) => `<span><i class="${big ? 'mx' : ''}" style="width:calc((100% - var(--oi))*${(n / mx).toFixed(4)})"></i><small class="${most ? 'most' : ''}"><span>${f(n, 0)}</span>${ok(dn) ? `<em>(${dn > 0 ? '+' : ''}${f(dn, 0)})</em>` : ''}</small></span>`;
  $('oi').innerHTML = '<div class="mute"><span>買權 Call</span><b>履約價</b><span>賣權 Put</span></div>' + r.map(x => `<div class="${x === near ? 'at' : ''}">${cell(x[1], x[3], T1.includes(x), x === G1)}<b>${x[0]}</b>${cell(x[2], x[4], T2.includes(x), x === G2)}</div>`).join('');
  const at = $('oi').querySelector('.at');
  $('oi').scrollTop = at ? at.offsetTop - $('oi').offsetTop - $('oi').clientHeight / 2 : 0;
}

function render() {
  stocks = cur.stocks.map(toStock); otcs = (cur.otc || []).map(r => ({ ...toStock(r), otc: true }));
  const tr = upTo(site.trend || []).slice(-TREND);
  market(tr); institutions(); margins(tr); themes(); holders(); rank(); surge(); futures(tr);
}

async function openStock(code) {
  const s = stocks.find(x => x.code === code) || otcs.find(x => x.code === code), day = cur.date;
  if (!s) return;
  const fd = having(d => s.otc ? d.flowOtc : d.flow), on = fd && fd !== today ? ` ${md(fd.date)}` : '', lots = j => { const v = fd && netOf(fd, s, j); return ok(v) ? col(v / 1000) : '—'; };
  $('dt').textContent = `${s.name} ${s.code}`;
  $('dp').innerHTML = ok(s.p) ? headline(s.c, s.g, `<span class="r mute">${md(day)} 收盤</span>`) : `<span class="big">${f(s.c)}</span><span class="mute">當日不比價或無成交</span>`;
  $('do').innerHTML = [['開盤', f(s.o)], ['最高', f(s.h)], ['最低', f(s.l)], ['本益比', f(s.pe)], ['成交量（張）', f(s.vol, 0)], ['成交值（億）', f(s.val)], ['外資（張）' + on, lots(0)], ['投信（張）' + on, lots(1)]].map(r => `<div><dt>${r[0]}</dt><dd>${r[1]}</dd></div>`).join('');
  $('c-stock').innerHTML = ''; $('dn').textContent = '';
  $('dlg').showModal();
  try { hist ||= await getJSON('data/history.json'); } catch { return; }
  if ($('dt').textContent !== `${s.name} ${s.code}`) return;
  const h = hist.dates.map((d, i) => [d, hist.close[code]?.[i]]).filter(x => ok(x[1]) && x[0] <= day);
  if (h.length < 2) return;
  plot('c-stock', h.map(x => x[0]), [{ name: '收盤', color: 'var(--blue)', v: h.map(x => x[1]), digits: 2 }], { fill: true, legend: false });
  $('dn').textContent = '每日收盤價，未還原除權息。';
}

async function show(d) {
  try {
    const x = await getJSON(`data/days/${d}.json`), back = [];
    // 最新一天還有資料沒公布時，往前找最多 3 個交易日
    if (d === site.days[0]) for (const o of site.days.slice(1, 4)) {
      if (NEED.every(has => [x, ...back].some(has))) break;
      try { back.push(await getJSON(`data/days/${o}.json`)); } catch { break; }
    }
    if ($('day').value !== d) return;
    cur = today = x; olds = back; expired = null;
  } catch { $('msg').hidden = false; $('msg').textContent = `讀不到 ${slash(d)} 的資料，請重新整理頁面。`; return; }
  render(); findExpired(today);
  const old = document.querySelector('main .old');
  $('msg').hidden = !old;
  if (old) $('msg').textContent = `${md(d)} 還有部分資料沒公布，黃框日期的區塊先顯示前一個交易日的資料，下次更新抓到後就會換掉。`;
}

/* ---------- 操作 ---------- */
$('day').onchange = e => show(e.target.value);
$('etf-s').onchange = e => { etfPick = +e.target.value; drawEtf(); };
$('exp').onchange = e => { chainPick = e.target.value; chain(); };
$('exp2').onchange = atm;
$('deriv').onclick = e => {
  const { u, l, atm: at, kind: kd } = e.target.dataset;
  if (kd) { atmExp = kd; atmPick = true; atmMonths(); atm(); $('g-exp2').querySelector(`[data-kind="${kd}"]`).focus({ preventScroll: true }); return; }
  if (at) { atmTab = at; atm(); $('p-atm').querySelector(`[data-atm="${at}"]`).focus({ preventScroll: true }); return; }
  if (u) { optUnit = u; optionTable(); $('b-opt').querySelector(`[data-u="${u}"]`).focus({ preventScroll: true }); }
  if (l) { largeTab = l; large(); $('b-lg').querySelector(`[data-l="${l}"]`).focus({ preventScroll: true }); }
};
$('market').onclick = e => {
  const b = e.target.closest('button');
  if (!b) return;
  const { k, p, z, zoom, g, a, at, sec } = b.dataset;
  if (sec) { secPick = +sec; sectorShare(); $('b-sec').querySelector(`[data-sec="${sec}"]`).focus({ preventScroll: true }); return; }
  if (at) { ampDays[a] = +at; amplitude(a).then(() => $('p-a-' + a).querySelector(`[data-at="${at}"]`)?.focus({ preventScroll: true })); return; }
  if (g) { gapTab = g; gapChart(); $('p-gap').querySelector(`[data-g="${g}"]`).focus({ preventScroll: true }); return; }
  if (zoom) { const c = b.closest('.card'), on = c.classList.toggle('full'); b.textContent = on ? '縮小' : '放大'; return; }
  if (p) {
    period[k] = p; view[k] = {};
    try { localStorage.setItem('period', JSON.stringify(period)); } catch { /* 無痕模式 */ }
    drawIndex(k); $('p-' + k).querySelector(`[data-p="${p}"]`).focus({ preventScroll: true });
    return;
  }
  const v = view[k], n = v.shown;
  if (z === 'in') v.n = Math.max(12, Math.round(n / 1.4));
  if (z === 'out') v.n = Math.round(n * 1.4);
  if (z === 'old') v.off += Math.round(n / 2);
  if (z === 'new') v.off -= Math.round(n / 2);
  charts.get($('c-' + k))?.();
};
$('kind').onchange = e => { kind = e.target.value; rank(); };
$('q').oninput = e => { q = e.target.value; rank(); };
$('tabs').onclick = e => { const t = e.target.dataset.t; if (t) { tab = t; rank(); $('tabs').querySelector(`[data-t=${t}]`).focus(); } };
$('inst').onclick = e => {
  const b = e.target.closest('button');
  if (b?.dataset.c) return openStock(b.dataset.c);
  if (b?.dataset.w) { const { w, t } = b.dataset; flowTab[w] = t; flows(w, w === 'foreign' ? 0 : 1); $('b-' + w).querySelector(`[data-t=${t}]`).focus(); }
};
$('margin').onclick = e => {
  const { c, top, j, etfn, etf: pick, act } = e.target.closest('button')?.dataset || {};
  if (c) return openStock(c);
  if (act) { actPick = +act; drawActive(); $('b-act').querySelector(`[data-act="${act}"]`).focus({ preventScroll: true }); }
  if (etfn) { etfN = +etfn; drawEtf(); $('p-etf').querySelector(`[data-etfn="${etfn}"]`).focus({ preventScroll: true }); }
  if (pick) { etfPick = +pick; drawEtf(); $('etf-s').closest('.card').scrollIntoView({ block: 'nearest' }); $('etf-s').focus({ preventScroll: true }); }
  if (top) { mgTab[top] = +j; marginTop(top); $('b-top-' + top).querySelector(`[data-j="${j}"]`).focus({ preventScroll: true }); }
};
$('theme').onclick = e => {
  const b = e.target.closest('button');
  if (!b) return;
  const { n, who, dealer, th, c } = b.dataset;
  if (c) return openStock(c);
  if (n) thN = +n;
  if (who) thW = who;
  if (dealer) thD = dealer;
  if (th) thPick = th;
  themes();
  [...$('theme').querySelectorAll('button')].find(x => n ? x.dataset.n === n : who ? x.dataset.who === who : dealer ? x.dataset.dealer === dealer : x.dataset.th === th)?.focus({ preventScroll: true });
};
$('su-v').onchange = $('su-p').onchange = $('su-m').onchange = surge;
$('surge').onclick = e => {
  const { n, c } = e.target.closest('button')?.dataset || {};
  if (c) return openStock(c);
  if (n) { suN = +n; surge(); $('su-n').querySelector(`[data-n="${n}"]`).focus({ preventScroll: true }); }
};
$('ho-v').onchange = () => holders();
$('ho-n').onchange = e => { hoN = +e.target.value; holders(); };
$('ho-w').onchange = e => { hoW = e.target.value === holdS.dates.filter(d => d <= cur.date).at(-1) ? '' : e.target.value; holders(); };
$('holders').onclick = async e => {
  const b = e.target.closest('button');
  if (!b) return;
  const { t, c, m } = b.dataset;
  if (c) return openStock(c);
  if (m) { hoMode = m; await holders(); $('ho-m').querySelector(`[data-m="${m}"]`).focus({ preventScroll: true }); return; }
  hoT = +t;
  await holders();
  $('ho-t').querySelector(`[data-t="${t}"]`).focus({ preventScroll: true });
};
$('rows').onclick = e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.c) return openStock(b.dataset.c);
  const c = b.dataset.f;
  fav.has(c) ? fav.delete(c) : fav.add(c);
  try { localStorage.setItem('fav', JSON.stringify([...fav])); } catch { /* 無痕模式 */ }
  rank();
  [...$('rows').querySelectorAll('.st')].find(x => x.dataset.f === c)?.focus();
};
$('dx').onclick = () => $('dlg').close();
$('dlg').onclick = e => { if (e.target === $('dlg')) $('dlg').close(); };

(async () => {
  try { site = await getJSON('data/index.json'); }
  catch {
    $('msg').textContent = location.protocol === 'file:' ? '請用本機伺服器開啟這個網頁，做法見 README。' : '還沒有資料。請先執行一次更新程式。';
    return;
  }
  try { futRows = (await getJSON('data/futures.json')).rows; } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { themeData = await getJSON('data/themes.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { etf = await getJSON('data/etf.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { active = await getJSON('data/active.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { sectors = await getJSON('data/sectors.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { vix = await getJSON('data/vix.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { straddle = await getJSON('data/straddle.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { holdS = await getJSON('data/holders-series.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  try { volS = await getJSON('data/volume.json'); } catch { /* 第一次更新前還沒有這個檔案 */ }
  $('day').innerHTML = site.days.map(d => `<option value="${esc(d)}">${esc(slash(d))}</option>`).join('');
  $('fa').textContent = `最後更新：${site.updated}。`;
  await show(site.days[0]);
})();
