// 画面左上の間取りの小さい地図。いまの部屋を橙で塗り、現在地と向き（橙の点と光の扇）・歩いた跡（点線）を出す。
// 地図を押すとそこへ移動する（「360度の写真」の印を出しているときは、地点の点を押すと360度写真へ）。
// 2026-11-13 新規、2026-11-16 紺地・左上・部屋塗り・跡に作り直し（v1）。
// v2（2026-12-06 WP13）: 下地を販売図面の写真から、図面の多角形から canvas に描くくっきりした地図に替えた。
//   （WP13 の描き方: 部屋 = 白に近い面、壁 = 濃い色の厚みの帯、窓 = 外壁の帯に水色。WP28 で下のとおり替えた）。物件ごとの値は持たない（図面から描く）。
//   WP28（2026-12-06）: 依頼者「もっとデザインおしゃれにしたい」「透明と白みたいな」→ 画面の上の物と同じ「透明＋白」のすりガラス（index.html の --glass の変数）。
//   板 = ぼかし＋ごく薄い白（その下にごく薄い暗さ）、縁は細い半透明の白。部屋 = ごく薄い白の塗り、壁 = 部屋ごとの縁の細い白線（画面で 1.5px・拡大で 2px。
//   部屋どうしのすき間＝壁の厚みと柱・PS の空きは塗らない）、扉・開口 = 白線の切れ目（2つの部屋の間は部屋の塗りでつなぐ）、窓 = 白に近い水色の細い線。
//   今いる部屋 = 白を少し濃く＋白く光る縁、現在地 = 白い点と白の光の扇、歩いた跡 = 白の点線、部屋名 = 白の小さい字（薄い影つき）。
//   図面: config.json の minimap.plan（plan_v2.json → 無ければ plan.json の順に読む）の rooms.<ID>.poly（px）と openings、
//         minimap.transform（transform.json: mm = (px - origin_px) * scale_mm_per_px を snap_mm で丸め）で mm に直す。
// viewer.js から await createMinimap() を1回呼び、毎フレーム update() を呼ぶ。?nomap で出さない。
const FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN",sans-serif';
const PAD = 4, HEAD = 16;                        // 板の余白と見出しの高さ
const FAN_HALF = (33 * Math.PI) / 180;           // 扇形: 開き 66°
const FAN_M = 1.2;                               // 扇の長さ（m）
const HEAD_DEFAULT = '図面（押すと移動）';
const TRAIL_STEP = 0.15, TRAIL_CUT = 0.6, TRAIL_MAX = 400; // m, m, 点の数
const NS = 'http://www.w3.org/2000/svg';
const MARGIN_MM = 150;                           // 外壁の帯の外の余白
// WP28: 透明＋白（すりガラス）。板の色・ぼかし・縁は index.html の CSS 変数（無いページでも読めるように既定の値を添える）
const WALL = 'rgba(255,255,255,.92)', ROOM = 'rgba(255,255,255,.10)', WIN = '#d4efff', NAME = 'rgba(255,255,255,.96)';
const NAME_SHADOW = 'rgba(0,0,0,.55)';           // 部屋名の薄い影（明るい壁の前でも読めるように）
const LINE_PX = 1.5, LINE_PX_ZOOM = 2;           // 壁・窓の線の太さ（画面の px。拡大のとき）
const GLASS_CSS = 'background:var(--glass,rgba(0,0,0,.34));-webkit-backdrop-filter:var(--glass-blur,blur(14px));backdrop-filter:var(--glass-blur,blur(14px));'
  + 'border:var(--glass-line,1px solid rgba(255,255,255,.62));box-shadow:var(--glass-shadow,0 4px 18px rgba(0,0,0,.16));'
  + 'text-shadow:var(--ui-text-shadow,0 1px 2px rgba(0,0,0,.55))';

