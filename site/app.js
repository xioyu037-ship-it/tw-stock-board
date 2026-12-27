'use strict';
const $ = i => document.getElementById(i);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const ok = v => typeof v === 'number' && Number.isFinite(v);
const f = (v, d = 2) => ok(v) ? v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const sg = (v, d = 2) => ok(v) ? (v > 0 ? '+' : '') + f(v, d) : '—';
const cl = v => v > 0 ? 'up' : v < 0 ? 'down' : 'mute';
const tri = v => v > 0 ? '▲' : v < 0 ? '▼' : '';
const slash = d => d.replaceAll('-', '/');
const E = 1e8;                      // 億
const PAGE = 20;                    // 排行每次顯示幾檔
const TABS = [['gain', '漲幅'], ['loss', '跌幅'], ['value', '成交值'], ['vol', '成交量'], ['fav', '自選股']];

let site = null, cur = null, hist = null, stocks = [];
let tab = 'gain', q = '', kind = 'stock', limit = PAGE;
let fav = new Set();
try { fav = new Set(JSON.parse(localStorage.getItem('fav') || '[]')); } catch { /* 無痕模式 */ }

const getJSON = async (url, fresh) => {
  const r = await fetch(url, fresh ? { cache: 'no-cache' } : {});
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
};

function toStock(r, flow) {
  const [code, name, vol, val, o, h, l, c, g, pe] = r, [foreign, trust] = flow?.[code] || [];
  return { code, name, vol: vol / 1000, val: val / E, o, h, l, c, g, pe, foreign, trust,
    p: ok(c) && ok(g) && c - g > 0 ? g / (c - g) * 100 : null, etf: !/^[1-9]\d{3}/.test(code) };
}

function area(svg, pts, color, main) {
  const W = svg.clientWidth, H = svg.clientHeight;
  if (!W || pts.length < 2) { svg.innerHTML = ''; return; }
  const v = pts.map(p => p.c), hi = Math.max(...v), lo = Math.min(...v), n = v.length - 1;
  const t = main ? 44 : 8, b = main ? 34 : 4, base = main ? .28 : .1;
  const X = i => i * W / n, Y = c => t + (hi - c) / ((hi - lo) || 1) * (H - t - b) * (1 - base);
  let s = `<path d="M0,${H} ${pts.map((p, i) => `L${X(i).toFixed(1)},${Y(p.c).toFixed(1)}`).join(' ')} L${W},${H}Z" fill="${color}"/>`;
  if (main) {
    const mark = (i, below) => {
      const x = X(i), a = x < 70 ? 'start' : x > W - 70 ? 'end' : 'middle';
      return `<text x="${Math.min(W - 12, Math.max(12, x))}" y="${Y(v[i]) + (below ? 26 : -12)}" text-anchor="${a}" fill="var(${below ? '--onfill' : '--ink'})">${f(v[i], 0)}（${pts[i].d.slice(5).replace('-', '/')}）</text>`;
    };
    const ih = v.indexOf(hi), il = v.indexOf(lo);
    s += mark(ih);
    if (il !== ih) s += mark(il, true);
    s += `<text x="12" y="${H - 12}" fill="var(--onfill)">${slash(pts[0].d)}</text><text x="${W - 12}" y="${H - 12}" text-anchor="end" fill="var(--onfill)">${slash(pts[n].d)}</text>`;
  }
  svg.innerHTML = s;
}

