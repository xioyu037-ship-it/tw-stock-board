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
const PAGE = 10;                    // 個股排行一開始顯示幾檔
const TREND = 20;                   // 趨勢圖顯示幾個交易日
const NONE = '<p class="note">尚未取得資料，下次更新會補上。</p>';
const getJSON = async url => {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
};
const table = (head, rows, cls = '') => `<table class="${cls}"><thead><tr>${head.map((h, i) => `<th class="${cls && i === 1 ? 'nm' : ''}">${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td class="${cls && i === 1 ? 'nm' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

let site = null, cur = null, hist = null, stocks = [];
let tab = 'gain', q = '', kind = 'stock', limit = PAGE;
const flowTab = { foreign: 'buy', trust: 'buy' };
let fav = new Set();
try { fav = new Set(JSON.parse(localStorage.getItem('fav') || '[]')); } catch { /* 無痕模式 */ }

/* ---------- 圖表 ---------- */
const charts = new Map();
const ro = new ResizeObserver(es => es.forEach(e => charts.get(e.target)?.()));
function mount(id, draw) {
  const el = $(id);
  if (!el.firstChild) el.innerHTML = '<svg role="img"></svg><div class="tip" hidden></div>';
  charts.set(el, () => { if (el.clientWidth) draw(el.children[0], el.children[1], el.clientWidth, el.children[0].clientHeight); });
  ro.observe(el);
  charts.get(el)();
}
function empty(id) { const el = $(id); charts.delete(el); el.innerHTML = NONE; }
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
/* 折線（左右雙軸）與堆疊長條。series: {name, color, v, right, digits, unit} */
function plot(id, dates, series, { bars = false, zero = false, legend = true, fill = false } = {}) {
  if (dates.length < 2 || !series.some(s => s.v.some(ok))) return empty(id);
  mount(id, (svg, tip, W, H) => {
    const two = series.some(s => s.right), L = 48, R = two ? 48 : 12, T = 10, B = 22, n = dates.length;
    const band = (W - L - R) / n, X = i => L + band * (i + .5);
    let left;
    if (bars) {
      const sum = sign => dates.map((_, i) => series.reduce((a, s) => a + (s.v[i] * sign > 0 ? s.v[i] : 0), 0));
      left = scale([...sum(1), ...sum(-1)], true);
    } else left = scale(series.filter(s => !s.right).flatMap(s => s.v), zero);
    const right = two && scale(series.filter(s => s.right).flatMap(s => s.v));
    const Y = (v, a) => T + (a.hi - v) / (a.hi - a.lo) * (H - T - B);
    let s = left.ticks.map(t => `<path d="M${L},${Y(t, left)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t, left) + 4}" text-anchor="end">${short(t)}</text>`).join('');
    if (right) s += right.ticks.map(t => `<text x="${W - R + 6}" y="${Y(t, right) + 4}">${short(t)}</text>`).join('');
    const every = Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 70)));
    for (let i = n - 1; i >= 0; i -= every) s += `<text x="${X(i)}" y="${H - 5}" text-anchor="middle">${md(dates[i])}</text>`;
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
      series.forEach(k => {
        const a = k.right ? right : left, pts = k.v.map((v, i) => ok(v) ? [X(i), Y(v, a)] : null).filter(Boolean);
        const d = pts.map(p => p.map(z => z.toFixed(1)).join(',')).join('L');
        if (fill) s += `<path d="M${pts[0][0]},${H - B}L${d}L${pts.at(-1)[0]},${H - B}Z" fill="${k.color}" opacity=".12"/>`;
        s += `<path d="M${d}" fill="none" stroke="${k.color}" stroke-width="2" stroke-linejoin="round"/>`;
      });
    }
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, band, n, X(0), W, i => `${slash(dates[i])}<br>` + series.map(k => `<span class="dot" style="background:${k.color}"></span>${k.name} ${f(k.v[i], k.digits ?? 0)}${k.unit || ''}`).join('<br>'));
  });
  if (legend) {
    const el = $(id);
    if (el.children[2]) el.children[2].remove();
    el.insertAdjacentHTML('beforeend', `<div class="leg">${series.map(k => `<span><span class="dot" style="background:${k.color}"></span>${k.name}</span>`).join('')}</div>`);
  }
}
/* 加權指數分時：上方走勢、下方成交金額 */
function intraday(id, d, prev) {
  const p = d.index, vol = d.value;
  mount(id, (svg, tip, W, H) => {
    const L = 52, R = 56, T = 10, B = 22, H1 = (H - B) * .72, V0 = H1 + 16, V1 = H - B, n = p.length, step = (W - L - R) / (n - 1), X = i => L + i * step;
    const a = scale([...p, prev]), Y = v => T + (a.hi - v) / (a.hi - a.lo) * (H1 - T);
    const vm = Math.max(...vol.slice(1, -1), 1), VY = v => V1 - Math.min(1, v / vm) * (V1 - V0);
    let s = a.ticks.map(t => { const c = t > prev ? 'var(--up)' : t < prev ? 'var(--down)' : 'var(--mute)'; return `<path d="M${L},${Y(t)}H${W - R}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end" style="fill:${c}">${f(t, 0)}</text><text x="${W - R + 6}" y="${Y(t) + 4}" style="fill:${c}">${sg((t / prev - 1) * 100)}%</text>`; }).join('');
    for (let h = 10; h <= 13; h++) s += `<path d="M${X((h - 9) * 60)},${T}V${V1}" stroke="var(--line)"/><text x="${X((h - 9) * 60)}" y="${H - 5}" text-anchor="middle">${h}:00</text>`;
    const line = p.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('L');
    s += `<path d="M${L},${H1}L${line}L${W - R},${H1}Z" fill="var(--blue)" opacity=".1"/><path d="M${line}" fill="none" stroke="var(--blue)" stroke-width="1.8" stroke-linejoin="round"/>`;
    s += `<path d="M${L},${Y(prev)}H${W - R}" stroke="var(--ink)" stroke-dasharray="6 4"/><path d="M${L},${V1}H${W - R}" stroke="var(--line)"/>`;
    s += `<path d="${vol.map((v, i) => v > 0 ? `M${X(i).toFixed(1)},${V1}V${VY(v).toFixed(1)}` : '').join('')}" stroke="var(--amber)" stroke-width="${Math.max(1, step * .7)}"/>`;
    svg.innerHTML = s + '<path class="guide" stroke="var(--mute)"/>';
    hover(svg, tip, L, step, n, L, W, i => `${String(9 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}<br>指數 ${f(p[i])}（${sg((p[i] / prev - 1) * 100)}%）<br>成交 ${f(vol[i] / 100, 1)} 億`);
  });
}

