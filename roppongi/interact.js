// v2（2026-12-06 WP13）: 収納と部屋の扉の開け閉め。
//  収納（storages.json の1件 = 1つの収納）:
//   ・近く（anchor から水平 2.5m 以内・収納の前の側・画面に見えていて壁に隠れていない）に来たら、anchor の画面位置に「開ける／閉める」のボタン
//   ・右上の「収納」の一覧から選ぶと、その前（anchor から normal 方向に 1.6m・目の高さ・収納を向く）へ 0.8 秒で移動して開ける
//     （途中に壁があるときは歩かずに暗転して移る）
//   ・扉（leaf_<収納id>_*）を押しても、その収納全体を開け閉め
//   ・扉は leaves[].node のノードを、親の Y 軸まわりに open_deg だけ回す（0.6 秒。開けるときは 0.08 秒ずつずらして順に）
//  部屋の扉（door_* = 閉じている板 / leaf_* = 開いている板。収納の扉は除く）:
//   ・押すと開け閉め。閉じている板は 90° 開く、開いている板は 90° 戻して閉じる（決め方は analyzeDoor の説明と README）
//   ・開いている間は当たり判定から外し、閉じたら当たり判定に入れる（Walker.setCollider / refreshBoxes）
//  WP37（2026-12-08）: 部屋の扉は始めは全部閉じる（config.json の doors.start、?doors=open で WP36 までの見え方）。
//   床を押して歩くとき・歩く動画の道筋（tools/capture.mjs が出来事を足す）では、通り道の閉じた扉を通る前に開ける（下の「WP37」）。
// DOM を使う所は createInteract の中だけ。resolveStorages / findRoomDoors / analyzeDoor / applyDoorsStart / doorsCrossed / tourDoorEvents は node の試験からも呼ぶ。
import * as THREE from 'three';

const DUR = 0.6, STAGGER = 0.08, WALK_T = 0.8;
const NEAR_M = 2.5, FRONT_M = 1.6, FRONT_MIN_M = 0.7, BTN_ABOVE_TOP_M = 0.1;
const HOLD_M = 1.2; // WP37: 床を押して歩くとき、通り道の閉じた扉がこれより近ければ、開き終わるまで歩き出さない（開く板に当たらないように）
const ease = (t) => { t = Math.max(0, Math.min(1, t)); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
const YAXIS = new THREE.Vector3(0, 1, 0);
const D2R = Math.PI / 180;

// glb の元の名前（GLTFLoader は node.userData.name に元の名前を残し、重なると name に _1 を付ける）→ ノード
export function nodeIndex(root) {
  const map = new Map();
  root.traverse((o) => { const n = o.userData && o.userData.name; if (n && !map.has(n)) map.set(n, o); });
  root.traverse((o) => { if (o.name && !map.has(o.name)) map.set(o.name, o); });
  return map;
}

const meshesOf = (obj) => { const a = []; obj.traverse((o) => { if (o.isMesh) a.push(o); }); return a; };

// 回す板（扉1枚）。q0 = 読み込んだときの回転、cur = そこから足した角度（度）
function makeLeaf(obj) {
  return { obj, name: obj.userData.name || obj.name, q0: obj.quaternion.clone(), cur: 0, anim: null, meshes: meshesOf(obj) };
}
function setAngle(leaf, deg) {
  leaf.cur = deg;
  leaf.obj.quaternion.setFromAxisAngle(YAXIS, deg * D2R).multiply(leaf.q0); // 親の Y 軸まわり（原点 = 蝶番）
  // WP37: 世界の行列もすぐ直す（描かずに進めるコマ撮りの確かめ check()・seek() では描画が行列を直さないので、レイが古い姿勢＝閉じた扉に当たっていた）
  leaf.obj.updateMatrixWorld(true);
}

// storages.json → 収納の一覧。見つからないノードは missing に入れる
export function resolveStorages(root, list, index = nodeIndex(root)) {
  const out = [], missing = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (!s || !s.id || !Array.isArray(s.anchor)) continue;
    const leaves = [];
    for (const lf of s.leaves || []) {
      const obj = index.get(lf.node);
      if (!obj) { missing.push(lf.node); continue; }
      leaves.push({ leaf: makeLeaf(obj), open: Number(lf.open_deg) || 0 });
    }
    const n = Array.isArray(s.normal) ? s.normal : [0, 1], nl = Math.hypot(n[0], n[1]) || 1;
    const box = Array.isArray(s.box) && s.box.length === 2 ? new THREE.Box3(new THREE.Vector3(...s.box[0]), new THREE.Vector3(...s.box[1])) : null;
    const anchor = new THREE.Vector3(...s.anchor);
    // 「開ける」ボタンを置く点: anchor が収納の上端（box の最大 Y）より上なら、上端＋0.1m に下げる（低い下足入れで天板の上に浮かないように）
    const btn = anchor.clone();
    if (box && btn.y > box.max.y) btn.y = box.max.y + BTN_ABOVE_TOP_M;
    out.push({ id: String(s.id), label: String(s.label || s.id), anchor, btn, normal: new THREE.Vector2(n[0] / nl, n[1] / nl),
      box, leaves, photos: s.photos || [], open: false, src: s });
  }
  return { list: out, missing };
}