function hero() {
  if (!cur) return;
  const t = cur.taiex, b = cur.breadth, i = cur.inst;
  area($('chart'), site.market.filter(r => r[0] <= cur.date).slice(-120).map(r => ({ d: r[0], c: r[1] })), t.chg < 0 ? 'var(--down)' : 'var(--up)', true);
  $('hd').textContent = `加權指數 ${slash(cur.date)} 收盤`;
  $('px').textContent = f(t.close);
  $('ch').className = 'chg n ' + cl(t.chg);
  $('ch').textContent = `${tri(t.chg)} ${f(Math.abs(t.chg))}（${sg(t.chg / (t.close - t.chg) * 100)}%）`;
  $('facts').innerHTML = [
    ['成交金額', f(t.value / E, 0) + ' <small>億</small>'],
    ['三大法人合計', i ? `<span class="${cl(i.total)}">${sg(i.total / E, 1)}</span> <small>億</small>` : '尚未公布'],
    ['上漲家數（漲停）', `<span class="up">${f(b.up, 0)}</span> <small>（${f(b.upLimit, 0)}）</small>`],
    ['下跌家數（跌停）', `<span class="down">${f(b.down, 0)}</span> <small>（${f(b.downLimit, 0)}）</small>`],
  ].map(r => `<div><dt>${r[0]}</dt><dd>${r[1]}</dd></div>`).join('');
}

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
  const by = { gain: (a, b) => b.p - a.p, loss: (a, b) => a.p - b.p, vol: (a, b) => b.vol - a.vol }[tab] || ((a, b) => b.val - a.val);
  r.sort(by);
  $('rows').innerHTML = r.slice(0, limit).map(s => {
    const c = cl(s.p), e = esc(s.code), on = fav.has(s.code);
    const lim = !s.etf && Math.abs(s.p) >= 9.7 && Math.abs(s.p) <= 10.05;
    return `<tr><td class="name"><button class="st" data-f="${e}" aria-pressed="${on}" aria-label="自選 ${esc(s.name)}">${on ? '★' : '☆'}</button><button class="co" data-c="${e}">${esc(s.name)}<small class="n">${e}</small></button></td>`
      + `<td class="n ${c}">${f(s.c)}</td><td class="n ${c}">${sg(s.g)}</td><td class="n ${c}"><span class="${lim ? 'lim ' + c : ''}">${ok(s.p) ? sg(s.p) + '%' : '—'}</span></td>`
      + `<td class="n">${f(s.vol, 0)}</td><td class="n">${f(s.val, s.val < 1 ? 2 : 1)}</td></tr>`;
  }).join('') || `<tr><td colspan="6" class="mute">${k ? '找不到這檔股票。本站只收上市股票與 ETF，不含上櫃。' : tab === 'fav' ? '還沒有自選股。點股票左邊的星號加入，會記在這個瀏覽器。' : '沒有符合的股票。'}</td></tr>`;
  $('more').hidden = r.length <= limit;
  $('more').textContent = `再顯示 100 檔（共 ${f(r.length, 0)} 檔）`;
}

function topList(title, key, dir) {
  const r = stocks.filter(s => s[key] * dir > 0).sort((a, b) => (b[key] - a[key]) * dir).slice(0, 10);
  return `<div><h3>${title}前 10 名</h3><ol>${r.map(s => `<li><span>${esc(s.name)}</span><b class="n ${cl(s[key])}">${sg(s[key] / 1000, 0)}</b></li>`).join('') || '<li>尚未公布</li>'}</ol></div>`;
}

function render() {
  const d = cur, i = d.inst, g = d.margin;
  stocks = d.stocks.map(r => toStock(r, d.flow));
  hero();
  $('idx').innerHTML = d.indices.map(r => `<div><span>${esc(r[0])}</span><b class="n">${f(r[1])}</b><i class="n ${cl(r[2])}">${tri(r[2])} ${f(Math.abs(r[2]))}（${sg(r[3])}%）</i></div>`).join('');
  $('rs').textContent = `全部上市股票與 ETF，共 ${f(stocks.length, 0)} 檔，不含權證與上櫃。點股票名稱看詳細資料。`;
  rank();

  const se = d.sectors.slice().sort((a, b) => b[1] - a[1]), m = Math.max(...se.map(s => Math.abs(s[1])), .01);
  $('sh').textContent = se.length ? `${se[0][0]}最強，${se.at(-1)[0]}最弱` : '類股漲跌';
  $('sec').innerHTML = se.map(s => `<div class="s ${s[1] < 0 ? 'd' : ''}"><span>${esc(s[0])}</span><i style="width:${Math.max(.5, Math.abs(s[1]) / m * 100)}%"></i><b class="n ${cl(s[1])}">${sg(s[1])}%</b></div>`).join('');

  if (i) {
    const w = v => `${v >= 0 ? '買超' : '賣超'} ${f(Math.abs(v) / E, 0)} 億`;
    $('ih').textContent = `外資${w(i.foreign)}，投信${w(i.trust)}`;
    $('ins').innerHTML = [['外資及陸資', i.foreign], ['投信', i.trust], ['自營商（自行買賣）', i.dealerSelf], ['自營商（避險）', i.dealerHedge]]
      .map(r => `<div class="${r[1] < 0 ? 'd' : ''}">${r[0]}<b class="${cl(r[1])}">${sg(r[1] / E, 1)}</b></div>`).join('');
  } else { $('ih').textContent = '三大法人買賣超'; $('ins').textContent = '這一天的資料尚未公布'; }
  $('four').innerHTML = topList('外資買超', 'foreign', 1) + topList('外資賣超', 'foreign', -1) + topList('投信買超', 'trust', 1) + topList('投信賣超', 'trust', -1);

  $('mg').innerHTML = g ? [
    ['融資金額', f(g.finAmt / 1e5, 1) + '<u>億元</u>', sg((g.finAmt - g.finAmtPrev) / 1e5, 1) + ' 億元'],
    ['融資餘額', f(g.finLots, 0) + '<u>張</u>', sg(g.finLots - g.finLotsPrev, 0) + ' 張'],
    ['融券餘額', f(g.shortLots, 0) + '<u>張</u>', sg(g.shortLots - g.shortLotsPrev, 0) + ' 張'],
    ['券資比', f(g.shortLots / g.finLots * 100) + '%', '融券張數 ÷ 融資張數'],
  ].map(r => `<div><dt>${r[0]}</dt><dd>${r[1]}<small>${r[2]}</small></dd></div>`).join('') : '<div>這一天的資料尚未公布</div>';
}