/* ---------- 各區塊 ---------- */
const upTo = rows => rows.filter(r => (r.date || r[0]) <= cur.date);
const headline = (v, g, extra = '') => `<span class="big ${cl(g)}">${f(v)}</span><span class="${cl(g)}">${tri(g)} ${f(Math.abs(g))}　${sg(g / (v - g) * 100)}%</span>${extra}`;

function market(tr) {
  const t = cur.taiex, b = cur.breadth, i = cur.inst, g = cur.margin;
  $('tw').innerHTML = headline(t.close, t.chg, `<span class="r">${f(t.value / E, 0)} 億</span>`);
  if (cur.intra) intraday('c-tw', cur.intra, t.close - t.chg);
  else { const m = upTo(site.market).slice(-60); plot('c-tw', m.map(r => r[0]), [{ name: '收盤', color: 'var(--blue)', v: m.map(r => r[1]), digits: 2 }], { fill: true, legend: false }); }
  const o = upTo(site.otc || []).slice(-60), last = o.at(-1);
  $('otc').innerHTML = last && last[0] === cur.date ? headline(last[1], last[2], '<span class="r mute">日線</span>') : '';
  plot('c-otc', o.map(r => r[0]), [{ name: '收盤', color: 'var(--blue)', v: o.map(r => r[1]), digits: 2 }], { fill: true, legend: false });

  const fut = cur.fut || {}, front = (fut.tx || []).slice().sort((a, b) => b[5] - a[5])[0], pc = fut.pc;
  $('tiles').innerHTML = [
    ['上漲家數', `<span class="up">${f(b.up, 0)}</span>`, `漲停 ${b.upLimit}`],
    ['下跌家數', `<span class="down">${f(b.down, 0)}</span>`, `跌停 ${b.downLimit}`],
    ['三大法人', i ? col(i.total / E, 1, ' 億') : '—', i ? `外資 ${sg(i.foreign / E, 1)}` : '尚未公布'],
    ['融資增減', g ? col((g.finAmt - g.finAmtPrev) / 1e5, 1, ' 億') : '—', g ? `餘額 ${f(g.finAmt / 1e5, 0)} 億` : '尚未公布'],
    ['台指期', front ? `<span class="${cl(front[2])}">${f(front[1], 0)}</span>` : '—', front ? `${sg(front[2], 0)} 點` : '尚未取得'],
    ['P/C 未平倉比', pc ? f(pc.oi, 1) + '%' : '—', pc ? `成交量比 ${f(pc.vol, 1)}%` : '尚未取得'],
  ].map(r => `<div class="tile"><span>${r[0]}</span><b>${r[1]}</b><small class="mute">${r[2]}</small></div>`).join('');
}