// 部屋の扉: 名前が door_ / leaf_ で始まるノード（収納の扉 leaf_<収納id>_* は除く）
export function findRoomDoors(root, storages, index = nodeIndex(root)) {
  const ids = (storages || []).map((s) => s.id);
  const skip = new Set((storages || []).flatMap((s) => s.leaves.map((l) => l.leaf.obj)));
  const out = [];
  const isDoorName = (s) => { const n = (s || '').toLowerCase(); return n.startsWith('door_') || n.startsWith('leaf_'); };
  for (const [name, obj] of index) {
    if (obj.userData.name && obj.userData.name !== name) continue; // 元の名前で1回だけ
    if (!isDoorName(name)) continue;
    const n = name.toLowerCase();
    if (skip.has(obj) || ids.some((id) => n.startsWith(`leaf_${id.toLowerCase()}_`))) continue;
    // 部品が複数の材に分かれた扉は、ノード（Group）の下に door_xxx_1 のようなメッシュが並ぶ。親が扉なら数えない
    let anc = false;
    for (let o = obj.parent; o; o = o.parent) if (isDoorName(o.userData.name || o.name)) { anc = true; break; }
    if (anc || out.some((d) => d.obj === obj)) continue;
    out.push(analyzeDoor(obj, name));
  }
  return out;
}

// 部屋の扉の回し方を決める。開く = 親の Y 軸まわりに +s×角度、閉じる = −s×（今の開き角）。
//  (1) ノードの extras（WP16 で付く予定）があればそれを使う:
//      door_sign = 開く向き s（±1）、door_angle_deg = 読み込み時の開き角（閉 = 0）。
//      開き角 > 0 なら「開いている」: 閉じる = −s×開き角。0 なら「閉じている」: 開ける = +s×90°。
//  (2) 無ければ見なし（WP12 の作りから）: 板は蝶番（ノードの原点）から局所の +X へ幅 w、厚みは局所 Z の片側（開く側の反対）
//      → s = ノードの中の座標での板の箱の Z の中心の符号。名前 leaf_ = 90° 開いている、door_ = 閉じている とみなす。
//  extras は片方だけでもよい（無い方は見なしで補う）。
export const OPEN_DEG = 90; // 閉じている扉を開ける角度
export function analyzeDoor(obj, name = obj.userData.name || obj.name) {
  obj.updateWorldMatrix(true, true);
  const inv = obj.matrixWorld.clone().invert(), box = new THREE.Box3(), m = new THREE.Matrix4();
  for (const me of meshesOf(obj)) {
    if (!me.geometry.boundingBox) me.geometry.computeBoundingBox();
    box.union(me.geometry.boundingBox.clone().applyMatrix4(m.multiplyMatrices(inv, me.matrixWorld)));
  }
  const ud = obj.userData || {};
  const zc = box.isEmpty() ? 0 : (box.min.z + box.max.z) / 2;
  const hasSign = Number(ud.door_sign) === 1 || Number(ud.door_sign) === -1;
  const hasAngle = ud.door_angle_deg !== undefined && ud.door_angle_deg !== null && ud.door_angle_deg !== '' && Number.isFinite(Number(ud.door_angle_deg));
  const sign = hasSign ? Number(ud.door_sign) : (zc >= 0 ? 1 : -1);
  const angle0 = hasAngle ? Math.abs(Number(ud.door_angle_deg)) : (name.toLowerCase().startsWith('leaf_') ? OPEN_DEG : 0); // 読み込み時の開き角
  const openAtLoad = angle0 > 0.5;
  const leaf = makeLeaf(obj);
  return {
    name, obj, leaf, sign, angle: openAtLoad ? angle0 : OPEN_DEG, angleAtLoad: angle0, fromExtras: { sign: hasSign, angle: hasAngle },
    openAtLoad, open: openAtLoad, width: box.isEmpty() ? 0 : box.max.x, localBox: box,
    openDeg: openAtLoad ? 0 : sign * OPEN_DEG,   // 開いた姿勢の、読み込み時からの角度
    closedDeg: openAtLoad ? -sign * angle0 : 0,  // 閉じた姿勢の角度
  };
}

