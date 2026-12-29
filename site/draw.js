'use strict';
/* 圖表畫線工具（加權指數、台指期、櫃買指數）。
   每個端點存成 [時間, 往後幾格, 價格]，所以換週期、放大、隔天有新資料時，線都留在原來的位置。
   畫好的線只存在這個瀏覽器（localStorage），不會上傳。f、sg、md、slash、charts 來自 app.js。 */
const Draw = (() => {
  // [代號, 名稱, 要點幾下, 操作說明]
  const TOOLS = [
    ['線段與通道', [
      ['seg', '線段', 2, '點起點，再點終點'],
      ['ray', '趨勢線', 2, '點兩個轉折點，線會往右延伸'],
      ['ext', '延伸趨勢線', 2, '點兩個轉折點，線會往左右兩邊延伸'],
      ['hor', '水平線', 1, '在支撐或壓力的價位點一下'],
      ['par', '平行軌道', 3, '先點兩下畫出一條線，第三下決定另一條線的位置'],
    ]],
    ['比例與測量', [
      ['fib', '黃金分割', 2, '從波段起點點到終點，顯示 0.236 到 0.786 的回撤價位'],
      ['pct', '百分比線', 2, '從 0% 的價位點到 100% 的價位'],
      ['rul', '幅度尺', 2, '點兩個價位，量相差幾點、幾 %'],
      ['rng', '區間漲跌', 2, '點區間的開始和結束，顯示漲跌、最高、最低與振幅'],
      ['tgt', '量度目標', 3, '依序點波段起點、波段終點、拉回點，推算等幅目標價'],
    ]],
    ['時間與角度', [
      ['cyc', '等週期線', 2, '點兩個轉折，用相同的間隔往右重複畫線'],
      ['tim', '時間尺', 2, '點兩個時間，量相隔幾根 K 棒、幾天'],
      ['sym', '對稱線', 2, '先點起點，再點中心，標出另一邊對稱的時間'],
      ['gan', '甘氏角度線', 2, '點起點，第二點決定 1×1 的斜率'],
    ]],
  ];
  const INFO = Object.fromEntries(TOOLS.flatMap(g => g[1]).map(t => [t[0], { name: t[1], need: t[2], how: t[3] }]));
  const COLORS = [['--ink', '黑白'], ['--blue', '藍'], ['--up', '紅'], ['--down', '綠'], ['--amber', '橘'], ['--pink', '粉紅']];
  const KEYS = { tw: '加權指數', txf: '台指期', otc: '櫃買指數' }, GROUPS = { line: '走勢', min: '分K', day: '日K、週K、月K' };
  const FIB = [0, .236, .382, .5, .618, .786, 1], PCT = [0, .25, 1 / 3, .5, 2 / 3, .75, 1], GANN = [[8, '8×1'], [4, '4×1'], [3, '3×1'], [2, '2×1'], [1, '1×1'], [1 / 2, '1×2'], [1 / 3, '1×3'], [1 / 4, '1×4'], [1 / 8, '1×8']];
  const el = id => document.getElementById(id), num = v => typeof v === 'number' && Number.isFinite(v);

  /* ---------- 儲存 ---------- */
  const STORE = 'draw', blank = () => Object.fromEntries(Object.keys(KEYS).map(k => [k, { line: [], min: [], day: [] }]));
  // 只收格式正確的線，匯入的檔案壞掉也不會讓網頁出錯
  function clean(x) {
    const out = blank();
    for (const k in KEYS) for (const g in GROUPS) out[k][g] = (Array.isArray(x?.[k]?.[g]) ? x[k][g] : []).filter(i => Object.hasOwn(INFO, i?.k) && Array.isArray(i.a) && i.a.length === INFO[i.k].need
      && i.a.every(p => Array.isArray(p) && /^[\d -]{10,16}$/.test(p[0]) && num(p[1]) && num(p[2]))).slice(0, 300).map(i => ({ k: i.k, c: COLORS[i.c] ? i.c : 1, a: i.a.map(p => [p[0], p[1], p[2]]) }));
    return out;
  }
  let all = blank(), saved = true;
  const load = () => { try { all = clean(JSON.parse(localStorage.getItem(STORE) || '{}')); } catch { all = blank(); } };
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(all)); saved = true; } catch { saved = false; } };
  load();

  // 每張圖的狀態：open 工具列開著、tool 目前工具、draft 畫到一半、sel 選取第幾條、geo 圖表座標
  const S = Object.fromEntries(Object.keys(KEYS).map(k => [k, { open: false, tool: null, draft: null, sel: -1, geo: null, hide: false, grown: false, undo: [] }]));
  let color = 1, magnet = true;
  const list = key => S[key].geo ? all[key][S[key].geo.group] : [];
  const remember = key => { const u = S[key].undo; u.push(JSON.stringify(all[key])); if (u.length > 50) u.shift(); };

  /* ---------- 座標 ---------- */
  // geo.keys 是每根 K 棒開始的時間（可以直接比大小），end 是最後一筆涵蓋到的時間，unit 是一根等於幾個基本單位（週K 是 5 天）
  function locate(g, t) {
    const n = g.keys.length;
    if (t < g.keys[0] || t.slice(0, g.end.length) > g.end) return null;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; g.keys[m] <= t ? lo = m : hi = m - 1; }
    return lo;
  }
  const indexOf = (g, a) => { const i = locate(g, a[0]); return i === null ? null : i + a[1] / g.unit; };
  function anchor(g, i, price) {
    const n = g.keys.length;
    i = Math.max(0, Math.round(i));
    return [g.keys[Math.min(i, n - 1)], Math.max(0, i - n + 1) * g.unit, +price.toPrecision(9)];
  }
  // 滑鼠位置換成端點。磁鐵打開時，離高低開收 10 px 以內就吸過去
  function pick(g, x, y, touch) {
    const i = Math.max(0, Math.round(g.gx(x))), b = g.ohlc[i];
    let p = g.py(Math.max(g.top, Math.min(g.bottom, y)));
    if (magnet && b) {
      const near = b.filter(num).map(v => [Math.abs(g.Y(v) - y), v]).sort((m, n) => m[0] - n[0])[0];
      if (near && near[0] <= (touch ? 18 : 10)) p = near[1];
    }
    return anchor(g, i, p);
  }

  /* ---------- 圖形 ---------- */
  const r1 = v => v.toFixed(1);
  const dayName = t => slash(t.slice(0, 10));
  const span = (g, a, b) => {                       // 兩點相隔多久
    const n = Math.abs(Math.round(b.i - a.i));
    if (g.group === 'line') return `${n} 分鐘`;
    const d = num(a.day) && num(b.day) ? Math.abs(Math.round((b.day - a.day) / 864e5)) : null;
    return `${n} 根${d ? `、${d} 天` : ''}`;
  };
  // 回傳 {body, say}：body 是 SVG，say 是工具列下方的文字說明
  function shape(g, it, on) {
    const pt = it.a.map(a => {
      const i = indexOf(g, a), k = i === null ? null : Math.round(i);
      return { i, p: a[2], y: g.Y(a[2]), x: i === null ? null : g.X(i), day: k !== null && g.keys[k] ? Date.parse(g.keys[k].slice(0, 10)) : null, t: a[0], more: a[1] };
    });
    const flat = it.k === 'hor';
    if (!flat && pt.some(p => p.x === null)) return null;
    const c = `var(${COLORS[it.c][0]})`, dg = g.digits, L = g.left, R = g.right, T = g.top, B = g.bottom, [a, b, d] = pt, out = [];
    const ln = (path, o = '') => out.push(`<path d="${path}" fill="none" stroke="${c}" stroke-width="${on ? 2.4 : 1.7}" ${o}/><path d="${path}" class="hit" fill="none" stroke="transparent" stroke-width="16"/>`);
    const thin = (path, o = '') => out.push(`<path d="${path}" fill="none" stroke="${c}" stroke-width="1.1" ${o}/><path d="${path}" class="hit" fill="none" stroke="transparent" stroke-width="10"/>`);
    const dash = 'stroke-dasharray="5 4"';
    const tx = (x, y, s, at = 'start') => {
      const w = [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 12 : 7), 0);
      x = at === 'end' ? Math.max(L + w + 2, Math.min(R - 2, x)) : at === 'middle' ? Math.max(L + w / 2 + 2, Math.min(R - w / 2 - 2, x)) : Math.max(L + 2, Math.min(R - w - 2, x));
      out.push(`<text x="${r1(x)}" y="${r1(Math.max(T + 11, Math.min(B - 4, y)))}" text-anchor="${at}" style="fill:${c}">${s}</text>`);
    };
    const far = (p, q, x) => p.y + (q.y - p.y) * (x - p.x) / (q.x - p.x);
    // 從 p 經過 q 延伸到圖的邊緣
    const reach = (p, q) => Math.abs(q.x - p.x) < .5 ? [p.x, q.y < p.y ? T : B] : q.x > p.x ? [R, far(p, q, R)] : [L, far(p, q, L)];
    const seg = (x1, y1, x2, y2) => `M${r1(x1)},${r1(y1)}L${r1(x2)},${r1(y2)}`;
    const move = (p, q) => `${sg(q - p, dg)} 點（${sg((q / p - 1) * 100)}%）`;
    const when = p => p.more > 0 && p.i > g.keys.length - 1 ? `最後一根之後 ${Math.round(p.i - g.keys.length + 1)} 根` : g.label(Math.round(p.i));
    let say = '';
    if (it.k === 'hor') {
      if (a.y < T - 1 || a.y > B + 1) return on ? { body: '', say: `水平線 ${f(a.p, dg)}，不在目前的價格範圍內` } : null;
      ln(seg(L, a.y, R, a.y)); tx(R - 4, a.y - 5, f(a.p, dg), 'end');
      say = `水平線 ${f(a.p, dg)}`;
    } else if (it.k === 'seg' || it.k === 'ray' || it.k === 'ext') {
      const e = it.k === 'seg' ? [b.x, b.y] : reach(a, b), s = it.k === 'ext' ? reach(b, a) : [a.x, a.y];
      ln(seg(...s, ...e));
      const n = b.i - a.i;
      say = `${INFO[it.k].name}：${f(a.p, dg)} → ${f(b.p, dg)}，${move(a.p, b.p)}，${span(g, a, b)}${n && g.group !== 'line' ? `，每根 ${sg((b.p - a.p) / n, 1)} 點` : ''}`;
    } else if (it.k === 'par') {
      ln(seg(a.x, a.y, ...reach(a, b)));
      if (d) {
        const gap = Math.abs(b.x - a.x) < .5 ? 0 : d.y - far(a, b, d.x), wide = b.i === a.i ? 0 : d.p - (a.p + (b.p - a.p) * (d.i - a.i) / (b.i - a.i));
        const lift = k => { const e = reach(a, b); return seg(a.x, a.y + gap * k, e[0], e[1] + gap * k); };
        ln(lift(1)); thin(lift(.5), dash);
        const e = reach(a, b);
        out.unshift(`<path d="M${r1(a.x)},${r1(a.y)}L${r1(e[0])},${r1(e[1])}L${r1(e[0])},${r1(e[1] + gap)}L${r1(a.x)},${r1(a.y + gap)}Z" fill="${c}" opacity=".08"/>`);
        say = `平行軌道：上下相差 ${f(Math.abs(wide), dg)} 點，虛線是中線`;
      }
    } else if (it.k === 'fib' || it.k === 'pct') {
      const back = it.k === 'fib', x0 = Math.min(a.x, b.x), rate = back ? FIB : PCT, at = r => back ? b.p + (a.p - b.p) * r : a.p + (b.p - a.p) * r;
      thin(seg(a.x, a.y, b.x, b.y), dash);
      let last = null;
      rate.map(r => [r, g.Y(at(r))]).sort((m, n) => m[1] - n[1]).forEach(([r, y]) => {
        const main = r === 0 || r === 1 || (back && r === .618) || r === .5;
        (main ? ln : thin)(seg(x0, y, R, y));
        if (last !== null && y - last < 12) return;   // 太擠就不重疊寫字
        last = y; tx(R - 4, y - 3, `${back ? r : +(r * 100).toFixed(1) + '%'}　${f(at(r), dg)}`, 'end');
      });
      say = back ? `黃金分割：0.382 在 ${f(at(.382), dg)}，0.5 在 ${f(at(.5), dg)}，0.618 在 ${f(at(.618), dg)}` : `百分比線：33.3% 在 ${f(at(1 / 3), dg)}，50% 在 ${f(at(.5), dg)}，66.7% 在 ${f(at(2 / 3), dg)}`;
    } else if (it.k === 'rul') {
      const x = (a.x + b.x) / 2, w = Math.max(18, Math.abs(b.x - a.x) / 2), s = b.y < a.y ? 1 : -1;
      thin(seg(x - w, a.y, x + w, a.y)); thin(seg(x - w, b.y, x + w, b.y)); ln(seg(x, a.y, x, b.y));
      if (Math.abs(a.y - b.y) > 8) out.push(`<path d="M${r1(x - 4)},${r1(b.y + 7 * s)}L${r1(x)},${r1(b.y)}L${r1(x + 4)},${r1(b.y + 7 * s)}" fill="none" stroke="${c}" stroke-width="1.7"/>`);
      tx(x + 7, (a.y + b.y) / 2 + 4, move(a.p, b.p));
      say = `幅度尺：${f(a.p, dg)} → ${f(b.p, dg)}，${move(a.p, b.p)}`;
    } else if (it.k === 'rng') {
      const [p, q] = a.i <= b.i ? [a, b] : [b, a], x = p.x, w = q.x - p.x, i0 = Math.max(0, Math.round(p.i)), i1 = Math.min(g.keys.length - 1, Math.round(q.i));
      const cut = g.ohlc.slice(i0, i1 + 1), hi = Math.max(...cut.map(o => Math.max(...o.filter(num)))), lo = Math.min(...cut.map(o => Math.min(...o.filter(num)))), from = cut[0]?.at(-1), to = cut.at(-1)?.at(-1);
      out.push(`<rect x="${r1(x)}" y="${T}" width="${r1(w)}" height="${r1(B - T)}" fill="${c}" opacity=".09"/>`);
      ln(seg(p.x, T, p.x, B)); ln(seg(q.x, T, q.x, B));
      if (num(from) && num(to) && Number.isFinite(hi)) {
        if (w) { thin(seg(p.x, g.Y(hi), q.x, g.Y(hi)), dash); thin(seg(p.x, g.Y(lo), q.x, g.Y(lo)), dash); }
        tx(x + w / 2, T + 12, `${sg((to / from - 1) * 100)}%`, 'middle');
        say = `區間漲跌：${g.label(i0)} 收 ${f(from, dg)} → ${g.label(i1)} 收 ${f(to, dg)}，${move(from, to)}；最高 ${f(hi, dg)}、最低 ${f(lo, dg)}，振幅 ${f(hi - lo, dg)} 點，${span(g, p, q)}`;
      }
    } else if (it.k === 'tgt') {
      ln(seg(a.x, a.y, b.x, b.y));
      if (d) {
        thin(seg(b.x, b.y, d.x, d.y), dash);
        const at = r => d.p + (b.p - a.p) * r;
        [.618, 1, 1.618].forEach(r => { const y = g.Y(at(r)); (r === 1 ? ln : thin)(seg(d.x, y, R, y), r === 1 ? '' : dash); tx(R - 4, y - 4, `${r} 倍　${f(at(r), dg)}`, 'end'); });
        thin(seg(d.x, d.y, d.x, g.Y(at(1.618))), dash);
        say = `量度目標：從 ${f(d.p, dg)} 起算，等幅目標 ${f(at(1), dg)}（0.618 倍 ${f(at(.618), dg)}、1.618 倍 ${f(at(1.618), dg)}）`;
      }
    } else if (it.k === 'cyc') {
      const n = Math.abs(Math.round(b.i - a.i)), from = Math.min(a.i, b.i);
      if (!n) ln(seg(a.x, T, a.x, B));
      else for (let k = 0; k < 400; k++) {
        const x = g.X(from + n * k);
        if (x > R) break;
        if (x < L) continue;
        (k < 2 ? ln : thin)(seg(x, T, x, B), k < 2 ? '' : dash);
        if (n * (g.X(1) - g.X(0)) > 16) tx(x + 3, T + 11, String(k));
      }
      say = `等週期線：每 ${n} ${g.group === 'line' ? '分鐘' : '根'}一條`;
    } else if (it.k === 'tim') {
      const y = a.y;
      ln(seg(a.x, y, b.x, y)); thin(seg(a.x, T, a.x, B), dash); thin(seg(b.x, T, b.x, B), dash);
      tx((a.x + b.x) / 2, y - 6, span(g, a, b), 'middle');
      say = `時間尺：${when(a)} 到 ${when(b)}，相隔 ${span(g, a, b)}`;
    } else if (it.k === 'sym') {
      const i = 2 * b.i - a.i, x = g.X(i), n = Math.abs(Math.round(b.i - a.i));
      ln(seg(a.x, T, a.x, B)); ln(seg(b.x, T, b.x, B), dash);
      if (x >= L && x <= R) { ln(seg(x, T, x, B)); tx(x + 3, T + 11, '對稱'); }
      tx(b.x + 3, T + 11, '中心');
      const k = Math.round(i), past = k - g.keys.length + 1;
      say = `對稱線：左右各 ${n} ${g.group === 'line' ? '分鐘' : '根'}，對稱的時間在${k < 0 ? '圖的左邊之外' : past > 0 ? `最後一根之後 ${past} 根` : ` ${g.label(k)}`}`;
    } else if (it.k === 'gan') {
      if (Math.abs(b.x - a.x) < .5) ln(seg(a.x, a.y, b.x, b.y));
      else GANN.forEach(([m, name]) => {
        const q = { x: b.x, y: a.y + (b.y - a.y) * m }, e = reach(a, q);
        (m === 1 ? ln : thin)(seg(a.x, a.y, ...e));
        // 名稱寫在線離開圖的地方
        let [x, y] = e;
        if (y < T || y > B) { const y2 = y < T ? T : B; x = a.x + (x - a.x) * (y2 - a.y) / (y - a.y); y = y2; }
        if (x >= L && x <= R) tx(x + (x > R - 30 ? -4 : 3), y + (y < T + 12 ? 12 : -3), name, x > R - 30 ? 'end' : 'start');
      });
      if (b.i !== a.i) say = `甘氏角度線：1×1 是每${g.group === 'line' ? '分鐘' : '根'} ${sg((b.p - a.p) / (b.i - a.i), 1)} 點`;
    }
    if (on) (flat ? [[(L + R) / 2, a.y, 0]] : pt.map((p, i) => [p.x, p.y, i])).forEach(([x, y, i]) => out.push(`<circle cx="${r1(x)}" cy="${r1(y)}" r="5" fill="var(--card)" stroke="${c}" stroke-width="2"/><circle cx="${r1(x)}" cy="${r1(y)}" r="14" class="hit" data-h="${i}" fill="transparent"/>`));
    return { body: out.join(''), say };
  }

  // 只重畫線，不重畫 K 棒
  function paint(key) {
    const st = S[key], g = st.geo, svg = el('c-' + key).firstElementChild;
    if (!g || svg?.tagName !== 'svg') return status(key);
    svg.querySelector('.dw')?.remove();
    const items = st.hide ? [] : list(key), say = [];
    let s = items.map((it, i) => { const r = shape(g, it, st.open && i === st.sel); if (r && i === st.sel) say[0] = r.say; return r ? `<g data-di="${i}">${r.body}</g>` : ''; }).join('');
    if (st.draft) {
      const pts = [...st.draft.pts, st.draft.at], need = INFO[st.tool].need;
      // 三點的工具在第三點之前，先畫出前兩點
      const r = pts.length === need || need === 3 && pts.length === 2 ? shape(g, { k: st.tool, c: color, a: pts }, true) : null;
      if (r) { s += `<g class="ghost">${r.body}</g>`; say[0] = r.say; }
    }
    if (s) {
      const id = 'clip-' + key;
      svg.insertAdjacentHTML('beforeend', `<g class="dw${st.open && !st.tool ? ' on' : ''}"><clipPath id="${id}"><rect x="${g.left}" y="${g.top - 2}" width="${g.right - g.left}" height="${g.bottom - g.top + 4}"/></clipPath><g clip-path="url(#${id})">${s}</g></g>`);
    }
    status(key, say[0]);
  }
  const redraw = key => charts.get(el('c-' + key))?.();

  /* ---------- 工具列 ---------- */
  function status(key, say) {
    const st = S[key], bar = el('dw-' + key), n = list(key).length;
    if (bar.hidden) return;
    bar.querySelectorAll('[data-tool]').forEach(b => { b.setAttribute('aria-pressed', b.dataset.tool === st.tool); b.disabled = !st.geo; });
    bar.querySelectorAll('[data-color]').forEach(b => b.setAttribute('aria-pressed', +b.dataset.color === (st.sel >= 0 && list(key)[st.sel] ? list(key)[st.sel].c : color)));
    const act = a => bar.querySelector(`[data-act="${a}"]`);
    act('undo').disabled = !st.undo.length; act('del').disabled = st.sel < 0; act('clear').disabled = !n;
    act('hide').setAttribute('aria-pressed', st.hide); act('hide').textContent = st.hide ? '顯示線' : '隱藏線';
    act('magnet').setAttribute('aria-pressed', magnet);
    const count = st.draft ? st.draft.pts.length : 0;
    const text = !st.geo ? '這張圖不能畫線，請切換到 K 線。'
      : st.tool ? `<b>${INFO[st.tool].name}</b>：${INFO[st.tool].how}。${INFO[st.tool].need > 1 ? `（${count} / ${INFO[st.tool].need}）` : ''}${say ? `<br>${say}` : cursor(st)}`
      : say ? say
      : n ? `「${GROUPS[st.geo.group]}」有 ${n} 條線。點一下線可以移動、換顏色或刪除。` : '選一個工具，再到圖上點位置。';
    bar.querySelector('.dw-say').innerHTML = text + (saved ? '' : '<br><b class="up">瀏覽器不允許儲存，關掉網頁後線會消失。請先匯出備份。</b>');
  }
  const cursor = st => { const i = st.cursor && indexOf(st.geo, st.cursor); return num(i) ? `<br>目前位置：${i < st.geo.keys.length ? st.geo.label(Math.round(i)) + '　' : ''}${f(st.cursor[2], st.geo.digits)}` : ''; };
  function build(key) {
    const btns = document.querySelector(`#market [data-zoom="${key}"]`).parentNode;
    btns.insertAdjacentHTML('afterbegin', `<button class="sm" data-dw="${key}" aria-pressed="false" aria-controls="dw-${key}">畫線</button>`);
    el('c-' + key).insertAdjacentHTML('beforebegin', `<div class="dwbar" id="dw-${key}" role="group" aria-label="${KEYS[key]}畫線工具" hidden>${TOOLS.map(([name, tools]) => `<div><span class="mute">${name}</span>${tools.map(t => `<button class="sm" data-tool="${t[0]}" title="${t[3]}">${t[1]}</button>`).join('')}</div>`).join('')}
<div><span class="mute">顏色</span>${COLORS.map((c, i) => `<button class="sw" data-color="${i}" style="--c:var(${c[0]})" aria-label="${c[1]}" title="${c[1]}"></button>`).join('')}<button class="sm" data-act="magnet" title="點在 K 棒附近時，自動對準開高低收">吸附高低點</button></div>
<div><span class="mute">編輯</span><button class="sm" data-act="undo">復原</button><button class="sm" data-act="del">刪除選取</button><button class="sm" data-act="clear">清除這張圖</button><button class="sm" data-act="hide">隱藏線</button><button class="sm" data-act="out">匯出備份</button><button class="sm" data-act="in">匯入備份</button><input type="file" accept=".json,application/json" hidden></div>
<p class="dw-say" role="status"></p></div>`);
    const bar = el('dw-' + key);
    bar.onclick = e => { const b = e.target.closest('button'); if (!b) return; e.stopPropagation(); press(key, b.dataset); };
    bar.querySelector('input').onchange = e => { read(key, e.target.files[0]); e.target.value = ''; };
  }
  function toggle(key) {
    const st = S[key], bar = el('dw-' + key), card = bar.closest('.card'), zoom = card.querySelector('[data-zoom]'), full = card.classList.contains('full');
    st.open = !st.open; st.tool = st.draft = null; st.sel = -1; bar.hidden = !st.open;
    card.querySelector('[data-dw]').setAttribute('aria-pressed', st.open);
    // 打開時順便放大圖表，關掉時還原
    if (st.open ? !full : full && st.grown) zoom.click();
    st.grown = st.open && !full;
    redraw(key); status(key);
    card.scrollIntoView({ block: 'nearest' });
  }
  function press(key, { tool, color: c, act }) {
    const st = S[key], items = list(key), it = items[st.sel];
    if (tool) { st.tool = st.tool === tool ? null : tool; st.draft = st.cursor = null; st.sel = -1; st.hide = false; if (st.tool) el('c-' + key).scrollIntoView({ block: 'nearest' }); }
    if (c !== undefined) { color = +c; if (it) { remember(key); it.c = color; save(); } }
    if (act === 'magnet') magnet = !magnet;
    if (act === 'hide') { st.hide = !st.hide; st.sel = -1; }
    if (act === 'undo' && st.undo.length) { all[key] = JSON.parse(st.undo.pop()); st.sel = -1; st.draft = null; save(); }
    if (act === 'del' && it) { remember(key); items.splice(st.sel, 1); st.sel = -1; save(); }
    if (act === 'clear' && items.length) { remember(key); all[key][st.geo.group] = []; st.sel = -1; st.draft = null; save(); }
    if (act === 'out') return write();
    if (act === 'in') return el('dw-' + key).querySelector('input').click();
    redraw(key);
  }
  function write() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ kanban: 1, draw: all })], { type: 'application/json' }));
    a.download = '看板畫線備份.json'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
  }
  // 匯入時加到現有的線後面，完全相同的不重複加
  async function read(key, file) {
    if (!file) return;
    let add = 0, good = false;
    try {
      const x = JSON.parse(await file.text());
      if (x?.kanban === 1) {
        good = true;
        const more = clean(x.draw);
        for (const k in KEYS) {
          const old = JSON.stringify(all[k]); let n = 0;
          for (const g in GROUPS) { const have = new Set(all[k][g].map(i => JSON.stringify(i))); more[k][g].forEach(i => { if (!have.has(JSON.stringify(i))) { all[k][g].push(i); n++; } }); }
          if (n) { S[k].undo.push(old); add += n; }
        }
        save();
      }
    } catch { /* 不是 JSON */ }
    Object.keys(KEYS).forEach(redraw);
    el('dw-' + key).querySelector('.dw-say').textContent = good ? `已匯入 ${add} 條線${add ? '' : '，備份裡的線都已經有了'}。` : '這個檔案不是看板的畫線備份。';
  }

  /* ---------- 滑鼠與觸控 ---------- */
  function hook(key, svg) {
    const st = S[key], g = st.geo, base = { down: svg.onpointerdown, move: svg.onpointermove, up: svg.onpointerup };
    svg.style.touchAction = st.tool ? 'none' : ''; svg.style.cursor = st.tool ? 'crosshair' : '';
    if (!st.open) return;
    const at = e => { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const place = e => pick(g, ...at(e), e.pointerType === 'touch');
    svg.onpointerdown = e => {
      if (e.button > 0) return;
      const [x, y] = at(e);
      if (st.tool) {
        if (x < g.left - 4 || x > g.right + 4 || y > g.bottom + 4) return;
        svg.setPointerCapture(e.pointerId);
        st.press = { x: e.clientX, y: e.clientY, first: !st.draft };
        if (st.draft) st.draft.at = place(e); else st.draft = { pts: [], at: place(e) };
        if (st.press.first && INFO[st.tool].need > 1) { st.draft.pts.push(st.draft.at); }
        return paint(key);
      }
      const hit = e.target.closest?.('[data-di]');
      if (hit) {
        const i = +hit.dataset.di, h = i === st.sel ? e.target.dataset.h : undefined;
        svg.setPointerCapture(e.pointerId);
        st.sel = i;
        st.move = { x, y, h: h === undefined ? null : +h, from: list(key)[i].a.map(p => [...p]), old: JSON.stringify(all[key]), moved: false };
        svg.style.touchAction = 'none';
        return paint(key);
      }
      if (st.sel >= 0) { st.sel = -1; paint(key); }
      base.down?.call(svg, e);
    };
    svg.onpointermove = e => {
      if (st.move) {
        const m = st.move, it = list(key)[st.sel], [x, y] = at(e);
        if (!it) return;
        if (!m.moved && Math.hypot(x - m.x, y - m.y) < 4) return;
        m.moved = true;
        if (it.k === 'hor') it.a[0] = [m.from[0][0], m.from[0][1], place(e)[2]];
        else if (m.h !== null) it.a[m.h] = place(e);
        else {
          const di = Math.round(g.gx(x) - g.gx(m.x)), dp = g.py(y) - g.py(m.y), idx = m.from.map(p => indexOf(g, p));
          if (idx.some(i => i === null || i + di < 0)) return;
          it.a = m.from.map((p, k) => anchor(g, idx[k] + di, p[2] + dp));
        }
        return paint(key);
      }
      base.move?.call(svg, e);
      if (!st.tool) return;
      // 畫線時收起提示框才不會擋住圖，改在說明文字顯示目前的位置
      svg.nextElementSibling.hidden = true;
      st.cursor = place(e);
      if (st.draft) { st.draft.at = st.cursor; paint(key); } else status(key);
    };
    svg.onpointerup = e => {
      if (st.move) {
        if (st.move.moved) { st.undo.push(st.move.old); if (st.undo.length > 50) st.undo.shift(); save(); }
        st.move = null; svg.style.touchAction = '';
        return redraw(key);
      }
      if (st.tool && st.draft && st.press) {
        const p = st.press, need = INFO[st.tool].need;
        st.press = null; st.draft.at = place(e);
        // 第一下只是點一下：等第二下。按住拖曳：放開的地方就是第二點
        if (p.first && need > 1 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 8) return paint(key);
        if (!same(st.draft.pts.at(-1), st.draft.at)) st.draft.pts.push(st.draft.at);
        if (st.draft.pts.length === need) {
          remember(key); list(key).push({ k: st.tool, c: color, a: st.draft.pts }); save();
          st.sel = list(key).length - 1; st.tool = st.draft = null;
          return redraw(key);
        }
        return paint(key);
      }
      base.up?.call(svg, e);
    };
    svg.onpointercancel = e => { if (st.move) { list(key)[st.sel].a = st.move.from; st.move = null; paint(key); } st.press = null; base.up?.call(svg, e); };
  }
  const same = (a, b) => a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

  document.addEventListener('keydown', e => {
    const key = Object.keys(KEYS).find(k => S[k].open && (S[k].tool || S[k].sel >= 0));
    if (!key || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') { S[key].tool = S[key].draft = null; S[key].sel = -1; redraw(key); }
    if ((e.key === 'Delete' || e.key === 'Backspace') && S[key].sel >= 0) { e.preventDefault(); press(key, { act: 'del' }); }
  });
  // 另一個分頁改了線，這裡跟著更新
  window.addEventListener('storage', e => { if (e.key !== STORE) return; load(); for (const k in KEYS) { S[k].sel = -1; S[k].undo = []; redraw(k); } });
  Object.keys(KEYS).forEach(build);
  document.getElementById('market').addEventListener('click', e => { const b = e.target.closest('[data-dw]'); if (b) { e.stopPropagation(); toggle(b.dataset.dw); } }, true);

  return {
    // 圖表畫完後呼叫，把線疊上去。geo 見 locate 上方的說明
    attach(key, svg, geo) {
      const st = S[key], old = st.geo?.group;
      st.geo = geo;
      if (old !== geo.group) { st.sel = -1; st.draft = null; }
      hook(key, svg); paint(key);
    },
    detach(key) { const st = S[key]; if (!st.geo) return; st.geo = null; st.draft = null; st.sel = -1; status(key); },
    // 量度目標會超出目前的價格範圍，讓圖表多留一點空間
    room(key, group, lo, hi) {
      if (S[key].hide) return [];
      const span = hi - lo;
      return all[key][group].filter(i => i.k === 'tgt').map(i => i.a[2][2] + i.a[1][2] - i.a[0][2]).filter(p => p > lo - span * .5 && p < hi + span * .5);
    },
    open: key => S[key].open,
  };
})();