function institutions(tr) {
  const v = k => tr.map(x => x.inst ? (k === 'dealer' ? x.inst.dealerSelf + x.inst.dealerHedge : x.inst[k]) / E : null);
  plot('c-inst', tr.map(x => x.date), [['外資', 'teal', 'foreign'], ['投信', 'amber', 'trust'], ['自營商', 'pink', 'dealer']].map(k => ({ name: k[0], color: `var(--${k[1]})`, v: v(k[2]), digits: 1, unit: ' 億' })), { bars: true });
  const sum = (k, n) => { const a = v(k).slice(-n); return a.length === n && a.every(ok) ? a.reduce((x, y) => x + y, 0) : null; };
  $('t-inst').innerHTML = table([md(cur.date), '外資', '投信', '自營商', '合計'], [1, 5].map(n => [`近 ${n} 日`, ...['foreign', 'trust', 'dealer', 'total'].map(k => col(sum(k, n), 1))]));
  flows('foreign', 0); flows('trust', 1);
}
function flows(who, j) {
  const T = [['buy', '當日買超'], ['sell', '當日賣超'], ['buy10', '10日買超'], ['sell10', '10日賣超']], t = flowTab[who];
  $('b-' + who).innerHTML = T.map(x => `<button data-w="${who}" data-t="${x[0]}" aria-pressed="${x[0] === t}">${x[1]}</button>`).join('');
  const src = t.endsWith('10') ? cur.flow10 : cur.flow, dir = t.startsWith('buy') ? 1 : -1;
  if (!src) { $('t-' + who).innerHTML = NONE; return; }
  const by = new Map(stocks.map(s => [s.code, s]));
  const r = Object.entries(src).filter(x => x[1][j] * dir > 0 && by.has(x[0])).sort((a, b) => (b[1][j] - a[1][j]) * dir).slice(0, 8);
  $('t-' + who).innerHTML = table(['', '股票', '收盤', '當日', '累計10日'], r.map(([c], n) => [n + 1, `<button class="link" data-c="${esc(c)}">${esc(by.get(c).name)}</button>`, f(by.get(c).c), col((cur.flow?.[c]?.[j] ?? 0) / 1000), cur.flow10 ? col((cur.flow10[c]?.[j] ?? 0) / 1000) : '—']), 'fix');
}