function exdiv() {
  const n = new Date(), today = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  $('ex').innerHTML = site.exdiv.filter(r => r[0] >= today).map(r => `<tr><td class="name">${esc(r[2])} <small class="mute n">${esc(r[1])}</small></td><td class="n">${esc(r[0].slice(5).replace('-', '/'))}</td><td>${r[3] === '息' ? '除息' : r[3] === '權' ? '除權' : '除權息'}</td><td class="n">${r[3] === '權' ? '—' : ok(r[4]) ? f(r[4], 3) : '待公告'}</td></tr>`).join('') || '<tr><td colspan="4">目前沒有預告。</td></tr>';
}

async function openStock(code) {
  const s = stocks.find(x => x.code === code), day = cur.date;
  if (!s) return;
  $('dlg').className = s.g < 0 ? 'd' : '';
  $('dt').textContent = `${s.name} ${s.code}`;
  $('dp').textContent = f(s.c);
  $('dc').className = 'n ' + cl(s.g);
  $('dc').textContent = ok(s.p) ? `${tri(s.g)} ${f(Math.abs(s.g))}（${sg(s.p)}%）` : '當日不比價或無成交';
  const lots = v => ok(v) ? `<span class="${cl(v)}">${sg(v / 1000, 0)}</span> 張` : '—';
  $('do').innerHTML = [['開盤', f(s.o)], ['最高', f(s.h)], ['最低', f(s.l)], ['成交量', f(s.vol, 0) + ' 張'], ['成交值', f(s.val, 2) + ' 億'], ['本益比', f(s.pe)],
    ['外資買賣超', lots(s.foreign)], ['投信買賣超', lots(s.trust)]].map(r => `<div><dt>${r[0]}</dt><dd>${r[1]}</dd></div>`).join('');
  $('sp').style.display = 'none';
  $('dn').textContent = '';
  $('dlg').showModal();
  try { hist ||= await getJSON('data/history.json', true); } catch { return; }
  if ($('dt').textContent !== `${s.name} ${s.code}`) return;
  const h = hist.dates.map((d, i) => ({ d, c: hist.close[code]?.[i] })).filter(x => ok(x.c) && x.d <= day);
  if (h.length < 2) return;
  $('sp').style.display = 'block';
  area($('sp'), h, s.g < 0 ? 'var(--down)' : 'var(--up)');
  $('dn').textContent = `${slash(h[0].d)} 至 ${slash(h.at(-1).d)} 收盤走勢，未還原除權息`;
}

async function show(d) {
  try {
    const x = await getJSON(`data/days/${d}.json`, true);
    if ($('day').value !== d) return;
    cur = x; limit = PAGE; $('msg').hidden = true; render();
  } catch { $('msg').hidden = false; $('msg').textContent = `讀不到 ${slash(d)} 的資料，請重新整理頁面。`; }
}

$('day').onchange = e => show(e.target.value);
$('kind').onchange = e => { kind = e.target.value; limit = PAGE; rank(); };
$('q').oninput = e => { q = e.target.value; limit = PAGE; rank(); };
$('more').onclick = () => { limit += 100; rank(); };
$('tabs').onclick = e => { const t = e.target.dataset.t; if (t) { tab = t; limit = PAGE; rank(); $('tabs').querySelector(`[data-t=${t}]`).focus(); } };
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
new ResizeObserver(hero).observe($('chart'));

(async () => {
  try { site = await getJSON('data/index.json', true); }
  catch {
    $('msg').textContent = location.protocol === 'file:' ? '請用本機伺服器開啟這個網頁，做法見 README。' : '還沒有資料。請先執行一次更新程式。';
    return;
  }
  $('day').innerHTML = site.days.map(d => `<option value="${esc(d)}">${esc(slash(d))}</option>`).join('');
  $('fa').textContent = ` 最後更新：${site.updated}。`;
  exdiv();
  await show(site.days[0]);
})();