// map: config.json の minimap。{ plan: URL か [URL,...], transform: URL, names?: { <部屋ID>: 表示名 }, width?: { pc, touch } }
// marksOn(): 地点の印を出しているか（出しているときだけ地図にも地点の点を出し、押すと360度写真へ）
export async function createMinimap({ camera, walker, state, pano, isTouch, qs, map, storageKey, spotsUrl = './pano/spots.json', marksOn = () => true }) {
  const $ = (id) => document.getElementById(id);
  if (!map || !map.plan || !map.transform) throw new Error('config.json の minimap が足りない（plan, transform）');
  const fetchJson = async (u) => { const r = await fetch(u, { cache: 'no-cache' }); if (!r.ok) throw new Error(`${u} HTTP ${r.status}`); return r.json(); };
  let plan = null;
  for (const u of [].concat(map.plan)) {
    try { plan = await fetchJson(u); break; } catch (e) { console.warn('図面を読めなかった。次を試す', u, e); }
  }
  if (!plan) throw new Error('図面（plan_v2.json / plan.json）を読めなかった');
  const tf = await fetchJson(map.transform);
  const O = tf.origin_px || [0, 0], S = Number(tf.scale_mm_per_px || plan.scale_mm_per_px), SNAP = Number(tf.snap_mm || 0);
  if (!(S > 0)) throw new Error('transform.json の scale_mm_per_px が無い');
  const snap = (v) => (SNAP > 0 ? Math.round(v / SNAP) * SNAP : v);
  const toMM = (p) => [snap((p[0] - O[0]) * S), snap((p[1] - O[1]) * S)];
  const EXT = Number(plan.ext_wall_mm) > 0 ? Number(plan.ext_wall_mm) : 250;

  // ---- 部屋（mm の多角形）----
  const names = map.names || {};
  const prs = plan.rooms || {};
  const ROOMS = (Array.isArray(prs) ? prs.map((r) => [r.id, r]) : Object.entries(prs))
    .filter(([, r]) => r && Array.isArray(r.poly) && r.poly.length >= 3)
    .map(([id, r]) => ({ id, name: String(names[id] || r.name || id), poly: r.poly.map(toMM) }));
  if (!ROOMS.length) throw new Error('図面に部屋（rooms.<ID>.poly）が無い');
  for (const r of ROOMS) {
    const xs = r.poly.map((p) => p[0]), ys = r.poly.map((p) => p[1]);
    r.bb = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    r.area = Math.abs(r.poly.reduce((a, p, i) => { const q = r.poly[(i + 1) % r.poly.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
  }
  ROOMS.sort((a, b) => a.area - b.area); // 小さい部屋を先に判定
  const byId = new Map(ROOMS.map((r) => [r.id, r]));
  const OPS = (Array.isArray(plan.openings) ? plan.openings : []).filter((o) => o && o.a && o.b).map((o) => ({ ...o, a: toMM(o.a), b: toMM(o.b) }));
  let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
  for (const r of ROOMS) { X0 = Math.min(X0, r.bb[0]); Y0 = Math.min(Y0, r.bb[1]); X1 = Math.max(X1, r.bb[2]); Y1 = Math.max(Y1, r.bb[3]); }
  X0 -= EXT + MARGIN_MM; Y0 -= EXT + MARGIN_MM; X1 += EXT + MARGIN_MM; Y1 += EXT + MARGIN_MM;
  // v1 の画素の式（u = U0 + x_mm * PPM）をそのまま使うため、「画像」を mm 単位の仮の画像とみなす
  const IMG_W = X1 - X0, IMG_H = Y1 - Y0, PPM = 1, U0 = -X0, V0 = -Y0;
  const KEY = storageKey || 'viewer_map_zoom';
  const CAPTURE = qs.has('capture'); // 歩く動画のコマ撮り: 見出しは部屋名だけ（「押すと移動」は出さない）・いつも小さい地図
  const WPC = Number(map.width && map.width.pc) || 240, WTOUCH = Number(map.width && map.width.touch) || 170;
  let zoom = false;
  try { zoom = !CAPTURE && localStorage.getItem(KEY) === '1'; } catch (e) { /* 使えなくても動く */ }

  // ---- 多角形の道具（mm）----
  function inPoly(poly, x, y) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }
  // 点から、左右・上下の辺までの空き（mm）。部屋名の置き場所と大きさを決めるのに使う
  function clearance(poly, x, y) {
    let l = Infinity, r = Infinity, u = Infinity, d = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
      if (Math.abs(ax - bx) < 1e-6 && y >= Math.min(ay, by) && y <= Math.max(ay, by)) { if (ax <= x) l = Math.min(l, x - ax); else r = Math.min(r, ax - x); }
      if (Math.abs(ay - by) < 1e-6 && x >= Math.min(ax, bx) && x <= Math.max(ax, bx)) { if (ay <= y) u = Math.min(u, y - ay); else d = Math.min(d, ay - y); }
    }
    return { hx: Math.min(l, r), hy: Math.min(u, d) };
  }
  // 部屋名の置き場所: 部屋の中の格子点のうち、横の空きを広く取れる所
  for (const r of ROOMS) {
    let best = null;
    const [bx0, by0, bx1, by1] = r.bb, N = 24;
    for (let i = 0; i <= N; i++) for (let j = 0; j <= N; j++) {
      const x = bx0 + ((bx1 - bx0) * (i + 0.5)) / (N + 1), y = by0 + ((by1 - by0) * (j + 0.5)) / (N + 1);
      if (!inPoly(r.poly, x, y)) continue;
      const c = clearance(r.poly, x, y), sc = Math.min(c.hx, 3 * c.hy);
      if (!best || sc > best.sc) best = { x, y, hx: c.hx, hy: c.hy, sc };
    }
    r.label = best;
  }
  // 開口（扉・開口・窓）の位置の部屋の縁（mm）。開口は壁の上の2点 a-b。o.rooms の部屋ごとに、開口の線の近く（外壁の厚み＋150mm 以内）で
  // 開口の幅と重なる平行な辺を探し、その位置（pos）と部屋の内側の向き（inner = ±1）を返す。
  function openingEdges(o) {
    const vert = Math.abs(o.a[0] - o.b[0]) < Math.abs(o.a[1] - o.b[1]); // 縦の壁（x が一定）
    const k = vert ? 0 : 1, m = vert ? 1 : 0;
    const c = (o.a[k] + o.b[k]) / 2;
    const s0 = Math.min(o.a[m], o.b[m]), s1 = Math.max(o.a[m], o.b[m]), mid = (s0 + s1) / 2;
    const edges = [];
    for (const rid of (o.rooms || [])) {
      const r = byId.get(rid); if (!r) continue;
      let best = null;
      for (let i = 0; i < r.poly.length; i++) {
        const p = r.poly[i], q = r.poly[(i + 1) % r.poly.length];
        if (Math.abs(p[k] - q[k]) > 1e-6) continue;
        if (Math.min(p[m], q[m]) > s1 - 1 || Math.max(p[m], q[m]) < s0 + 1) continue;
        const d = Math.abs(p[k] - c); if (d > EXT + 150) continue;
        if (!best || d < best.d) best = { d, pos: p[k] };
      }
      if (!best) continue;
      const at = (t) => (vert ? inPoly(r.poly, best.pos + t, mid) : inPoly(r.poly, mid, best.pos + t));
      const inner = at(30) ? 1 : at(-30) ? -1 : (best.pos >= c ? 1 : -1);
      if (!edges.some((e) => Math.abs(e.pos - best.pos) < 1 && e.inner === inner)) edges.push({ pos: best.pos, inner });
    }
    return { vert, s0, s1, edges };
  }

  // ---- 板 ----
  const box = document.createElement('div');
  box.id = 'minimap';
  box.style.cssText = `position:fixed;left:12px;top:12px;z-index:5;border-radius:12px;${GLASS_CSS};
    padding:${PAD}px;box-sizing:content-box;touch-action:none;color:#fff;font-family:${FONT}`;
  const head = document.createElement('div');
  head.id = 'minimap-head';
  // 見出し: 「部屋名・押すと移動」。入りきらないとき（スマホの縦長など）は部屋名だけにする（WP28）。左の拡大ボタンと重ならないよう左右に空きを取る
  let headFull = CAPTURE ? '間取り' : HEAD_DEFAULT, headShort = CAPTURE ? '間取り' : '図面';
  head.textContent = headFull;
  head.style.cssText = `height:${HEAD}px;line-height:${HEAD}px;font-size:11px;font-weight:400;letter-spacing:.06em;text-align:center;white-space:nowrap;overflow:hidden;
    text-overflow:ellipsis;padding:0 ${HEAD + 2}px;box-sizing:border-box;pointer-events:none`;
  function fitHead() {
    head.textContent = headFull;
    if (headShort !== headFull && head.scrollWidth > head.clientWidth + 0.5) head.textContent = headShort;
  }
  const zb = document.createElement('button');
  zb.id = 'minimap-zoom';
  zb.textContent = '⤢'; zb.setAttribute('aria-label', '図面を拡大・縮小');
  zb.style.cssText = `position:absolute;left:${PAD}px;top:${PAD}px;width:${HEAD}px;height:${HEAD}px;padding:0;border:0;border-radius:4px;
    background:rgba(255,255,255,.2);color:#fff;font:12px/${HEAD}px ${FONT};cursor:pointer`;
  const cv = document.createElement('canvas'); // 下地（図面から描く）
  cv.id = 'minimap-base';
  cv.style.cssText = 'display:block;pointer-events:none';
  const svg = document.createElementNS(NS, 'svg');
  svg.id = 'minimap-svg';
  svg.style.cssText = `position:absolute;left:${PAD}px;top:${PAD + HEAD}px;pointer-events:none;overflow:hidden`;
  const mk = (tag, attrs, parent = svg) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.appendChild(e); return e; };
  const defs = mk('defs', {});
  const grad = mk('radialGradient', { id: 'minimap-fan-grad', gradientUnits: 'userSpaceOnUse', cx: 0, cy: 0, r: 30 }, defs);
  mk('stop', { offset: '0', 'stop-color': '#ffffff', 'stop-opacity': '0.78' }, grad);
  mk('stop', { offset: '1', 'stop-color': '#ffffff', 'stop-opacity': '0' }, grad);
  // 今いる部屋: 白を少し濃く塗り、縁を白く光らせる（WP28。橙はやめた）
  const roomPath = mk('path', { id: 'minimap-room', fill: 'rgba(255,255,255,.24)', stroke: 'rgba(255,255,255,.98)', 'stroke-width': 1.8, visibility: 'hidden' });
  roomPath.style.filter = 'drop-shadow(0 0 3px rgba(255,255,255,.85))';
  const trail = mk('path', { id: 'minimap-trail', fill: 'none', stroke: 'rgba(255,255,255,.85)', 'stroke-width': 1.4, 'stroke-dasharray': '3 3', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  const gSpots = mk('g', {});
  const ring = mk('circle', { r: 8, fill: 'none', stroke: '#ffffff', 'stroke-width': 2, visibility: 'hidden' });
  const fan = mk('path', { id: 'minimap-fan', fill: 'url(#minimap-fan-grad)', stroke: 'none' });
  const me = mk('circle', { id: 'minimap-me', r: 4.5, fill: '#ffffff', stroke: 'rgba(0,0,0,.4)', 'stroke-width': 1 });
  me.style.filter = 'drop-shadow(0 0 3px rgba(255,255,255,.9))';
  const bad = mk('circle', { r: 7, fill: 'rgba(220,30,30,.35)', stroke: '#ff6a6a', 'stroke-width': 2, visibility: 'hidden' });
  box.append(head, zb, cv, svg);
  document.body.appendChild(box);

  // 暗転用（移動の瞬間だけ。操作は受けない）
  const fade = document.createElement('div');
  fade.style.cssText = 'position:fixed;inset:0;background:#000;opacity:0;pointer-events:none;z-index:4;transition:opacity .075s linear';
  document.body.appendChild(fade);

  // ---- 下地を描く（大きさが変わるたび。mm の座標で描いて、文字だけ画素の座標で描く）----
  let iw = 0, ih = 0, sc = 1;
  function drawBase(w, h) {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    const g = cv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cv.width, cv.height);
    const k = sc * dpr;
    g.setTransform(k, 0, 0, k, U0 * k, V0 * k);
    const path = (poly) => { g.beginPath(); poly.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath(); };
    // 部屋の面（ごく薄い白）→ 部屋ごとの縁を細い白線（v1 の map.png と同じ描き方）。外・壁の厚み・柱や PS の空きは塗らない（すりガラスの板が透ける）
    const lw = (zoom ? LINE_PX_ZOOM : LINE_PX) / sc; // 線の太さ（mm）
    g.fillStyle = ROOM;
    for (const r of ROOMS) { path(r.poly); g.fill(); }
    g.strokeStyle = WALL; g.lineWidth = lw; g.lineJoin = 'miter'; g.miterLimit = 4;
    for (const r of ROOMS) { path(r.poly); g.stroke(); }
    // 開口の幅 s0〜s1、壁に直交する向きの t0〜t1 の帯を塗る（color = null は消す。部屋の塗りが半透明なので、重ね塗りせずいったん消してから塗る）
    const band = (w, t0, t1, color) => {
      const a = Math.min(t0, t1), b = Math.max(t0, t1);
      if (color === null) { g.globalCompositeOperation = 'destination-out'; g.fillStyle = '#000'; } else g.fillStyle = color;
      if (w.vert) g.fillRect(a, w.s0, b - a, w.s1 - w.s0); else g.fillRect(w.s0, a, w.s1 - w.s0, b - a);
      g.globalCompositeOperation = 'source-over';
    };
    for (const o of OPS) {
      const w = openingEdges(o);
      if (!w.edges.length) continue;
      if (o.kind === 'door' || o.kind === 'open') {
        // 扉・開口: 白線を切る。2つの部屋の間は壁の厚みごと部屋の塗りでつなぐ。片側だけ部屋（外への扉）は線を消して内側半分だけ部屋の塗りに
        if (w.edges.length >= 2) {
          const ps = w.edges.map((e) => e.pos);
          band(w, Math.min(...ps) - lw, Math.max(...ps) + lw, null);
          band(w, Math.min(...ps) - lw, Math.max(...ps) + lw, ROOM);
        } else {
          const e = w.edges[0];
          band(w, e.pos - e.inner * lw, e.pos + e.inner * lw, null);
          band(w, e.pos, e.pos + e.inner * lw, ROOM);
        }
      } else if (o.kind === 'window') {
        // 窓: 部屋の縁の白線の上に水色の細い線
        g.strokeStyle = WIN; g.lineWidth = lw; g.lineCap = 'butt';
        for (const e of w.edges) {
          g.beginPath();
          if (w.vert) { g.moveTo(e.pos, w.s0); g.lineTo(e.pos, w.s1); } else { g.moveTo(w.s0, e.pos); g.lineTo(w.s1, e.pos); }
          g.stroke();
        }
      }
    }
    // 部屋名（入りきらないときは小さく → それでも無理なら部屋の ID → それでも無理なら出さない）
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = NAME;
    g.shadowColor = NAME_SHADOW; g.shadowBlur = 2 * dpr; g.shadowOffsetY = 0.5 * dpr;
    const fmax = zoom ? 12 : 10, fmin = 7;
    for (const r of ROOMS) {
      const L = r.label; if (!L) continue;
      const availW = 2 * L.hx * sc * 0.92, availH = 2 * L.hy * sc * 0.9;
      let done = false;
      for (const text of [r.name, r.id]) {
        for (let f = fmax; f >= fmin && !done; f--) {
          g.font = `400 ${f}px ${FONT}`;
          if (g.measureText(text).width <= availW && f * 1.15 <= availH) { g.fillText(text, (U0 + L.x) * sc, (V0 + L.y) * sc); done = true; }
        }
        if (done) break;
      }
    }
  }
  // ---- 大きさと置き場所 ----
  const mmToPx = (xm, zm) => [(U0 + xm * 1000 * PPM) * sc, (V0 + zm * 1000 * PPM) * sc];
  const pxToM = (px, py) => [(px / sc - U0) / PPM / 1000, (py / sc - V0) / PPM / 1000];
  const spotsMap = []; // { id, x, z(m), el }

  function size(maxH) {
    let w = (isTouch ? WTOUCH : WPC) * (zoom ? 2 : 1);
    w = Math.min(w, innerWidth * (zoom ? 0.9 : 0.45)) - 2 * PAD;
    let h = (w * IMG_H) / IMG_W;
    const lim = maxH - 2 * PAD - HEAD;
    if (h > lim) { h = Math.max(40, lim); w = (h * IMG_W) / IMG_H; }
    return [w, h];
  }
  const rectsOverlap = (a, b, m = 4) => a.right > b.left - m && a.left < b.right + m && a.bottom > b.top - m && a.top < b.bottom + m;
  const dbgEl = $('debug'), helpEl = $('help'), barEl = $('bar');
  let sig = '';
  function layout() {
    // 左上。?debug のときは #debug の下、拡大中は右上のボタンの列（#bar）の下へずらす
    let top = 12;
    if (zoom) top = barEl ? Math.max(48, barEl.getBoundingClientRect().bottom + 8) : 48;
    if (dbgEl && getComputedStyle(dbgEl).display !== 'none') top = Math.max(top, dbgEl.getBoundingClientRect().bottom + 8);
    box.style.top = top + 'px';
    const [w, h] = size(Math.min(innerHeight * (zoom ? 0.8 : 0.46), innerHeight - top - 12));
    iw = w; ih = h; sc = w / IMG_W;
    drawBase(w, h);
    svg.setAttribute('width', w); svg.setAttribute('height', h);
    box.style.width = w + 'px';
    box.style.height = (h + HEAD) + 'px';
    fitHead();
    const on = marksOn();
    for (const s of spotsMap) { const [px, py] = mmToPx(s.x, s.z); s.el.setAttribute('cx', px); s.el.setAttribute('cy', py); }
    gSpots.setAttribute('visibility', on ? 'visible' : 'hidden');
    drawRoom(); drawTrail();
    if (helpEl) {
      helpEl.style.top = '';
      if (rectsOverlap(box.getBoundingClientRect(), helpEl.getBoundingClientRect())) helpEl.style.top = (box.getBoundingClientRect().bottom + 8) + 'px';
    }
    last.k = ''; // 位置の描き直しを強制
  }
  function sigNow() {
    return [innerWidth, innerHeight, zoom, pano ? pano.mode : '', marksOn() ? 1 : 0, dbgEl ? dbgEl.style.display + (qs.has('debug') ? dbgEl.offsetHeight : '') : '', helpEl ? helpEl.textContent.length : ''].join('|');
  }

  // ---- 部屋の塗り ----
  let room = null; // ROOMS の要素
  function roomAt(xm, zm) {
    const x = xm * 1000, y = zm * 1000;
    for (const r of ROOMS) if (x >= r.bb[0] && x <= r.bb[2] && y >= r.bb[1] && y <= r.bb[3] && inPoly(r.poly, x, y)) return r;
    return null;
  }
  function drawRoom() {
    if (!room) { roomPath.setAttribute('visibility', 'hidden'); return; }
    let d = '';
    room.poly.forEach((p, i) => { const [px, py] = mmToPx(p[0] / 1000, p[1] / 1000); d += (i ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1); });
    roomPath.setAttribute('d', d + 'Z'); roomPath.setAttribute('visibility', 'visible');
  }
  function setRoom(r) {
    if (!r || r === room) return;
    room = r; headFull = CAPTURE ? r.name : r.name + '・押すと移動'; headShort = r.name; fitHead(); drawRoom();
  }

  // ---- 歩いた跡（m。線ごとの配列）----
  let segs = [], nPts = 0;
  let lastPt = null;
  function drawTrail() {
    let d = '';
    for (const sg of segs) {
      if (sg.length < 2) continue;
      sg.forEach((p, i) => { const [px, py] = mmToPx(p[0], p[1]); d += (i ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1); });
    }
    trail.setAttribute('d', d);
  }
  function addTrail(x, z) {
    if (lastPt) {
      const dd = Math.hypot(x - lastPt[0], z - lastPt[1]);
      if (dd < TRAIL_STEP) return;
      if (dd >= TRAIL_CUT) segs.push([]);
    } else segs.push([]);
    segs[segs.length - 1].push([x, z]); lastPt = [x, z]; nPts++;
    while (nPts > TRAIL_MAX) {
      segs[0].shift(); nPts--;
      if (!segs[0].length) segs.shift();
    }
    drawTrail();
  }

  // ---- 地点（spots.json の全地点。印を出しているときだけ見せる）----
  fetch(spotsUrl).then((r) => r.json()).then((d) => {
    for (const s of d.spots) {
      const el = document.createElementNS(NS, 'circle');
      el.setAttribute('r', 4); el.setAttribute('fill', 'rgba(255,255,255,.8)'); el.setAttribute('stroke', 'rgba(0,0,0,.35)'); el.setAttribute('stroke-width', 1);
      gSpots.appendChild(el);
      spotsMap.push({ id: s.id, x: s.pos_mm[0] / 1000, z: s.pos_mm[1] / 1000, el });
    }
    layout();
  }).catch((e) => console.warn('図面の地点を読めなかった', e));

  // ---- 毎フレーム ----
  const dirVec = camera.position.clone(); // getWorldDirection の受け皿（Vector3）
  const last = { px: -99, py: -99, a: -99, k: '' };
  // 動いたかどうかは、描き直しとは別の基準点で測る（2026-12-06: 1コマの動きが 0.5px 未満で向きも変わっていると、
  // 描き直しのたびに基準点が進んで「動いた」にならず、部屋の塗りと歩いた跡が更新されなかった）
  const lastMv = { px: -99, py: -99 };
  let ang = 0;
  function update() {
    const sg = sigNow();
    if (sg !== sig) { sig = sg; layout(); }
    if (!iw) return;
    const inPano = pano && pano.mode === 'pano' && pano.current;
    const cx = inPano ? pano.current.x : camera.position.x, cz = inPano ? pano.current.z : camera.position.z;
    camera.getWorldDirection(dirVec);
    if (Math.hypot(dirVec.x, dirVec.z) > 1e-3) ang = Math.atan2(dirVec.z, dirVec.x);
    const [px, py] = mmToPx(cx, cz);
    const deg = (ang * 180) / Math.PI;
    let dA = Math.abs(deg - last.a); if (dA > 180) dA = 360 - dA;
    const cur = inPano ? String(pano.current.id) : '';
    const k = cur;
    if (Math.hypot(px - last.px, py - last.py) < 0.5 && dA < 0.5 && k === last.k) return;
    const moved = Math.hypot(px - lastMv.px, py - lastMv.py) >= 0.5;
    if (moved) { lastMv.px = px; lastMv.py = py; }
    last.px = px; last.py = py; last.a = deg; last.k = k;
    // 写真へ飛ぶ・戻る動き（wait/move/back）は歩いた跡に入れず、線を切る
    const flying = pano && pano.mode !== '3d' && pano.mode !== 'pano';
    if (moved) { setRoom(roomAt(cx, cz)); if (flying) lastPt = null; else addTrail(cx, cz); }
    me.setAttribute('cx', px); me.setAttribute('cy', py);
    const R = FAN_M * 1000 * PPM * sc;
    grad.setAttribute('cx', px); grad.setAttribute('cy', py); grad.setAttribute('r', R);
    const a1 = ang - FAN_HALF, a2 = ang + FAN_HALF;
    fan.setAttribute('d', `M${px} ${py}L${px + R * Math.cos(a1)} ${py + R * Math.sin(a1)}A${R} ${R} 0 0 1 ${px + R * Math.cos(a2)} ${py + R * Math.sin(a2)}Z`);
    const hs = spotsMap.find((s) => String(s.id) === cur);
    if (hs) { ring.setAttribute('cx', hs.el.getAttribute('cx')); ring.setAttribute('cy', hs.el.getAttribute('cy')); ring.setAttribute('visibility', 'visible'); }
    else ring.setAttribute('visibility', 'hidden');
  }
  // ---- 押したとき ----
  let busy = false;
  const valid = (x, z) => { // 体が入る空いた床か（Walker の置き方と押し戻しをそのまま使い、位置は元に戻す）
    const p = walker.pos, sx = p.x, sy = p.y, sz = p.z;
    let ok = false;
    if (walker.place(x, z)) {
      const bx = p.x, bz = p.z;
      walker._pushOut();
      ok = Math.hypot(p.x - bx, p.z - bz) < 0.02 && walker.floorAt(p.x, p.z, p.y) !== null;
    }
    p.set(sx, sy, sz);
    return ok;
  };
  function findFree(x, z) {
    if (valid(x, z)) return [x, z];
    const c = [];
    for (let i = -6; i <= 6; i++) for (let j = -6; j <= 6; j++) { const d = Math.hypot(i, j) * 0.1; if (d > 0 && d <= 0.6 + 1e-6) c.push([d, x + i * 0.1, z + j * 0.1]); }
    c.sort((a, b) => a[0] - b[0]);
    for (const [, cx, cz] of c) if (valid(cx, cz)) return [cx, cz];
    return null;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function teleport(x, z) {
    fade.style.opacity = '1'; await sleep(80);
    if (walker.place(x, z)) { state.dispY = walker.pos.y; }
    state.target = null; state.vel.set(0, 0);
    fade.style.opacity = '0';
  }
  function flashBad(px, py) {
    bad.setAttribute('cx', px); bad.setAttribute('cy', py); bad.setAttribute('visibility', 'visible');
    setTimeout(() => bad.setAttribute('visibility', 'hidden'), 700);
  }
  async function press(cx, cy) {
    if (busy) return;
    const r = cv.getBoundingClientRect();
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return;
    const px = cx - r.left, py = cy - r.top;
    // 地点の点に近ければ360度写真へ（印を出しているときだけ）
    let best = null, bd = 14;
    if (marksOn()) for (const s of spotsMap) { const [sx, sy] = mmToPx(s.x, s.z); const d = Math.hypot(sx - px, sy - py); if (d <= bd) { bd = d; best = s; } }
    if (best) {
      if (!pano || pano.mode === 'wait' || pano.mode === 'move' || pano.mode === 'back') return;
      const sp = pano.byId.get(best.id);
      if (sp) pano.goTo(sp);
      return;
    }
    if (pano && pano.mode !== '3d' && pano.mode !== 'pano') return; // 動いている最中
    const [mx, mz] = pxToM(px, py);
    busy = true;
    try {
      if (pano && pano.mode === 'pano') {
        pano.back();
        const t0 = performance.now();
        while (pano.mode !== '3d') { if (performance.now() - t0 > 3000) return; await sleep(50); }
      }
      const f = findFree(mx, mz);
      if (!f) { flashBad(px, py); return; }
      await teleport(f[0], f[1]);
    } finally { busy = false; }
  }

  // ---- 入力（地図の上の操作は下へ伝えない）----
  let down = null;
  const stop = (e) => e.stopPropagation();
  for (const t of ['pointermove', 'click', 'dblclick', 'touchstart', 'touchmove', 'touchend', 'wheel', 'mousedown', 'mouseup']) box.addEventListener(t, stop);
  box.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
  box.addEventListener('pointerdown', (e) => { e.stopPropagation(); if (e.target === zb) return; down = { id: e.pointerId, x: e.clientX, y: e.clientY }; e.preventDefault(); });
  box.addEventListener('pointerup', (e) => {
    e.stopPropagation();
    if (!down || down.id !== e.pointerId) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y); down = null;
    if (moved < 8) press(e.clientX, e.clientY);
  });
  box.addEventListener('pointercancel', () => { down = null; });
  zb.addEventListener('click', (e) => {
    e.stopPropagation();
    zoom = !zoom;
    try { localStorage.setItem(KEY, zoom ? '1' : '0'); } catch (err) { /* 使えなくても動く */ }
    sig = ''; layout();
  });
  addEventListener('resize', () => { sig = ''; });

  const api = { update, box, press, layout, findFree, valid, spots: spotsMap, rooms: ROOMS, get zoom() { return zoom; } };
  if (qs.has('debug')) window.__map = api;
  layout();
  return api;
}