function margins(tr) {
  const d = tr.map(x => x.date), rows = (name, now, was, digits) => [name, f(now, digits), col(diff(now, was), digits), col(was ? (now / was - 1) * 100 : null, 2, '%')], head = [md(cur.date), '今日', '增減', '增減率'];
  plot('c-mg', d, [{ name: '融券張數', color: 'var(--blue)', v: tr.map(x => x.margin?.shortLots) }, { name: '融資億元', color: 'var(--up)', right: true, digits: 2, v: tr.map(x => ok(x.margin?.finAmt) ? x.margin.finAmt / 1e5 : null) }]);
  const g = cur.margin, x = g?.exEtf;
  $('t-mg').innerHTML = g ? table(head, [rows('融資（億元）', g.finAmt / 1e5, g.finAmtPrev / 1e5, 2), rows('融資（張）', g.finLots, g.finLotsPrev, 0), rows('融券（張）', g.shortLots, g.shortLotsPrev, 0)]) : NONE;
  plot('c-mx', d, [{ name: '融券張數', color: 'var(--blue)', v: tr.map(x => x.margin?.exEtf?.shortLots) }, { name: '融資張數', color: 'var(--up)', right: true, v: tr.map(x => x.margin?.exEtf?.finLots) }]);
  $('t-mx').innerHTML = x ? table(head, [rows('融資（張）', x.finLots, x.finLotsPrev, 0), rows('融券（張）', x.shortLots, x.shortLotsPrev, 0), ['券資比', f(x.shortLots / x.finLots * 100) + '%', col((x.shortLots / x.finLots - x.shortLotsPrev / x.finLotsPrev) * 100, 2, '%'), '']]) : '';
}

function sectors() {
  const s = cur.sectors.slice().sort((a, b) => b[1] - a[1]);
  $('sec').innerHTML = s.map(r => `<div style="background:color-mix(in srgb,var(--${r[1] < 0 ? 'down' : 'up'}) ${Math.min(42, Math.abs(r[1]) * 9).toFixed(0)}%,var(--card))">${esc(r[0])}<b>${sg(r[1])}%</b></div>`).join('');
}

function toStock(r) {
  const [code, name, vol, val, o, h, l, c, g, pe] = r;
  return { code, name, vol: vol / 1000, val: val / E, o, h, l, c, g, pe, p: ok(c) && ok(g) && c - g > 0 ? g / (c - g) * 100 : null, etf: !/^[1-9]\d{3}/.test(code) };
}
const TABS = [['gain', '漲幅'], ['loss', '跌幅'], ['value', '成交值'], ['vol', '成交量'], ['fav', '自選股']];
function rank() {
  const k = q.trim().toLowerCase();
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
  $('rows').innerHTML = r.slice(0, limit).map(s => {
    const c = cl(s.p), e = esc(s.code), on = fav.has(s.code), lim = !s.etf && Math.abs(s.p) >= 9.7 && Math.abs(s.p) <= 10.05;
    return `<tr><td class="name"><button class="st" data-f="${e}" aria-pressed="${on}" aria-label="自選 ${esc(s.name)}">${on ? '★' : '☆'}</button><button class="link" data-c="${e}">${esc(s.name)}<small>${e}</small></button></td>`
      + `<td class="${c}">${f(s.c)}</td><td class="${c}">${sg(s.g)}</td><td class="${c}"><span class="${lim ? 'lim ' + c : ''}">${ok(s.p) ? sg(s.p) + '%' : '—'}</span></td><td>${f(s.vol, 0)}</td><td>${f(s.val, s.val < 1 ? 2 : 1)}</td></tr>`;
  }).join('') || `<tr><td colspan="6" class="mute">${k ? '找不到這檔股票。本站只收上市股票與 ETF，不含上櫃。' : tab === 'fav' ? '還沒有自選股。點股票左邊的星號加入，會記在這個瀏覽器。' : '沒有符合的股票。'}</td></tr>`;
  $('more').hidden = r.length <= limit;
  $('more').textContent = `再顯示 50 檔（共 ${f(r.length, 0)} 檔）`;
}