// ---------------------------------------------------------------- WP37: 扉の始めの状態・通り道の扉
// 始めの状態: 'closed'（既定。読み込み時に開いている部屋の扉＝f13 の leaf_* 11 枚を閉じる）/ 'open'（glb の door_angle_deg のまま＝WP36 までの見え方）。
//   決め方: URL の ?doors=open|closed → createInteract の doors.start → config.json の doors.start → 'closed'
export const DOORS_START_DEFAULT = 'closed';
export function doorsStartMode({ query = null, opt = null, cfg = null } = {}) {
  const norm = (v) => { const s = String(v == null ? '' : v).toLowerCase(); return s === 'open' || s === 'closed' ? s : null; };
  return norm(query) || norm(opt && opt.start) || norm(cfg && cfg.start) || DOORS_START_DEFAULT;
}
// viewer.js は createInteract に config.json を渡していないので、doors だけここで読む（このファイルを読んだときに読み始める）。
//   createInteract は glb・材の後なので、ふつうは読み終わっている。読み終わる前なら既定で始め、読めたら合わせ直す（createInteract の中）
let cfgDoors = null, cfgDoorsDone = false;
const cfgDoorsP = typeof window !== 'undefined' && typeof fetch === 'function'
  ? fetch('./config.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).then((c) => { cfgDoors = (c && c.doors) || null; }).catch(() => {}).finally(() => { cfgDoorsDone = true; })
  : null;

// 扉を今すぐ（動かさずに）開いた姿勢・閉じた姿勢にする。当たり判定も合わせる（閉じている = あり）。walker が無ければ姿勢と状態だけ
export function setDoorNow(d, open, walker = null) {
  d.leaf.anim = null;
  setAngle(d.leaf, open ? d.openDeg : d.closedDeg);
  d.open = open;
  d.obj.updateMatrixWorld(true);
  if (walker) d.leaf.meshes.forEach((me) => walker.setCollider(me, !open));
}
// 始めの状態を当てる。'closed' = 開いている扉を全部閉じる、'open' = 読み込み時の姿勢（openAtLoad）に戻す。変えた扉の数を返す
export function applyDoorsStart(doors, mode, walker = null) {
  let n = 0;
  for (const d of doors) {
    const want = mode === 'open' ? d.openAtLoad : false;
    if (d.open === want && !d.leaf.anim) continue;
    setDoorNow(d, want, walker); n++;
  }
  if (n && walker) walker.refreshBoxes();
  return n;
}

// 閉じた姿勢の扉の床の上の線（蝶番 → 先。xz の m）。板の箱（ノードの中の座標）の x の範囲・z の中心を、閉じた姿勢で世界へ移す
export function doorFootprint(d) {
  const L = d.leaf, b = d.localBox;
  if (!b || b.isEmpty()) return null;
  const save = L.obj.quaternion.clone();
  L.obj.quaternion.setFromAxisAngle(YAXIS, d.closedDeg * D2R).multiply(L.q0); L.obj.updateMatrixWorld(true);
  const zc = (b.min.z + b.max.z) / 2;
  const p0 = new THREE.Vector3(b.min.x, 0, zc).applyMatrix4(L.obj.matrixWorld), p1 = new THREE.Vector3(b.max.x, 0, zc).applyMatrix4(L.obj.matrixWorld);
  L.obj.quaternion.copy(save); L.obj.updateMatrixWorld(true);
  return { x0: p0.x, z0: p0.z, x1: p1.x, z1: p1.z };
}
// 線分 a→b（{x,z}）が扉の線（両端を ext だけ延ばす＝体の半径。親子扉の小さい方も、体が通れないなら一緒に開ける）を横切るなら a→b の割合 0〜1、横切らなければ null
export function crossDoorLine(a, b, f, ext = 0) {
  if (!f) return null;
  let ux = f.x1 - f.x0, uz = f.z1 - f.z0; const w = Math.hypot(ux, uz);
  if (w < 1e-6) return null;
  ux /= w; uz /= w;
  const x0 = f.x0 - ux * ext, z0 = f.z0 - uz * ext, qx = (f.x1 + ux * ext) - x0, qz = (f.z1 + uz * ext) - z0;
  const rx = b.x - a.x, rz = b.z - a.z, den = rx * qz - rz * qx;
  if (Math.abs(den) < 1e-12) return null; // 平行
  const t = ((x0 - a.x) * qz - (z0 - a.z) * qx) / den, s = ((x0 - a.x) * rz - (z0 - a.z) * rx) / den;
  return t >= 0 && t <= 1 && s >= 0 && s <= 1 ? t : null;
}
// 点 p から扉の線（延ばさない）までの水平の距離
export function distToDoorLine(p, f) {
  if (!f) return Infinity;
  const qx = f.x1 - f.x0, qz = f.z1 - f.z0, L2 = qx * qx + qz * qz;
  const s = L2 > 0 ? Math.max(0, Math.min(1, ((p.x - f.x0) * qx + (p.z - f.z0) * qz) / L2)) : 0;
  return Math.hypot(p.x - (f.x0 + qx * s), p.z - (f.z0 + qz * s));
}
// 線分 a→b が横切る閉じた扉（d.fp = doorFootprint を先に入れておく。無ければここで作る）
export function doorsCrossed(doors, a, b, ext = 0) {
  return doors.filter((d) => {
    if (d.open) return false;
    if (d.fp === undefined) d.fp = doorFootprint(d);
    return crossDoorLine(a, b, d.fp, ext) !== null;
  });
}
// 歩く動画の道筋（pose(t) → { x, z }）が閉じた扉の線を横切る時刻を探し、その lead 秒前（0 より前なら 0）に開ける出来事 { t, door, auto: true } を返す。
//   扉の今の状態（d.open）から始め、道筋にもともとある出来事（door = 開け閉めの切り替え）も時刻の順に当てる（その時に開いている扉には足さない）。
//   tools/capture.mjs が道筋の出来事に足してから __v2.capture.load に渡す。fps ごとに pose を取り、隣どうしの線分で横切りを見る
export function tourDoorEvents(doors, pose, duration, { lead = 1.8, fps = 30, ext = 0.28, events = [] } = {}) {
  for (const d of doors) if (d.fp === undefined) d.fp = doorFootprint(d);
  const byName = new Map(doors.map((d) => [d.name.toLowerCase(), d]));
  const cross = [];
  const n = Math.max(1, Math.ceil(duration * fps));
  let a = pose(0);
  for (let i = 1; i <= n; i++) {
    const t = Math.min(duration, i / fps), b = pose(t), t0 = Math.min(duration, (i - 1) / fps);
    for (const d of doors) { const u = crossDoorLine(a, b, d.fp, ext); if (u !== null) cross.push({ t: t0 + (t - t0) * u, d }); }
    a = b;
  }
  cross.sort((p, q) => p.t - q.t);
  // 扉ごとの切り替えの時刻（もとの出来事＋足した出来事）。時刻 t の状態 = 始めの状態を、t 以前の切り替えの数だけ反転
  const toggles = new Map(doors.map((d) => [d, []]));
  for (const e of events || []) { const d = e && e.door && byName.get(String(e.door).toLowerCase()); if (d && Number.isFinite(+e.t)) toggles.get(d).push(+e.t); }
  const openAt = (d, t) => toggles.get(d).filter((x) => x <= t + 1e-9).length % 2 === 1 ? !d.open : d.open;
  const out = [];
  for (const c of cross) {
    if (openAt(c.d, c.t)) continue; // 横切る時に開いている
    const te = Math.max(0, +(c.t - lead).toFixed(3));
    if (toggles.get(c.d).some((x) => x > te + 1e-9 && x <= c.t + 1e-9)) continue; // その間にもとの出来事で動く扉は触らない
    toggles.get(c.d).push(te);
    out.push({ t: te, door: c.d.name, auto: true, cross_t: +c.t.toFixed(3) });
  }
  return out.sort((p, q) => p.t - q.t);
}
// tools/capture.mjs から（ページの中で import('./interact.js')）: 今の画面の部屋の扉（createInteract が作った物）
let LIVE = null;
export function liveDoors() { return LIVE ? LIVE.doors : []; }

// ---------------------------------------------------------------- 画面の部品と動き
export function createInteract({ room, camera, walker, state, storages: storageList, eyeHeight = 1.5, pano = null, doors: doorsOpt = null }) {
  const index = nodeIndex(room);
  const { list: storages, missing } = resolveStorages(room, storageList, index);
  if (missing.length) console.warn('storages.json のノードが glb に無い:', missing.join(', '));
  const doors = findRoomDoors(room, storages, index);
  const doorByName = new Map(doors.map((d) => [d.name, d]));
  // WP37: 扉の始めの状態（?doors= → doors.start → config.json の doors.start → closed）。閉じた姿勢の床の線は先に作っておく（通り道の扉を開ける用）
  for (const d of doors) d.fp = doorFootprint(d);
  const doorsQuery = new URLSearchParams(location.search).get('doors');
  const startMode = () => doorsStartMode({ query: doorsQuery, opt: doorsOpt, cfg: cfgDoors });
  let doorsStart = startMode();
  const changed = applyDoorsStart(doors, doorsStart, walker);
  if (changed) console.log(`扉: 始めは ${doorsStart === 'open' ? '読み込み時の姿勢' : '全部閉じる'}（${changed} 枚を${doorsStart === 'open' ? '戻した' : '閉じた'}。?doors=${doorsStart === 'open' ? 'closed' : 'open'} で切り替え）`);
  if (!cfgDoorsDone && cfgDoorsP && !doorsQuery && !(doorsOpt && doorsOpt.start)) { // config.json がまだ読めていない（ふつうは無い）: 読めたら合わせ直す
    cfgDoorsP.then(() => { const m = startMode(); if (m !== doorsStart && !anims.size) { doorsStart = m; applyDoorsStart(doors, m, walker); } });
  }
  LIVE = { doors };
  const leafOwner = new Map(); // 押した物 → { st } / { door }
  for (const st of storages) for (const l of st.leaves) for (const me of l.leaf.meshes) leafOwner.set(me, { st });
  for (const d of doors) for (const me of d.leaf.meshes) leafOwner.set(me, { door: d });
  // 当たり判定は扉の今の状態に合わせる: 閉じている扉は判定あり、開いている扉は判定なし
  // （collectParts は名前で決める＝door_ はあり・leaf_ はなし。extras で状態が名前と違う扉があればここで直る）
  let fixed = 0;
  for (const d of doors) for (const me of d.leaf.meshes) { const before = walker.colliders.includes(me); walker.setCollider(me, !d.open); if (before === d.open) fixed++; }
  if (fixed) walker.refreshBoxes();
  const anims = new Set();

  // ---- 板を回す ----
  function animate(leaf, to, delay = 0, done = null) {
    leaf.anim = { from: leaf.cur, to, t: -delay, done };
    anims.add(leaf);
  }
  const busyLeaf = (leaf) => leaf.anim !== null;

  // ---- 収納 ----
  function setStorage(st, open) {
    if (!st || st.leaves.some((l) => busyLeaf(l.leaf))) return false;
    if (st.open === open) return true;
    st.open = open;
    const n = st.leaves.length;
    st.leaves.forEach((l, i) => animate(l.leaf, open ? l.open : 0, (open ? i : n - 1 - i) * (open ? STAGGER : STAGGER / 2)));
    updateLabel(st);
    return true;
  }
  const byId = (id) => storages.find((s) => s.id === String(id));
  const openStorage = (id) => setStorage(byId(id), true);
  const closeStorage = (id) => setStorage(byId(id), false);
  const toggleStorage = (id) => { const st = byId(id); return st ? setStorage(st, !st.open) : false; };

  // ---- 部屋の扉 ----
  function toggleDoor(name) {
    const d = doorByName.get(name) || doors.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
    if (!d || busyLeaf(d.leaf)) return false;
    d.open = !d.open;
    if (d.open) d.leaf.meshes.forEach((me) => walker.setCollider(me, false)); // 開け始めたらすぐ通れるように
    animate(d.leaf, d.open ? d.openDeg : d.closedDeg, 0, () => {
      if (!d.open) { d.obj.updateMatrixWorld(true); d.leaf.meshes.forEach((me) => walker.setCollider(me, true)); }
      walker.refreshBoxes();
    });
    return true;
  }

  // ---- 押した所（扉・収納の扉なら開け閉めして true）----
  const rc = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  function firstHit(cx, cy) {
    ndc.set((cx / innerWidth) * 2 - 1, -(cy / innerHeight) * 2 + 1);
    camera.updateMatrixWorld(); rc.setFromCamera(ndc, camera); rc.near = 0; rc.far = 30;
    const hits = rc.intersectObject(room, true);
    for (const h of hits) {
      let vis = true; for (let o = h.object; o; o = o.parent) if (!o.visible) { vis = false; break; }
      if (!vis) continue;
      const m = h.object.material; if (m && !Array.isArray(m) && m.transparent && m.opacity < 0.3 && !leafOwner.get(h.object)) continue; // ガラスは通す（扉のガラスは扉）
      return h;
    }
    return null;
  }
  function hitAt(cx, cy) { const h = firstHit(cx, cy); return h ? leafOwner.get(h.object) || null : null; }
  // 確かめ用: 画面の (cx,cy) に何があるか
  function hitName(cx, cy) {
    const h = firstHit(cx, cy); if (!h) return null;
    const own = leafOwner.get(h.object);
    return own ? (own.st ? `収納 ${own.st.id}` : `扉 ${own.door.name}`) : `${h.object.name}（${h.distance.toFixed(2)}m）`;
  }
  function pick(cx, cy) {
    if (pano && pano.mode !== '3d') return false;
    if (walk) return true;
    const own = hitAt(cx, cy);
    if (!own) return false;
    if (own.st) toggleStorage(own.st.id); else toggleDoor(own.door.name);
    return true;
  }
  // PC: 扉の上で指の形のカーソル
  let hoverT = 0;
  function hover(cx, cy, el) {
    const now = performance.now(); if (now - hoverT < 80) return; hoverT = now;
    el.style.cursor = (!pano || pano.mode === '3d') && hitAt(cx, cy) ? 'pointer' : '';
  }

  // ---- 収納の前へ移動 ----
  let walk = null;
  const fade = document.createElement('div');
  fade.style.cssText = 'position:fixed;inset:0;background:#000;opacity:0;pointer-events:none;z-index:4;transition:opacity .12s linear';
  document.body.appendChild(fade);
  function validAt(x, z) { // 体が入る空いた床か（minimap.js の valid と同じ考え）
    const p = walker.pos, sx = p.x, sy = p.y, sz = p.z;
    let ok = false;
    if (walker.place(x, z)) { const bx = p.x, bz = p.z; walker._pushOut(); ok = Math.hypot(p.x - bx, p.z - bz) < 0.02 && walker.floorAt(p.x, p.z, p.y) !== null; }
    p.set(sx, sy, sz);
    return ok;
  }
  function frontSpot(st) {
    const a = st.anchor, n = st.normal;
    for (let d = FRONT_M; d >= FRONT_MIN_M - 1e-6; d -= 0.1) { const x = a.x + n.x * d, z = a.z + n.y * d; if (validAt(x, z)) return [x, z]; }
    const x0 = a.x + n.x * FRONT_M, z0 = a.z + n.y * FRONT_M, c = [];
    for (let i = -6; i <= 6; i++) for (let j = -6; j <= 6; j++) { const d = Math.hypot(i, j) * 0.1; if (d > 0 && d <= 0.6 + 1e-6) c.push([d, x0 + i * 0.1, z0 + j * 0.1]); }
    c.sort((p, q) => p[0] - q[0]);
    for (const [, x, z] of c) if (validAt(x, z)) return [x, z];
    return null;
  }
  const rcLine = new THREE.Raycaster();
  function lineBlocked(x0, z0, x1, z1, y) {
    const from = new THREE.Vector3(x0, y, z0), dir = new THREE.Vector3(x1 - x0, 0, z1 - z0), len = dir.length();
    if (len < 0.05) return false;
    rcLine.set(from, dir.divideScalar(len)); rcLine.near = 0; rcLine.far = len;
    return rcLine.intersectObjects(walker.colliders, false).length > 0;
  }
  const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  function goTo(id) {
    const st = byId(id); if (!st || walk) return false;
    if (pano && pano.mode !== '3d') { if (pano.mode === 'pano') pano.back(true); else return false; }
    const f = frontSpot(st);
    if (!f) { openStorage(st.id); return true; } // 前に立てる所が無ければ、その場で開ける
    const yaw1 = Math.atan2(st.normal.x, st.normal.y); // 収納を向く（カメラは (-sin yaw, -cos yaw) を見る）
    const cy = st.box ? Math.min(st.anchor.y, (st.box.min.y + st.box.max.y) / 2) : st.anchor.y;
    const fy = walker.floorAt(f[0], f[1], walker.pos.y);
    const eyeY = (fy === null ? walker.pos.y : fy) + eyeHeight;
    const pitch1 = Math.max(-0.6, Math.min(0.3, Math.atan2(cy - eyeY, Math.hypot(st.anchor.x - f[0], st.anchor.z - f[1]))));
    state.target = null; state.vel.set(0, 0); state.eye = eyeHeight;
    const blocked = lineBlocked(walker.pos.x, walker.pos.z, f[0], f[1], walker.pos.y + 1.0);
    walk = { st, t: 0, x0: walker.pos.x, z0: walker.pos.z, x1: f[0], z1: f[1], yaw0: state.yaw, dyaw: wrapPi(yaw1 - state.yaw), p0: state.pitch, p1: pitch1, jump: blocked };
    if (blocked) { fade.style.opacity = '1'; walk.t = -0.12; }
    hideButtons();
    return true;
  }
  function stepWalk(dt) {
    const w = walk; w.t += dt;
    if (w.jump) { // 壁ごしは暗転して移る
      if (w.t < 0) return;
      walker.place(w.x1, w.z1); state.dispY = walker.pos.y;
      state.yaw = w.yaw0 + w.dyaw; state.pitch = w.p1;
      fade.style.opacity = '0'; walk = null; openStorage(w.st.id);
      return;
    }
    const e = ease(w.t / WALK_T);
    walker.pos.x = w.x0 + (w.x1 - w.x0) * e; walker.pos.z = w.z0 + (w.z1 - w.z0) * e;
    const fy = walker.floorAt(walker.pos.x, walker.pos.z, walker.pos.y); if (fy !== null) walker.pos.y = fy;
    state.yaw = w.yaw0 + w.dyaw * e; state.pitch = w.p0 + (w.p1 - w.p0) * e;
    if (w.t >= WALK_T) { walker.place(w.x1, w.z1); walk = null; openStorage(w.st.id); }
  }

  // ---- 画面のボタン（収納の前の「開ける／閉める」）----
  const btns = new Map();
  for (const st of storages) {
    const b = document.createElement('button');
    b.className = 'stbtn ui'; b.type = 'button'; b.style.display = 'none';
    b.addEventListener('click', (e) => { e.stopPropagation(); toggleStorage(st.id); });
    for (const t of ['pointerdown', 'pointerup', 'dblclick']) b.addEventListener(t, (e) => e.stopPropagation());
    document.body.appendChild(b);
    btns.set(st, { el: b, vis: false, seenT: 0, seen: false });
    updateLabel(st);
  }
  function updateLabel(st) { const b = btns.get(st); if (b) b.el.textContent = st.open ? '閉める' : '開ける'; }
  function hideButtons() { for (const b of btns.values()) if (b.vis) { b.el.style.display = 'none'; b.vis = false; } }
  const v3 = new THREE.Vector3(), rcSee = new THREE.Raycaster();
  function seeAnchor(st) { // 目からボタンの点（st.btn）までの間に、この収納以外の当たり判定の物があれば見えていない
    const from = camera.position, dir = v3.copy(st.btn).sub(from), len = dir.length();
    rcSee.set(from, dir.divideScalar(len)); rcSee.near = 0; rcSee.far = Math.max(0, len - 0.12);
    const own = `_${st.id.toLowerCase()}_`;
    return !rcSee.intersectObjects(walker.colliders, false).some((h) => {
      for (let o = h.object; o; o = o.parent) { const n = (o.userData.name || o.name || '').toLowerCase(); if (n.includes(own) || n.endsWith(`_${st.id.toLowerCase()}`)) return false; }
      return true;
    });
  }
  function updateButtons(dt) {
    if (walk || (pano && pano.mode !== '3d')) { hideButtons(); return; }
    const W = innerWidth, H = innerHeight, cx = camera.position.x, cz = camera.position.z;
    for (const [st, b] of btns) {
      const a = st.btn, dx = cx - a.x, dz = cz - a.z;
      let ok = Math.hypot(dx, dz) <= NEAR_M && dx * st.normal.x + dz * st.normal.y > 0.05;
      let sx = 0, sy = 0;
      if (ok) {
        v3.copy(a).project(camera);
        ok = v3.z < 1 && Math.abs(v3.x) < 0.95 && Math.abs(v3.y) < 0.95;
        sx = (v3.x + 1) / 2 * W; sy = (1 - v3.y) / 2 * H;
      }
      if (ok) { b.seenT -= dt; if (b.seenT <= 0) { b.seenT = 0.15; b.seen = seeAnchor(st); } ok = b.seen; }
      if (ok) {
        b.el.style.transform = `translate(${sx.toFixed(1)}px,${sy.toFixed(1)}px) translate(-50%,-50%)`;
        if (!b.vis) { b.el.style.display = 'block'; b.vis = true; }
      } else if (b.vis) { b.el.style.display = 'none'; b.vis = false; b.seenT = 0; }
    }
  }

  // ---- WP37: 床を押して歩くとき（state.target）、通り道の閉じた扉を開ける ----
  //   目標が新しくなったら、今の位置から目標までの線が横切る閉じた扉（体の半径ぶん延ばした線）を開ける。
  //   その扉が HOLD_M より近ければ、開き終わるまで目標を預かって歩き出さない（開く板に当たらないように）。預かっている間にキー・スティックで動いたら返さない。
  //   地図を押す移動・「最初の位置」は暗転して移るだけ、収納の一覧からの移動は閉じた扉があれば暗転して移る（lineBlocked）ので、どちらも何もしない。
  //   キー・スティックで歩くときは開けない（扉は押して開ける）。歩く動画の道筋は tools/capture.mjs が tourDoorEvents の出来事を足す
  const auto = { seen: null, pending: [], held: null };
  function updateAutoOpen() {
    const tg = state.target;
    if (tg && tg !== auto.seen && tg !== auto.held) {
      auto.seen = tg; auto.held = null;
      const a = { x: walker.pos.x, z: walker.pos.z };
      auto.pending = doorsCrossed(doors, a, { x: tg.x, z: tg.z }, walker.R || 0.28);
      if (auto.pending.length && auto.pending.some((d) => distToDoorLine(a, d.fp) < HOLD_M)) { auto.held = tg; state.target = null; }
    }
    if (!auto.pending.length) return;
    for (const d of auto.pending) if (!d.open && !busyLeaf(d.leaf)) toggleDoor(d.name);
    if (!auto.pending.every((d) => d.open && !busyLeaf(d.leaf))) return;
    if (auto.held) { // 開き終わった: 預かった目標を返す（その間に別の目標・キーで動いていたら返さない）
      if (!state.target && state.vel.length() < 0.2) { state.target = auto.held; auto.held.stall = 0; }
      auto.held = null;
    }
    auto.pending = [];
  }

  // ---- 毎フレーム ----
  // update: 扉の動きと収納の前への移動（カメラを置く前に呼ぶ）。updateUi: 「開ける」ボタンの位置（カメラを置いた後に呼ぶ）
  function update(dt) {
    if (walk) stepWalk(dt);
    updateAutoOpen();
    for (const leaf of [...anims]) {
      const A = leaf.anim; A.t += dt;
      const e = ease(A.t / DUR);
      setAngle(leaf, A.from + (A.to - A.from) * e);
      if (A.t >= DUR) { setAngle(leaf, A.to); leaf.anim = null; anims.delete(leaf); if (A.done) A.done(); }
    }
  }
  function updateUi(dt) { camera.updateMatrixWorld(); updateButtons(dt); }

  return {
    storages, doors, missing, update, updateUi, pick, hover, goTo, hitName,
    open: openStorage, close: closeStorage, toggle: toggleStorage, toggleDoor,
    get moving() { return !!walk; },
    get busy() { return !!walk || anims.size > 0; },
    get doorsStart() { return doorsStart; }, // WP37: 'closed' / 'open'
  };
}