function futures(tr) {
  const x = cur.fut || {}, d = tr.map(r => r.date), prev = tr.at(-2) || {}, names = [['foreign', '外資', 'teal'], ['trust', '投信', 'amber'], ['dealer', '自營商', 'pink']];
  if (x.tx?.length) {
    const front = x.tx.slice().sort((a, b) => b[5] - a[5])[0], gap = front[1] - cur.taiex.close;
    $('tx').innerHTML = `<span class="big ${cl(front[2])}">${f(front[1], 0)}</span><span class="${cl(front[2])}">${tri(front[2])} ${f(Math.abs(front[2]), 0)}</span><span class="r">${gap >= 0 ? '正價差' : '逆價差'} ${f(Math.abs(gap), 0)} 點</span>`;
    $('t-tx').innerHTML = table(['月份', '收盤', '漲跌', '成交量', '未平倉'], x.tx.slice(0, 3).map(r => [esc(r[0]), f(r[1], 0), col(r[2]), f(r[3], 0), f(r[5], 0)]));
  } else { $('tx').innerHTML = ''; $('t-tx').innerHTML = ''; }
  plot('c-tx', d, [{ name: '主力月收盤', color: 'var(--blue)', v: tr.map(r => r.tx) }], { fill: true, legend: false });
  plot('c-fut', d, names.map(n => ({ name: n[1], color: `var(--${n[2]})`, v: tr.map(r => r.fut?.[n[0]]), unit: ' 口' })));
  $('t-fut').innerHTML = x.inst ? table([md(cur.date), '淨口數', '增減'], names.map(n => [n[1], col(x.inst[n[0]]), col(diff(x.inst[n[0]], prev.fut?.[n[0]]))])) : '';
  plot('c-pc', d, [{ name: '未平倉比', color: 'var(--blue)', v: tr.map(r => r.pc?.oi), digits: 1, unit: '%' }, { name: '成交量比', color: 'var(--amber)', v: tr.map(r => r.pc?.vol), digits: 1, unit: '%' }]);
  $('t-pc').innerHTML = x.pc ? table([md(cur.date), '賣權', '買權', '比率'], [['未平倉', f(x.pc.putOI, 0), f(x.pc.callOI, 0), f(x.pc.oi, 1) + '%'], ['前一日', f(prev.pc?.putOI, 0), f(prev.pc?.callOI, 0), ok(prev.pc?.oi) ? f(prev.pc.oi, 1) + '%' : '—']]) : '';
  $('t-opt').innerHTML = x.opt ? table([md(cur.date), '淨口數', '增減'], names.flatMap(n => [['call', '買權'], ['put', '賣權']].map(s => [n[1] + s[1], col(x.opt[n[0]]?.[s[0]]), col(diff(x.opt[n[0]]?.[s[0]], prev.opt?.[n[0]]?.[s[0]]))]))) : NONE;

  const months = Object.keys(cur.chain || {}).map(m => [m, expiry(m)]).filter(m => m[1] >= cur.date).sort((a, b) => a[1] < b[1] ? -1 : 1), sel = $('exp'), keep = sel.value;
  sel.hidden = !months.length;
  sel.innerHTML = months.map(m => `<option value="${esc(m[0])}">${esc(m[0])}（約 ${md(m[1])} 到期）</option>`).join('');
  const next = months.find(m => m[1] > cur.date) || months[0];
  if (next) sel.value = months.some(m => m[0] === keep) ? keep : next[0];
  chain();
}
// 由契約代碼推算到期日：無代碼是第三個週三，W 是第幾個週三，F 是第幾個週五
function expiry(m) {
  const y = +m.slice(0, 4), mo = +m.slice(4, 6), wd = m[6] === 'F' ? 5 : 3, n = +(m[7] || 3), first = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay();
  return new Date(Date.UTC(y, mo - 1, 1 + (wd - first + 7) % 7 + 7 * (n - 1))).toISOString().slice(0, 10);
}
function chain() {
  const all = cur.chain?.[$('exp').value];
  if (!all) { $('oi').innerHTML = NONE; $('oi-sum').innerHTML = ''; return; }
  const px = cur.taiex.close, top = j => all.reduce((a, r) => r[j] > a[j] ? r : a, all[0]), mc = top(1), mp = top(2);
  let r = all.filter(x => Math.abs(x[0] / px - 1) <= .06 && x[1] + x[2] > 0);
  if (r.length > 40) { const big = new Set([1, 2].flatMap(j => r.slice().sort((a, b) => b[j] - a[j]).slice(0, 5))); r = r.filter(x => x[0] % 100 === 0 || big.has(x)); }
  if (!r.length) r = all;
  const mx = Math.max(...r.flatMap(x => [x[1], x[2]]), 1), near = r.reduce((a, x) => Math.abs(x[0] - px) < Math.abs(a[0] - px) ? x : a, r[0]);
  $('oi-sum').innerHTML = `<span>買權最大 <b class="up">${f(mc[0], 0)}</b></span><span>賣權最大 <b class="down">${f(mp[0], 0)}</b></span><span class="r mute">加權指數 ${f(px)}</span>`;
  const cell = (n, dn, big) => `<span><i class="${big ? 'mx' : ''}" style="width:calc((100% - 104px)*${(n / mx).toFixed(4)})"></i><small>${f(n, 0)}${ok(dn) ? ` (${sg(dn, 0)})` : ''}</small></span>`;
  $('oi').innerHTML = '<div class="mute"><span>買權 Call</span><b>履約價</b><span>賣權 Put</span></div>' + r.map(x => `<div class="${x === near ? 'at' : ''}">${cell(x[1], x[3], x === mc)}<b>${x[0]}</b>${cell(x[2], x[4], x === mp)}</div>`).join('');
  const at = $('oi').querySelector('.at');
  $('oi').scrollTop = at ? at.offsetTop - $('oi').offsetTop - $('oi').clientHeight / 2 : 0;
}

function render() {
  stocks = cur.stocks.map(toStock);
  const tr = upTo(site.trend || []).slice(-TREND);
  market(tr); institutions(tr); margins(tr); sectors(); rank(); futures(tr);
}

async function openStock(code) {
  const s = stocks.find(x => x.code === code), day = cur.date;
  if (!s) return;
  const lots = j => ok(cur.flow?.[code]?.[j]) ? col(cur.flow[code][j] / 1000) : '—';
  $('dt').textContent = `${s.name} ${s.code}`;
  $('dp').innerHTML = ok(s.p) ? headline(s.c, s.g) : `<span class="big">${f(s.c)}</span><span class="mute">當日不比價或無成交</span>`;
  $('do').innerHTML = [['開盤', f(s.o)], ['最高', f(s.h)], ['最低', f(s.l)], ['本益比', f(s.pe)], ['成交量（張）', f(s.vol, 0)], ['成交值（億）', f(s.val)], ['外資（張）', lots(0)], ['投信（張）', lots(1)]].map(r => `<div><dt>${r[0]}</dt><dd>${r[1]}</dd></div>`).join('');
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
    const x = await getJSON(`data/days/${d}.json`);
    if ($('day').value !== d) return;
    cur = x; limit = PAGE;
  } catch { $('msg').hidden = false; $('msg').textContent = `讀不到 ${slash(d)} 的資料，請重新整理頁面。`; return; }
  $('msg').hidden = true;
  render();
}

/* ---------- 操作 ---------- */
$('day').onchange = e => show(e.target.value);
$('exp').onchange = chain;
$('kind').onchange = e => { kind = e.target.value; limit = PAGE; rank(); };
$('q').oninput = e => { q = e.target.value; limit = PAGE; rank(); };
$('more').onclick = () => { limit += 50; rank(); };
$('tabs').onclick = e => { const t = e.target.dataset.t; if (t) { tab = t; limit = PAGE; rank(); $('tabs').querySelector(`[data-t=${t}]`).focus(); } };
$('inst').onclick = e => {
  const b = e.target.closest('button');
  if (b?.dataset.c) return openStock(b.dataset.c);
  if (b?.dataset.w) { const { w, t } = b.dataset; flowTab[w] = t; flows(w, w === 'foreign' ? 0 : 1); $('b-' + w).querySelector(`[data-t=${t}]`).focus(); }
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
  $('day').innerHTML = site.days.map(d => `<option value="${esc(d)}">${esc(slash(d))}</option>`).join('');
  $('fa').textContent = `最後更新：${site.updated}。`;
  await show(site.days[0]);
})();
