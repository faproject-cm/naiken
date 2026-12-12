import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { collectParts, Walker, autoStart } from './collide.js';
import { buildFallbackRoom } from './room_fallback.js';
import { setupReflections, prepareReflections } from './reflect.js';
import { createPano } from './pano.js';
import { createMinimap } from './minimap.js';
import { applyMaterialsV2, buildMaterialsV2, summarize, LM_SMOOTH, PANE_FILM } from './materials_v2.js';
import { createInteract } from './interact.js';
import { createAutoExposure } from './exposure.js';
import { makeTour } from './tour.js';
import { sunFrom, setupSun } from './sun.js';
import { createPost } from './post.js';
import { createOutBlur } from './outblur.js'; // WP61: 窓の外を画面の上でぼかす
import { setupFloorReflection } from './floorrefl.js';
import { fovFor, setView, applyLens, LENS, setLensConfig } from './lens.js?v=wp64';
import { loadOutside3d } from './outside3d.js'; // WP34: 窓の外を奥行きのある景色に
import { createDracoDecoder, loadDracoBrowser, glbExtensions, DRACO_EXT, canGunzip, gunzipBuf } from './dracodec.js'; // WP46: glb の形の圧縮（Draco）を解く。WP47: gzip を戻す

// v2（2026-12-06 WP13）: 「繰り返しの絵（UV0）× ライトマップ（UV1）」の材・AgX のトーンマップ・収納と扉の開け閉め・
//   図面から描く地図・歩く画面から始める（360度の写真は右上のボタンで印を出したときだけ）。v1 は step3_viewer（書き換えない）。
// ===== 設定（物件ごとの値は config.json。glb は ?glb=URL → window.__glb.url → config.json の glb → 下の既定 の順）=====
const CONFIG = {
  glb: './house/house.glb', // config.json が無い・glb の指定が無いときの既定（index.html からの相対パス）
  start: null,                       // 例 { x: 0.6, z: 0.7, yaw: 0 } を書けば自動決定をやめる（config.json の start が優先）
  eyeHeight: 1.4, // WP58: 1.5→1.4（config.json の eye_height で変えられる。当たり判定の体の高さは別で変えない）
  walkSpeed: 1.2,   // m/s
  bodyRadius: 0.25, // m
  sky: 0x2a2622, // 背景。壁の隙間から見えても目立たない暗色
};

window.__viewerStarted = true; // index.html の見張り用（モジュールの読み込みに成功した印）
const qs = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const isTouch = matchMedia('(pointer:coarse)').matches || 'ontouchstart' in window || qs.has('stick');
const LIGHT = () => isTouch || MOBILE.on; // WP35 C: 撮影点・影の地図・鏡の解像度を軽い方にする（タッチの端末と ?mobile=1 を含むスマホの判定）
if (isTouch) document.body.classList.add('touch');
// ?capture: 歩く動画のコマ撮り（tools/capture.mjs）。実時間では動かさず、__v2.capture.frame(t) で1コマずつ描く。画面の飾りは消す（地図だけ出す）
const CAPTURE = qs.has('capture');
if (CAPTURE) document.body.classList.add('capture');
// ?basic: 旧の描き方（材は全部 MeshBasic、映り込みは glb の目印 refl の面だけ）。?lite も材は全部 MeshBasic（映り込みと鏡なし）。WP22
const BASIC = qs.has('basic') || qs.has('lite');
// WP26: 画の仕上げ（まぶしさ・ギザギザ消し・色味・周辺の落ち。post.js）と太陽の照り返し（sun.js）。?basic・?lite では使わない。
//   ?nopost で仕上げだけ、?nosun で太陽だけ切る（確かめ用）。仕上げを使うときは canvas の MSAA は要らない（SMAA で消す）
const POST = !BASIC && !qs.has('nopost');

// ----- 描画の準備（v2: 線形で計算して AgX でトーンマップ → sRGB 出力。照明は無し＝光はライトマップ）-----
const canvas = $('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: !POST, powerPreference: 'high-performance', preserveDrawingBuffer: CAPTURE });
// WP33: 画素の倍率の上限 1.5（Retina の 2 で描くと画素が 1.8 倍。依頼者の別の Mac で「全体的に重い」）。fps を見て下げ上げする（下の「速さ」）
const PR_CAP = 1.5;
const PR_MAX = CAPTURE ? 1 : Math.min(window.devicePixelRatio || 1, PR_CAP);
renderer.setPixelRatio(PR_MAX);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1; // materials.json の _exposure で上書き
// WP35: 影の種類は最初から太陽（sun.js）と同じ PCFSoft にしておく（three はシェーダーの鍵に影の種類を入れるので、太陽を置いた時に変わると
//   今出ている材のシェーダーを全部作り直して止まる）。影の地図は太陽を置くまで使わない（shadowMap.enabled は false のまま）
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene();
scene.background = new THREE.Color(CONFIG.sky); // 窓の外は空の色だけ
const camera = new THREE.PerspectiveCamera(70, 1, 0.05, Number(qs.get('camfar')) > 0 ? Number(qs.get('camfar')) : 60); // WP49: ?camfar=m で far を決め打つ（確かめ用）
camera.rotation.order = 'YXZ';
let post = null, sunInfo = null; // WP26: 画の仕上げと太陽（resize より前に置く）
let floorRefl = null; // WP30: 床の平面の映り込み
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  if (post) post.setSize();
  camera.aspect = w / h; applyFov();
}
// WP33: 画角は横 88° を基準に縦を計算（横長は縦 52°〜70°、縦長は縦の上限 95°）。ピンチは zoom（tan(縦の半画角) への倍率）。lens.js
// （WP33 より前は「横長は縦 70° 固定、縦長は横 70°・縦の上限 95°」。1512×697 で横が約 113° になり、端の枠が引き伸ばされて見えた）
let zoom = 1;
// ?vcorr=0: 縦の線の補正（レンズのずらし）をせず、今までどおりカメラを傾ける（iPhone の写真と同じ。実写との照合で使う）
const VCORR = qs.get('vcorr') !== '0';
// ?vfov=<度>: 縦の画角を決め打つ（実写との照合用。写真は iPhone の超広角 14mm 相当で、16:9 に切ると縦 約70°＝WP31 までの画角）
const VFOV = Number(qs.get('vfov')) > 0 ? Math.min(120, Number(qs.get('vfov'))) : 0;
function applyFov() {
  camera.fov = VFOV || fovFor(camera.aspect, zoom);
  camera.updateProjectionMatrix();
  applyLens(camera, camera.userData.lensShift || 0); // 画角を変えてもレンズのずらしは残す
}
// カメラを今の向き（state.yaw・state.pitch）に向ける。±25° まではレンズのずらし、超えた分だけ傾ける（lens.js）
const aimCamera = () => setView(camera, state.yaw, state.pitch, VCORR);


addEventListener('resize', resize); resize();

function fail(msg) {
  document.body.classList.remove('pv'); // WP47: 最初の絵を出していたら外して、知らせを暗い幕の上に出す
  const l = $('loading');
  l.style.display = 'flex'; l.style.padding = '0 24px'; l.style.textAlign = 'center'; l.style.fontSize = '16px';
  l.textContent = msg;
}
let toastT = 0;
function toast(msg, ms = 4500) {
  const t = $('toast'); if (!t) return;
  t.textContent = msg; t.style.display = 'block';
  $('help').style.opacity = 0; // 操作の案内と同じ場所なので、案内は消す
  clearTimeout(toastT); toastT = setTimeout(() => { t.style.display = 'none'; }, ms);
}

// ----- 部屋の読み込み -----
// WP46: glb の形のデータを Draco で縮めた物（KHR_draco_mesh_compression。tools/draco_glb.mjs）も読める。
//   解く道具（./libs/draco/。three 0.170 の写し）は glb が圧縮を使っているときだけ読む（PC の今の glb では読まない）。
//   解いた数・かかった時間は __v2.glbInfo
const DRACO = createDracoDecoder(() => loadDracoBrowser('./libs/draco/'), THREE);
const GLB_INFO = { draco: false };
function loadGlb(url) {
  if (url.endsWith('.b64.txt')) return loadGlbB64(url);
  return new Promise((resolve, reject) => {
    const loader = new GLTFLoader();
    loader.setDRACOLoader(DRACO); // 中身を見る前に渡しておく（GLTFLoader は glb が Draco を使うときだけ呼ぶ。使わなければ道具は読まない）
    loader.load(url, (g) => { GLB_INFO.draco = DRACO.stats.n > 0; resolve(g.scene); }, (e) => {
      if (e.lengthComputable && e.total) $('loading').textContent = `読み込み中… ${Math.floor((e.loaded / e.total) * 100)}%`;
      else $('loading').textContent = `読み込み中… ${(e.loaded / 1048576).toFixed(1)}MB`;
    }, reject);
  });
}

// 共有ページ（Claude の Artifact）は .glb を置けないので、base64 の文字にした glb を読む。
// 作り方: base64 -i <物件>.glb -o <物件>.glb.b64.txt。index.html で window.__glb = { url, size(文字数) } を渡す。
// WP46: スマホ用は Draco で縮めた glb（tools/make_phone_glb.sh が b64 と index.html の url・size・draco: true を書く）。
//   draco: true なら、解く道具を glb のダウンロードと並べて読み始める（ダウンロードの後に道具を待たないように）
// WP47: index.html の細い進み具合の線（スマホ用の組の window.__boot.setBar。無ければ何もしない）。0〜1（1 で消える）
const bootBar = (f) => { if (window.__boot && window.__boot.setBar) window.__boot.setBar(f); };
// WP47: 最初の絵（index.html の #pv。始まりの位置の画面を前もって撮った JPG）を 0.35 秒で消す。まだ届いていなければ出さない
function hidePreview() {
  if (window.__boot) window.__boot.done = true;
  bootBar(1);
  const pv = document.getElementById('pv'); if (!pv) return;
  if (!document.body.classList.contains('pv')) { pv.removeAttribute('src'); return; }
  pv.style.opacity = '0';
  setTimeout(() => { document.body.classList.remove('pv'); pv.removeAttribute('src'); }, 400);
}
// WP47: window.__glb.gz（gzip で縮めた glb の base64。glb の JSON の部分がよく縮む）があり、gzip を戻せるならそれを読む（gzSize = 文字数）。
//   戻せない（古いブラウザ）・読めないときは今までの url（gzip なしの base64）
async function loadGlbB64(url) {
  if (window.__glb && window.__glb.draco) DRACO.warm();
  const G = window.__glb || {};
  const useGz = !!(G.gz && canGunzip() && url === G.url);
  const res = await fetch(useGz ? G.gz : url);
  if (!res.ok) throw new Error(`glb(base64) HTTP ${res.status}`);
  const total = (useGz ? G.gzSize : G.size) || 0;
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    $('loading').textContent = total ? `読み込み中… ${Math.min(99, Math.floor((got / total) * 100))}%` : `読み込み中… ${(got / 1048576).toFixed(1)}MB`;
    if (total) bootBar(0.05 + 0.8 * Math.min(1, got / total));
    if (total && got >= 0.9 * total && window.__boot && window.__boot.kick) window.__boot.kick(); // WP47: 残りの先読み（最初の画面用の小さい絵など）を頼む
  }
  if (window.__boot && window.__boot.kick) window.__boot.kick();
  mark('glb_dl'); // WP46: ダウンロードが済んだ
  const text = new TextDecoder().decode(await new Blob(parts).arrayBuffer()).replace(/\s+/g, '');
  const bin = atob(text);
  let u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  if (useGz) { u8 = new Uint8Array(await gunzipBuf(u8.buffer)); GLB_INFO.gz = true; } // WP47
  mark('glb_b64'); // WP46: 文字を戻した（WP47: gzip も戻した）
  // WP46: glb が Draco で縮めてあるときだけ解く道具を付ける
  const loader = new GLTFLoader();
  GLB_INFO.bytes = u8.length;
  if (glbExtensions(u8.buffer).includes(DRACO_EXT)) { loader.setDRACOLoader(DRACO); GLB_INFO.draco = true; }
  return new Promise((resolve, reject) => loader.parse(u8.buffer, './', (g) => resolve(g.scene), reject));
}

// v2 の付属ファイルの場所。glb（house_<tag>.glb）と同じフォルダの materials.json・storages.json・<tag>_lm_<頁>.jpg。
// config.json の materials / storages / lightmap（{tag} {page} を置き換える）/ lm_tag で個別に変えられる。
function v2Paths(cfg, glbUrl) {
  const clean = String(glbUrl).replace(/\.b64\.txt$/, '').split('?')[0];
  const cut = clean.lastIndexOf('/') + 1, dir = clean.slice(0, cut), file = clean.slice(cut);
  const m = file.match(/^house_(.+)\.glb$/i);
  const tag = String(cfg.lm_tag || (m ? m[1] : file.replace(/\.glb$/i, '')));
  const lmTpl = cfg.lightmap || `${dir}{tag}_lm_{page}.jpg`;
  const jpg = (page) => lmTpl.replace('{tag}', tag).replace('{page}', page);
  // WP35 B: 組があれば頁ごとの候補（KTX2 → 同じ大きさの JPG → 4096 なら今の JPG）
  const P = LMPLAN.def ? LMPLAN : null;
  const lmList = (page) => {
    const size = Number((P.def.pages && P.def.pages[page]) || P.def.size || 4096), d = dir + (P.def.dir || P.L.dir || 'lm/'); // 組ごとに置き場所を変えられる（比べる用）
    const fmt = P.def.format || P.L.format || 'ktx2', list = [];
    if (fmt === 'ktx2') list.push({ kind: 'ktx2', url: `${d}${tag}_lm_${page}_${size}.ktx2`, size });
    if (size !== 4096) list.push({ kind: 'jpg', url: `${d}${tag}_lm_${page}_${size}.jpg`, size });
    list.push({ kind: 'jpg', url: jpg(page), size: 4096 });
    return list;
  };
  return {
    tag, dir, // WP47: dir = glb のフォルダ（最初の小さいライトマップの場所を作る）
    materials: cfg.materials || `${dir}materials.json`,
    storages: cfg.storages || `${dir}storages.json`,
    sceneExtra: cfg.scene_extra || `${dir}scene_extra.json`, // WP26: 太陽の向き（Blender 側 WP27 が書く予定。無ければ plan_v2.json の sun）
    lightmap: (page) => (P ? lmList(page) : jpg(page)),
    lightmapJpg: jpg,
  };
}

// WP35 B・C: スマホか（?mobile=1 で PC でも真似る・?mobile=0 で PC 扱い）。config.json の mobile.detect で決め方を変えられる:
//   指が主の入力（pointer: coarse で細かい指し手が無い）で、画面の短い辺が max_short_px（既定 900）以下か、navigator.deviceMemory が max_memory_gb（既定 4）以下
function detectMobile(cfg) {
  const q = qs.get('mobile');
  if (q === '1') return { on: true, why: '?mobile=1' };
  if (q === '0') return { on: false, why: '?mobile=0' };
  const D = (cfg.mobile && cfg.mobile.detect) || {};
  const coarse = matchMedia('(pointer:coarse)').matches && !matchMedia('(any-pointer:fine)').matches;
  const short = Math.min(screen.width || innerWidth, screen.height || innerHeight), mem = navigator.deviceMemory;
  const small = short <= (Number(D.max_short_px) || 900), low = Number.isFinite(mem) && mem <= (Number(D.max_memory_gb) || 4);
  return { on: coarse && (small || low), why: `指 ${coarse ? 'あり' : 'なし'}・短い辺 ${short}px・メモリ ${Number.isFinite(mem) ? mem + 'GB' : '不明'}` };
}
// WP35 B: ライトマップの組（config.json の lightmaps）。?lm=4k|pc|2k で決め打ち、?lm=jpg で今の JPG（組を使わない）。無ければ今までどおり
//   lightmaps: { dir: 'lm/', format: 'ktx2'|'jpg', pc: '組の名前', mobile: '組の名前', sets: { <名前>: { size: 2048, pages: { <頁>: 4096 }, dir?, format? } } }
//   頁ごとの候補（前から試す）: <dir><tag>_lm_<頁>_<大きさ>.ktx2 → .jpg（同じ大きさ）→ 大きさが 4096 なら今の JPG
function lmPlan(cfg, mobile) {
  const L = cfg.lightmaps, q = qs.get('lm');
  if (!L || !L.sets || q === 'jpg') return { set: null, why: q === 'jpg' ? '?lm=jpg' : 'config.json に lightmaps が無い' };
  if (q && L.sets[q]) return { set: q, why: '?lm=' + q, def: L.sets[q], L };
  const name = mobile.on ? (L.mobile || '2k') : (L.pc || 'pc');
  return L.sets[name] ? { set: name, why: mobile.on ? 'スマホ（' + mobile.why + '）' : 'PC', def: L.sets[name], L } : { set: null, why: `組 ${name} が無い` };
}
let MOBILE = { on: false, why: '' }, LMPLAN = { set: null, why: '' };
let walker, start, floorsAndWalls, roomRef = null;
// WP33: 最初の画面を早く出す（PROG）。法線・粗さの絵・映り込みの撮影・太陽・床の映り込み・シェーダーの下ごしらえは最初の画面の後で行う。
//   ?sync・?capture は今までどおり全部済ませてから出す。読み込みの時刻（秒・ページを開いてから）は TM（__v2.timing）
const PROG = !CAPTURE && !qs.has('sync');
if (qs.has('lmsharp')) LM_SMOOTH.on = false; // WP33: ライトマップを今までどおり双線形で読む（見比べ用）
if (qs.get('panefront') !== null && Number.isFinite(Number(qs.get('panefront')))) PANE_FILM.front = Number(qs.get('panefront')); // WP48c: 窓のガラスの正面の膜の倍率（1 = 今までどおり一様。見比べ用）
const TM = {};
const mark = (k) => { TM[k] = +(performance.now() / 1000).toFixed(2); };
let upgrading = false, ready2 = !PROG; // upgrading: シェーダーを作っている間は描かない（前のコマが見えたまま）。ready2: 後から読む所が済んだ
// 絵を少しずつ GPU に上げる（1 コマに 3 枚まで）。上げた後は映り込みの撮影が軽くなる
// WP35: tick（時間の上限を超えたら次のコマまで待つ関数）を渡すと、枚数ではなく時間で区切る（1 コマに少なくとも 1 枚）
async function warmTextures(tick = null) {
  if (!matInfo || !renderer.initTexture) return;
  const list = [...new Set([...(matInfo.texCache ? matInfo.texCache.values() : []), ...(matInfo.lmCache ? matInfo.lmCache.values() : [])])].filter((t) => t && t.image);
  if (tick) { for (const t of list) { try { renderer.initTexture(t); } catch (e) { /* そのまま */ } await tick(); } return; }
  for (let i = 0; i < list.length; i += 3) {
    for (const t of list.slice(i, i + 3)) { try { renderer.initTexture(t); } catch (e) { /* そのまま */ } }
    await new Promise((r) => requestAnimationFrame(r));
  }
}
// WP35: 後から読む所を、画面を止めずに少しずつ行う（PROG のふつう。?probes=sync で今までどおり一度に）。
//   1 コマに使う時間の上限 BG_MS（ms。config.json の reflect.budget_ms、?probebudget=ms で決め打ち）。上限を超えたら次のコマまで待つ
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
const BG = { t0: 0, ms: 6, log: [] };
const bgBegin = () => { BG.t0 = performance.now(); };
const bgOver = () => performance.now() - BG.t0 > BG.ms;
const bgTick = async () => { if (bgOver()) { await nextFrame(); bgBegin(); } };
let sunRamp = null; // WP35: 太陽の照り返しを 0 から上げる途中 { t, full }
const state = { yaw: 0, pitch: 0, dispY: 0, eye: CONFIG.eyeHeight, vel: new THREE.Vector2(), target: null };
let pano = null, refl = null, minimap = null, inter = null, matInfo = null, ae = null;

// 物件ごとの設定（config.json）。無い・読めないときは {}（地図なし・映り込みなし・glb は CONFIG.glb）
async function loadConfig() {
  try {
    const res = await fetch('./config.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const c = await res.json();
    return c && typeof c === 'object' ? c : {};
  } catch (e) { console.warn('config.json を読めなかった。地図・映り込みなしで続ける', e); return {}; }
}

async function init() {
  mark('init'); // WP47: 本体の JS が読み終わって動き始めた時刻（ここまでの待ちを見る用）
  const cfg = await loadConfig();
  mark('cfg');
  if (Number(cfg.eye_height) > 0) CONFIG.eyeHeight = Number(cfg.eye_height); // WP58: 目線の高さ（m）
  setLensConfig(cfg.lens, qs); applyFov(); // WP64: 画角（config.json の lens・?hfov=・?phfov=）
  state.eye = CONFIG.eyeHeight;
  if (cfg.title) document.title = cfg.title;
  const probes = cfg.reflect && Array.isArray(cfg.reflect.probes) ? cfg.reflect.probes : [];
  const glbUrl = qs.get('glb') || (window.__glb && window.__glb.url) || cfg.glb || CONFIG.glb;
  MOBILE = detectMobile(cfg);
  LMPLAN = lmPlan(cfg, MOBILE);
  // WP35 C: スマホの既定（config.json の mobile。?mobile=1 で PC でも真似る）: 画素の倍率・床の映り込みの解像度・まぶしさ・fps の目標。
  //   撮影点・影の地図・鏡の解像度はタッチの端末と同じ軽い方（LIGHT）
  if (MOBILE.on) {
    const M = cfg.mobile || {};
    const pr = Math.min(window.devicePixelRatio || 1, Number(M.pixel_ratio) > 0 ? Number(M.pixel_ratio) : 1.0);
    if (!CAPTURE) { renderer.setPixelRatio(pr); setPrLevels(pr); resize(); }
    if (cfg.floor_reflect) cfg.floor_reflect = { ...cfg.floor_reflect, scale: Number(M.floor_reflect_scale) > 0 ? Number(M.floor_reflect_scale) : 0.25 };
    cfg.post = { ...(cfg.post || {}), bloom: { ...((cfg.post && cfg.post.bloom) || {}), ...(M.bloom || { scale: 0.25 }) } };
    Q_FPS = 26; DYN_LO = 30; DYN_HI = 50;
    MOBILE.applied = { pixelRatio: pr, floorReflect: cfg.floor_reflect ? cfg.floor_reflect.scale : null, bloom: cfg.post.bloom, lightmaps: LMPLAN.set };
    console.log('スマホの既定:', MOBILE.why, JSON.stringify(MOBILE.applied));
  }
  // WP52: スマホで窓の外を最初の画面と一緒に読むとき（mobile.outside3d_small）は、外の表と形（mobile.outside3d_prefetch の URL）を glb と並べて先に頼む
  //   （index.html の __boot.prefetch。同じ URL の 1 回目にその結果を渡す。頼まないと glb を解いて材を作った後から読み始めて、最初の画面が 1.5 秒ほど遅れた）
  if (PROG && MOBILE.on && cfg.mobile && cfg.mobile.outside3d_later && cfg.mobile.outside3d_small && qs.get('o3small') !== '0' && !qs.has('fallback')
    && window.__boot && window.__boot.prefetch && Array.isArray(cfg.mobile.outside3d_prefetch)) window.__boot.prefetch(cfg.mobile.outside3d_prefetch);
  // WP52: 床の映り込みの見比べ用（?frexp=<露出>・?frrooms=all|near|room・?frkeep=0）。既定は config.json の floor_reflect.exp_ref・rooms・keep
  if (cfg.floor_reflect) {
    const o = {};
    if (qs.get('frexp') !== null && Number.isFinite(Number(qs.get('frexp')))) o.exp_ref = Number(qs.get('frexp'));
    if (qs.get('frrooms')) o.rooms = qs.get('frrooms');
    if (qs.get('frkeep') === '0') o.keep = false;
    cfg.floor_reflect = { ...cfg.floor_reflect, ...o };
  }
  // WP35 B: KTX2 の組を使うときだけ KTX2Loader を読む（three と同じ CDN の examples/jsm/libs/basis/ から変換の道具を読む）。読めなければ JPG で続ける
  let ktx2 = null;
  if (LMPLAN.def && (LMPLAN.def.format || LMPLAN.L.format || 'ktx2') === 'ktx2' && !qs.has('fallback')) {
    try {
      const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
      ktx2 = new KTX2Loader().setTranscoderPath(LMPLAN.L.transcoder || 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/').detectSupport(renderer);
      LMPLAN.support = Object.entries(ktx2.workerConfig).filter(([, v]) => v).map(([k]) => k.replace('Supported', ''));
    } catch (e) { console.warn('KTX2 を使えない。ライトマップは JPG で続ける', e); ktx2 = null; LMPLAN.ktx2Error = String(e && e.message ? e.message : e); }
  }
  const paths = v2Paths(cfg, glbUrl);
  // WP47: 画の仕上げ（post.js）は部屋の中身に関係しないので、glb を待つ間（手が空いている）に作り、空の画面を 1 回描いて仕上げのシェーダー
  //   （まぶしさ・トーンマップ・FXAA・粒子）を先に作っておく（今までは最初のコマで作って 0.2〜0.3 秒かかっていた）。画面は「読み込み中」の幕・最初の絵の下。
  //   ?capture・?sync は今までどおり下（材の後）で作る
  if (POST && PROG && !qs.has('fallback')) {
    try { post = createPost({ renderer, scene, camera, cfg: cfg.post || {}, touch: LIGHT() }); post.render(0); mark('post'); }
    catch (e) { console.warn('画の仕上げの準備に失敗（材の後でもう一度作る）', e); post = null; }
  }
  let room;
  if (qs.has('fallback')) room = buildFallbackRoom();
  else {
    try { room = await loadGlb(glbUrl); }
    catch (e) { console.error('glb を読めなかった:', e); fail('部屋のデータを読み込めませんでした。再読み込みしてください'); return; }
  }
  mark('glb');
  if (GLB_INFO.draco) console.log(`glb の形の圧縮（Draco）: 解く道具 ${DRACO.stats.kind}（準備 ${DRACO.stats.initMs}ms）・${DRACO.stats.n} 個を ${Math.round(DRACO.stats.ms)}ms で解いた`);
  scene.add(room); roomRef = room;
  if (qs.has('fallback')) {
    const aniso = Math.min(isTouch ? 4 : 8, renderer.capabilities.getMaxAnisotropy());
    room.traverse((m) => { if (!m.isMesh) return; for (const mt of [].concat(m.material)) if (mt && mt.map) mt.map.anisotropy = aniso; });
  } else {
    // 材を「繰り返しの絵 × ライトマップ」に作り直す。絵とライトマップが全部そろうまで待つ（映り込みの撮影より前）
    try {
      // WP47: スマホ（PROG）で config.json の mobile.first があれば、最初の画面は小さい絵（first.tex_dir。例 'tex_s/'＝128px）と
      //   小さいライトマップ（<glb のフォルダ><first.lm_dir（既定 'lm/'）><tag>_lm_<頁>_<first.lm_size>.jpg）で出し、最初の画面の後で本番へ差し替える（hqLater）。
      //   ?first=0 で使わない（比べ用）。?capture・?sync は今までどおり最初から本番の絵
      const F = PROG && MOBILE.on && cfg.mobile && cfg.mobile.first && qs.get('first') !== '0' ? cfg.mobile.first : null;
      const first = F ? {
        sheet: (window.__boot && window.__boot.sheet) || null, // 小さい絵とライトマップを並べた 1 枚（make_phone.sh。無ければ下の 1 枚ずつ）
        tex: F.tex_dir ? (r) => r.replace(/^tex\//, F.tex_dir) : null,
        lm: Number(F.lm_size) > 0 ? (pg) => `${paths.dir}${F.lm_dir || 'lm/'}${paths.tag}_lm_${pg}_${Number(F.lm_size)}.jpg` : null,
      } : null;
      // WP22: ツヤのある材（normal・rough_tex・rough < 0.7・metal > 0）は MeshStandard。?basic・?lite・撮影点が無いときは全部 MeshBasic
      matInfo = await applyMaterialsV2(room, {
        renderer, materialsUrl: paths.materials, lightmapUrl: paths.lightmap, basic: BASIC || !probes.length, ktx2, first,
        // 2026-12-08: スマホは繰り返しの絵を mobile.tex_dir（例 'tex_m/'。縦横半分）から読む。GPU の大きさとダウンロードを減らす。景色の板（outside_*）はそのまま
        texRel: MOBILE.on && cfg.mobile && cfg.mobile.tex_dir ? (r) => (/^tex\/outside_/.test(r) ? r : r.replace(/^tex\//, cfg.mobile.tex_dir)) : null,
        onProgress: (d, n) => { $('loading').textContent = `材の絵を読み込み中… ${d}/${n}`; bootBar(0.85 + 0.1 * (n ? d / n : 1)); },
        deferData: PROG, // WP33: 法線・粗さの絵は最初の画面の後で読む（読めたら材に付ける）
      });
      mark('materials');
      if (ktx2) ktx2.dispose(); // 変換の道具（Worker）はもう使わない
      { // WP35 B: ライトマップの組・頁ごとの形式（KTX2 を端末がどの形式に変えたか）・GPU に載る大きさ
        const L = matInfo.lightmaps || {}, pgs = Object.keys(L).sort(), mb = (b) => +(b / 1048576).toFixed(1);
        LMPLAN.pages = L; LMPLAN.gpuMB = mb(pgs.reduce((a, p) => a + (L[p].bytes || 0), 0));
        LMPLAN.formats = [...new Set(pgs.map((p) => L[p].gpu).filter(Boolean))];
        console.log(`ライトマップ: 組 ${LMPLAN.set || '今の JPG'}（${LMPLAN.why}）・GPU ${LMPLAN.gpuMB}MB・形式 ${LMPLAN.formats.join('/')}${LMPLAN.support ? '・端末が使える圧縮 ' + LMPLAN.support.join(',') : ''}・` + pgs.map((p) => `${p} ${L[p].size}${L[p].kind === 'ktx2' ? ' KTX2' : ' JPG'}${L[p].fallback ? '（戻った）' : ''}`).join(' '));
      }
      renderer.toneMappingExposure = matInfo.exposure;
      const s = matInfo.stat;
      if (s.noSpec.size) console.warn('materials.json に無い材（灰色で描く）:', [...s.noSpec].join(', '));
      if (s.noUv1) console.warn(`TEXCOORD_1 の無いメッシュ ${s.noUv1} 個（ライトマップなしで描く）`);
      if (s.failed) toast(`読めなかった絵が ${s.failed} 枚あります（単色で描いています）`);
    } catch (e) {
      console.error('materials.json を読めなかった。灰色の仮の材で続ける', e);
      matInfo = buildMaterialsV2(room, {}, {});
      toast('材の表（materials.json）を読めませんでした。仮の色で表示しています', 8000);
    }
  }
  // WP47: 最初の画面（PROG）では、映り込み（撮影点）が入るまで金属の材（取っ手・水栓など。映り込みが無いと真っ黒に見える）を、同じ絵・同じライトマップの
  //   MeshBasic（matInfo.basicOf）に差し替えておく（「黒い面を出さない」）。後から読む所で映り込みを組み立てる直前（prepareReflections の前）に元へ戻す
  //   （映り込みの材は元の材から作り、撮影点にも今までどおりに写るので、全部そろった後の見え方は変わらない）。差し替えた数は __v2.timing には出さず console に出す
  const metalHold = new Map();
  if (PROG && !BASIC && probes.length && matInfo && matInfo.basicOf) {
    const isDarkMetal = (m) => m && m.isMeshStandardMaterial && m.metalness >= 0.5 && !(m.userData.v2 && Number(m.userData.v2.diffuse) >= 0.5);
    room.traverse((o) => {
      if (!o.isMesh) return;
      const arr = [].concat(o.material);
      if (!arr.some(isDarkMetal)) return;
      const sub = arr.map((m) => (isDarkMetal(m) ? matInfo.basicOf(m) : m));
      metalHold.set(o, o.material); o.material = Array.isArray(o.material) ? sub : sub[0];
    });
    if (metalHold.size) console.log(`映り込みが入るまで金属の材を MeshBasic にした面: ${metalHold.size}`);
  }
  const metalRestore = () => { for (const [o, m] of metalHold) o.material = m; metalHold.clear(); };
  // WP34: 窓の外を奥行きのある景色に（config.json の outside3d があるとき。?outside=flat で今の景色の板のまま）。
  let outside3d = null;
  // WP46: スマホで config.json の mobile.outside3d_later が true なら、窓の外の奥行きは最初の画面の後で読む（最初の画面までのダウンロードを約 3.4MB 減らす）。
  //   それまでは今の景色の板で描く。読めたら景色の網を隠したままシェーダーを裏で作り（compileAsync）、できてから板と入れ替える（止まらないように）。
  //   映り込みの撮影（後から読む所）は入れ替えの後に始める（撮影点に今までどおり奥行きのある景色が写る）。PC・?capture・?sync は今までどおり最初の画面の前に読む
  const O3_LATER = PROG && MOBILE.on && !!(cfg.mobile && cfg.mobile.outside3d_later) && qs.get('outside3d') !== 'now';
  const logOutside = () => {
    if (!outside3d) return;
    if (outside3d.enabled) console.log(`窓の外の奥行き: 層 ${outside3d.layers.length}・三角形 ${outside3d.tris}・${outside3d.ms}ms・隠した ${outside3d.hidden.join(',')}${O3_LATER ? '（最初の画面の後で読んだ）' : ''}`);
    else console.log('窓の外の奥行き: 使わない（' + outside3d.reason + '）');
  };
  // WP49: 窓の外の組が遠い物（焼いた街 ?outside=cg の建物・地面。〜200m）を持つときは、カメラの far をその値まで延ばす（今は 60m）。
  //   z ファイティングは近い面（near 0.05）でほぼ決まり、far 60 → 400 で 1m 先の深さの細かさは 0.1% しか変わらない（outside_cg/README.md）
  const applyOutsideFar = (o) => { if (o && o.enabled && !qs.get('camfar') && o.camFar > camera.far) { camera.far = o.camFar; applyFov(); } };
  // WP52（2026-12-09）: スマホで mobile.outside3d_small が true なら、窓の外の CG を小さい絵（縦横 1/8）で最初の画面と一緒に読み、最初の画面の後で本番の絵に差し替える
  //   （今までは最初の画面の後まで「仮の景色の板」で、読めた所で別の絵（CG）に入れ替わるのが見えた。依頼者「外の風景も、最初と動いた時に結構ブレる」）。
  //   形・明るさ・かすみは最初から本番と同じで、差し替えは細かくなるだけ。?o3small=0 で今までどおり（O3_LATER）
  const O3_SMALL = O3_LATER && !!(cfg.mobile && cfg.mobile.outside3d_small) && qs.get('o3small') !== '0';
  if (!qs.has('fallback') && (!O3_LATER || O3_SMALL)) {
    try {
      outside3d = await loadOutside3d({ scene, room, config: cfg, qs, small: O3_SMALL, aniso: renderer.capabilities.getMaxAnisotropy() }); // WP52: 外の絵の異方性は端末の最大
      applyOutsideFar(outside3d); // WP49
      outAdaptSet(outside3d, cfg); // WP48c
      logOutside();
    } catch (e) { console.warn('窓の外の奥行き（outside3d）の準備に失敗。今の景色の板のまま続ける', e); outside3d = null; }
  }
  // WP46: 最初の画面の後で窓の外を読む（O3_LATER のとき）。済んだら __v2.timing.outside3d
  async function outsideLater() {
    if (O3_SMALL) { // WP52: 小さい絵で読んである → 本番の絵に差し替えるだけ
      try { if (outside3d && outside3d.upgrade) { const n = await outside3d.upgrade({ renderer, tick: nextFrame }); console.log(`窓の外の絵を本番に差し替えた: ${n} 枚・${outside3d.upgradeMs}ms`); } }
      catch (e) { console.warn('窓の外の本番の絵に差し替えられない（小さい絵のまま続ける）', e); }
      mark('outside3d');
      return;
    }
    try {
      const st = await loadOutside3d({ scene, room, config: cfg, qs, aniso: renderer.capabilities.getMaxAnisotropy() }); // WP52: 異方性は端末の最大
      // ここまでの間に描いてはいない（loadOutside3d の最後の同期の部分から続けて動く）。景色の網を隠し、隠された板を戻してから、網のシェーダーを裏で作る
      const olds = [];
      if (st.enabled && st.group) {
        st.group.visible = false;
        room.traverse((o) => { if (st.hidden.includes(o.name)) olds.push(o); });
        for (const o of olds) o.visible = true;
        const prevT = renderer.getRenderTarget(), rt = post ? new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }) : null;
        try { st.group.visible = true; renderer.setRenderTarget(rt); const p = renderer.compileAsync(st.group, camera, scene); renderer.setRenderTarget(prevT); st.group.visible = false; await p; }
        catch (e) { renderer.setRenderTarget(prevT); console.warn('窓の外のシェーダーの下ごしらえに失敗（そのまま入れ替える）', e); }
        if (rt) rt.dispose();
        // 景色の絵も 1 コマに 1 枚ずつ GPU に上げておく（入れ替えのコマで一度に上げると 0.3 秒ほど止まった）
        const texs = new Set();
        st.group.traverse((o) => { if (o.isMesh) for (const m of [].concat(o.material)) for (const t of [m.map, m.alphaMap]) if (t && t.image) texs.add(t); });
        for (const t of texs) { try { renderer.initTexture(t); } catch (e) { /* 描くときに上げる */ } await nextFrame(); }
        applyOutsideFar(st); // WP49: 入れ替えの前に far を延ばす
        st.group.visible = true; for (const o of olds) o.visible = false;
      }
      outside3d = st;
      outAdaptSet(outside3d, cfg); // WP48c
      logOutside();
    } catch (e) { console.warn('窓の外の奥行き（outside3d）の準備に失敗。今の景色の板のまま続ける', e); outside3d = null; }
    mark('outside3d');
  }
  // 自動露出（config.json の auto_exposure があるとき。?noae で切る）。基準の露出は materials.json の _exposure
  // WP22: 測りの描画では鏡を描かない（refl.withoutMirrors）。実時間の画面では画素を非同期で読む（コマ撮りは毎回同じ結果になるよう同期）
  if (!qs.has('fallback') && !qs.has('noae') && cfg.auto_exposure) {
    try {
      ae = createAutoExposure({ renderer, scene, camera, base: renderer.toneMappingExposure, cfg: cfg.auto_exposure,
        wrap: (f) => outsideRaw(() => aeOutside(() => (refl ? refl.withoutMirrors(f) : f()))), async: !CAPTURE, // WP62: 測りでは外を空の色にしない（aeOutside） // WP48c: 測りでは窓の外を元の明るさで（outsideRaw）
        aim: (yaw, pitch) => setView(camera, yaw, pitch, VCORR) }); // WP33: calibrate で向きを変えるときもレンズのずらしを使う
    } catch (e) { console.warn('自動露出を使えない。露出は固定で続ける', e); ae = null; }
  }
  const parts = collectParts(room);
  if (!parts.floors.length) console.warn('floor_ のメッシュが無い');
  walker = new Walker({ floors: parts.floors, colliders: parts.colliders, radius: CONFIG.bodyRadius });
  floorsAndWalls = parts.floors.concat(parts.colliders);
  // 撮った地点（pano/spots.json）。読めなければ何も出さない。v2: 印は「360度の写真」ボタンを押したときだけ
  try { pano = await createPano({ scene, camera, renderer, walker, state, floorsAndWalls, qs, isTouch, eyeHeight: CONFIG.eyeHeight, postOn: () => !!post }); }
  catch (e) { console.warn('地点の準備に失敗。写真の切り替えなしで続ける', e); pano = null; }
  if (pano) pano.showMarks = false;
  start = startPose(cfg);
  resetPose();
  // WP26: 画の仕上げ（失敗したら今までどおり直接描く）
  if (POST) {
    try {
      if (!post) post = createPost({ renderer, scene, camera, cfg: cfg.post || {}, touch: LIGHT() }); // WP47: スマホ（PROG）は glb を待つ間に作ってある
      // HDR の描画先ではガラスの重ね方が線形になって窓の外が霞むので、ガラスの不透明度を下げる（post.js の説明）
      if (matInfo) for (const m of matInfo.list) if (m.userData.v2 && m.userData.v2.kind === 'glass') m.opacity *= post.state.glass;
      msaaStart(); // WP48b: スマホは主の描き先を MSAA に（下の MSAA）
    } catch (e) { console.warn('画の仕上げの準備に失敗。仕上げなしで続ける', e); post = null; }
  }

  // WP33: 映り込み・太陽・床の映り込み・シェーダーの下ごしらえ（重い所）。ふつうは最初の画面を出した後で行う（PROG）。
  //   コマ撮り（?capture）と ?sync は今までどおり最初の画面の前に済ませる（毎回同じ結果になるように）
  async function upgrade() {
    metalRestore(); // WP47: 金属の材を元に戻す（上の metalHold）
    if (matInfo && matInfo.loadDeferred) { await matInfo.loadDeferred(); mark('data'); } // 法線・粗さの絵を読み始め、読めて材に付くまで
    if (PROG) await warmTextures(); // 絵を少しずつ GPU に上げておく（映り込みを撮るときに一度に上げて止まらないように）
    if (PROG) upgrading = true; // ここからシェーダーができるまでは描かない（作りかけの材で描くと、その場でシェーダーを作って止まるため）
    else if (walker) { camera.position.set(walker.pos.x, walker.pos.y + CONFIG.eyeHeight, walker.pos.z); camera.updateMatrixWorld(); }
    // 床・台の映り込みと鏡（?lite で切る。config.json の reflect.probes が無い・空でも切る）。
    // WP22: ツヤのある材に部屋ごとの映り込み（撮るのは読み込み後に1回）。鏡は見えるときだけ描く。?basic は今までの目印（refl）の面だけ
    if (!qs.has('lite') && !qs.has('fallback') && probes.length) {
      try {
        refl = setupReflections(room, scene, renderer, { touch: LIGHT(), probes, walker, legacy: qs.has('basic'), basicOf: matInfo && matInfo.basicOf ? matInfo.basicOf : (m) => m });
        console.log(`映り込み: 撮影点 ${refl.probes}（撮る ${refl.captureMs}ms）・ツヤの面 ${refl.gloss}・鏡 ${refl.mirrors}${refl.legacy ? '（?basic: 目印の面 ' + refl.count + '）' : ''}`);
      } catch (e) { console.warn('映り込みの準備に失敗。なしで続ける', e); refl = null; }
    }
    // WP26: 太陽の照り返し（ツヤの材があるときだけ。影の地図は次の描画で1回だけ作る）
    if (!BASIC && !qs.has('fallback') && !qs.has('nosun') && matInfo && matInfo.stat && matInfo.stat.gloss) {
      try {
        const getJson = async (u) => { try { const r = await fetch(u, { cache: 'no-cache' }); return r.ok ? await r.json() : null; } catch (e) { return null; } };
        const planUrls = [].concat((cfg.minimap && cfg.minimap.plan) || ['./plan/plan_v2.json', './plan/plan.json']);
        let plan = null; for (const u of planUrls) { plan = await getJson(u); if (plan && plan.sun) break; }
        const sun = sunFrom({ sceneExtra: await getJson(paths.sceneExtra), matSun: matInfo.table && matInfo.table._sun, plan });
        if (sun) {
          sunInfo = setupSun({ scene, renderer, room, sun, cfg: cfg.sun || {}, touch: LIGHT(), rooms: probes });
          console.log(`太陽: ${sunInfo.src}・色 ${sunInfo.color.join(',')}・向き ${sunInfo.dir.toArray().map((v) => v.toFixed(3)).join(',')}・強さ ${sunInfo.intensity}・広がり ${sunInfo.spread}・影の地図 ${sunInfo.mapSize}px（1 画素 ${sunInfo.texelMm}mm）・受ける面 ${sunInfo.receivers}・部屋の外で受けない面 ${sunInfo.unlit}`);
        } else console.warn('太陽の向きが分からない（scene_extra.json・plan_v2.json に sun が無い）。照り返しなしで続ける');
      } catch (e) { console.warn('太陽の準備に失敗。照り返しなしで続ける', e); sunInfo = null; }
    }
    // WP30: 床の平面の映り込み（config.json の floor_reflect があるときだけ。?nofloor で切る。映り込みが無い・?basic では使わない）
    if (!BASIC && refl && !refl.legacy && cfg.floor_reflect && cfg.floor_reflect.on !== false && !qs.has('nofloor')) {
      try {
        floorRefl = setupFloorReflection({ renderer, scene, room, walker, refl, cfg: cfg.floor_reflect, rooms: probes });
        console.log(`床の映り込み: 床 ${floorRefl.state.floors} 面・材 ${floorRefl.state.materials}・解像度 ×${floorRefl.state.scale}`);
      } catch (e) { console.warn('床の映り込みの準備に失敗。なしで続ける', e); floorRefl = null; }
    }
    if (qs.has('debug') || CAPTURE) window.__refl = refl;
    mark('refl');
    // WP22: シェーダーを先に作っておく（歩いて別の部屋の材が初めて見えたときに引っかからないように）。WP33: 最初の画面の後は止まらない作り方（compileAsync）
    try {
      camera.updateMatrixWorld();
      if (PROG && renderer.compileAsync) await renderer.compileAsync(scene, camera);
      else renderer.compile(scene, camera);
    } catch (e) { console.warn('シェーダーの下ごしらえに失敗（そのまま続ける）', e); }
    upgrading = false; ready2 = true; quality.t = -1.0;
    mark('all');
    console.log('読み込みの時刻（秒）:', JSON.stringify(TM));
  }
  // WP35: 後から読む所を止めずに行う（PROG のふつう）。今の upgrade() との違い:
  //   ・法線・粗さの絵は読んでも今の材には付けない（付けると次のコマでシェーダーを作り直して止まる）。映り込みの材の写しにだけ付ける。
  //   ・映り込みの撮影点は、立っている部屋に近い順に 1 面ずつ、1 コマ BG.ms までで撮る（reflect.js の prepareReflections）。
  //   ・一番近い撮影点を撮れたら、映り込み・太陽・床の映り込みの材を「画面に出さずに」組み立て（元の材に戻しておく）、
  //     そのシェーダーを裏で作る（compileAsync。仕上げの描画先と太陽ありの状態で。少しずつ）。作っている間も残りの撮影点を撮る。
  //   ・できたら影の地図を1回だけ描き（何も映らないカメラで太陽だけ入れる）、次のコマで材を入れ替え、映り込み・太陽を 0.6 秒で上げる（チカッとしない）。
  //   ・入れ替えた後に撮る撮影点は、撮る間だけ映り込み・太陽・鏡を消して（値だけ）、撮り終えたらその部屋の映り込みを上げる。
  async function upgradeProgressive() {
    const cfgMs = Number(cfg.reflect && cfg.reflect.budget_ms), qMs = Number(qs.get('probebudget'));
    BG.ms = qMs > 0 ? qMs : cfgMs > 0 ? cfgMs : BG.ms;
    const lg = (k) => { mark(k); BG.log.push([k, +(performance.now() / 1000).toFixed(3)]); };
    if (matInfo && matInfo.loadDeferred) { await matInfo.loadDeferred({ attach: false }); lg('data'); }
    await nextFrame(); bgBegin();
    await warmTextures(bgTick); // 法線・粗さの絵も GPU に上げておく（入れ替えのコマで一度に上げないように）
    lg('warm');
    await nextFrame(); bgBegin();
    metalRestore(); // WP47: 金属の材を元に戻してから映り込みを組み立てる（ツヤの面の数え方・撮影点の写り方を今までと同じにする）
    const R = prepareReflections(room, scene, renderer, { touch: LIGHT(), probes, walker, basicOf: matInfo && matInfo.basicOf ? matInfo.basicOf : (m) => m });
    if (!R.ok) { if (matInfo && matInfo.attachDeferred) matInfo.attachDeferred(); refl = R.out; lg('refl'); lg('all'); ready2 = true; quality.t = -1.0; return; }
    // 太陽の向き（組み立ては1コマの中で一度に行うので、読み込みは先に済ませる）
    let sunData = null;
    if (!BASIC && !qs.has('nosun') && matInfo && matInfo.stat && matInfo.stat.gloss) {
      try {
        const getJson = async (u) => { try { const r = await fetch(u, { cache: 'no-cache' }); return r.ok ? await r.json() : null; } catch (e) { return null; } };
        const planUrls = [].concat((cfg.minimap && cfg.minimap.plan) || ['./plan/plan_v2.json', './plan/plan.json']);
        let plan = null; for (const u of planUrls) { plan = await getJson(u); if (plan && plan.sun) break; }
        sunData = sunFrom({ sceneExtra: await getJson(paths.sceneExtra), matSun: matInfo.table && matInfo.table._sun, plan });
        if (!sunData) console.warn('太陽の向きが分からない（scene_extra.json・plan_v2.json に sun が無い）。照り返しなしで続ける');
      } catch (e) { console.warn('太陽の準備に失敗。照り返しなしで続ける', e); sunData = null; }
    }
    await nextFrame(); bgBegin();
    const order = [];
    const capture = async (deadlineOk = () => true) => { // 次の撮影点を1つ撮り終えるまで（1 コマ BG.ms まで）
      const i = R.nextProbe(camera.position); if (i < 0) return -1;
      while (!R.captureStep(i, BG.t0 + BG.ms)) { await nextFrame(); bgBegin(); if (!deadlineOk()) return -2; }
      order.push(R.probes[i].id); return i;
    };
    // 1) 一番近い撮影点
    await capture();
    lg('probe1');
    await nextFrame(); bgBegin();
    // 2) 組み立て（画面には出さない。同じコマの中で一度に）: 今の材を控え → 映り込み・太陽・床の映り込みを入れる → 新しい材を控えて元に戻す
    const before = new Map(), after = new Map();
    room.traverse((o) => { if (o.isMesh) before.set(o, o.material); });
    let fr = null;
    R.build({ onClone: matInfo && matInfo.fillDeferred ? matInfo.fillDeferred : null });
    if (sunData) {
      try {
        sunInfo = setupSun({ scene, renderer, room, sun: sunData, cfg: cfg.sun || {}, touch: LIGHT(), rooms: probes });
        sunInfo.light.visible = false; // 入れ替えるまでは出さない（出すと今の材のシェーダーを作り直す）
        console.log(`太陽: ${sunInfo.src}・色 ${sunInfo.color.join(',')}・向き ${sunInfo.dir.toArray().map((v) => v.toFixed(3)).join(',')}・強さ ${sunInfo.intensity}・広がり ${sunInfo.spread}・影の地図 ${sunInfo.mapSize}px（1 画素 ${sunInfo.texelMm}mm）・受ける面 ${sunInfo.receivers}・部屋の外で受けない面 ${sunInfo.unlit}`);
      } catch (e) { console.warn('太陽の準備に失敗。照り返しなしで続ける', e); sunInfo = null; }
    }
    if (!BASIC && cfg.floor_reflect && cfg.floor_reflect.on !== false && !qs.has('nofloor')) {
      try {
        fr = setupFloorReflection({ renderer, scene, room, walker, refl: R.out, cfg: cfg.floor_reflect, rooms: probes });
        console.log(`床の映り込み: 床 ${fr.state.floors} 面・材 ${fr.state.materials}・解像度 ×${fr.state.scale}`);
      } catch (e) { console.warn('床の映り込みの準備に失敗。なしで続ける', e); fr = null; }
    }
    room.traverse((o) => { if (o.isMesh) after.set(o, o.material); });
    for (const [o, m] of before) o.material = m;
    lg('staged');
    // 3) 新しい材のシェーダーを裏で作る（compileAsync）。描くのと同じ状態（仕上げの描画先＝線形の HDR、太陽あり）で作る。
    //    材ごとに代わりのメッシュ（同じ形・新しい材）を作り、数個ずつ。作っている間も残りの撮影点を撮る
    //    今までの材（MeshBasic など）も入れる: three は太陽の数をシェーダーの鍵に入れるので、入れ替えの後に初めて描く材はその場で作り直すため
    const reps = new Map();
    for (const [o, m] of after) for (const x of [].concat(m)) if (x && !reps.has(x)) reps.set(x, o);
    for (const r of (R.out.reflectorMeshes || [])) reps.set(r.material, r);
    const rtC = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
    const targets = post ? [rtC] : [rtC, null]; // 仕上げなし（?nopost）は画面に直接描く分も
    //    鏡に写る物（鏡ごとの層）は鏡の中では太陽なしで描かれるので、太陽なしのシェーダーも作る
    const pend = [], list = [...reps], mMask = R.out.mirrorLayerMask || 0;
    const compileOne = (mat, o, withSun) => {
      const g = new THREE.Group(); g.add(new THREE.Mesh(o.geometry, mat));
      const prevT = renderer.getRenderTarget();
      if (sunInfo) sunInfo.light.visible = withSun;
      try { for (const t of targets) { renderer.setRenderTarget(t); pend.push(renderer.compileAsync(g, camera, scene)); } }
      catch (e) { console.warn('シェーダーの下ごしらえに失敗（そのまま続ける）', e); }
      finally { renderer.setRenderTarget(prevT); if (sunInfo) sunInfo.light.visible = false; }
    };
    for (const [mat, o] of list) {
      compileOne(mat, o, true);
      if (sunInfo && (o.layers.mask & mMask)) compileOne(mat, o, false);
      await bgTick();
    }
    lg('compile_issued');
    let compiled = false; Promise.all(pend).then(() => { compiled = true; }, () => { compiled = true; });
    while (!compiled) { if ((await capture(() => !compiled)) === -1) await nextFrame(); bgBegin(); }
    lg('compiled2');
    // できたシェーダーの uniform・attribute の場所を先に読んでおく（three は初めて使うコマで読むので、入れ替えのコマに重なって止まるため）
    for (const pr of renderer.info.programs.slice()) { try { pr.getUniforms(); pr.getAttributes(); } catch (e) { /* 描くときに読む */ } await bgTick(); }
    lg('progwarm');
    // 4) 影の地図を1回だけ描く（何も映らないカメラ＝主の描画は空。影を落とす物は太陽の影のカメラで描かれる）
    if (sunInfo) {
      const c0 = new THREE.PerspectiveCamera(1, 1, 0.01, 0.02); c0.position.set(0, -1e4, 0); c0.lookAt(0, -2e4, 0); c0.updateMatrixWorld();
      const prevT = renderer.getRenderTarget(), inten = sunInfo.light.intensity;
      sunInfo.light.visible = true; sunInfo.light.intensity = 0; renderer.shadowMap.needsUpdate = true;
      try { renderer.setRenderTarget(rtC); renderer.render(scene, c0); } catch (e) { console.warn('影の地図の下ごしらえに失敗', e); }
      finally { renderer.setRenderTarget(prevT); sunInfo.light.visible = false; sunInfo.light.intensity = inten; }
      lg('shadow');
      await nextFrame(); bgBegin();
    }
    rtC.dispose();
    // 5) 入れ替え: 新しい材・太陽・床の映り込み・鏡。撮れている部屋の映り込みと太陽は 0.6 秒で上げる
    for (const [o, m] of after) o.material = m;
    refl = R.out; floorRefl = fr;
    if (sunInfo) { sunInfo.light.visible = sunInfo.enabled; sunRamp = { t: 0, full: sunInfo.intensity }; sunInfo.light.intensity = 0; }
    for (const u of R.fades) u.value = 0;
    const live = new Set(); for (const [, m] of after) for (const x of [].concat(m)) live.add(x);
    R.probes.forEach((p, i) => { if (R.envs[i]) { R.setEnv(i, R.envs[i], live); R.fadeIn(i); } }); // 組み立てた後に撮れた部屋の映り込みもここで入れる
    R.onEnv = (i, env) => { R.setEnv(i, env, live); R.fadeIn(i); };
    let sunKeep = 0;
    R.live({ mask: (on) => { if (!sunInfo) return; if (on) { sunKeep = sunInfo.light.intensity; sunInfo.light.intensity = 0; } else sunInfo.light.intensity = sunKeep; } });
    if (qs.has('debug') || CAPTURE) window.__refl = refl;
    lg('refl');
    console.log(`映り込み: 撮影点 ${refl.probes}（1 コマ ${BG.ms}ms まで。入れ替えまでに ${order.length} か所）・ツヤの面 ${refl.gloss}・鏡 ${refl.mirrors}`);
    // 6) 残りの撮影点（撮る間だけ映り込み・太陽・鏡を消す）
    await nextFrame(); bgBegin();
    while ((await capture()) >= 0) { /* 次へ */ }
    R.finish();
    if (matInfo && matInfo.attachDeferred) matInfo.attachDeferred(); // 元の材にも付けておく（もう画面には出ていない）
    refl.progressive = { budgetMs: BG.ms, order, log: BG.log.slice() };
    console.log(`映り込みの撮影: ${order.join('→')}（撮る ${refl.captureMs}ms・1 コマ ${BG.ms}ms まで）`);
    ready2 = true; quality.t = -1.0;
    lg('all');
    console.log('読み込みの時刻（秒）:', JSON.stringify(TM));
  }
  const PROG2 = PROG && qs.get('probes') !== 'sync' && !BASIC && !qs.has('fallback') && probes.length > 0;
  if (!PROG) await upgrade();
  // 収納（storages.json）。読めなければ収納のボタンを出さない（部屋の扉の開け閉めは storages.json が無くても使える）
  let stList = [];
  if (!qs.has('fallback')) {
    try { const r = await fetch(paths.storages, { cache: 'no-cache' }); if (!r.ok) throw new Error(`HTTP ${r.status}`); stList = await r.json(); }
    catch (e) { console.warn('storages.json を読めなかった。収納のボタンなしで続ける', e); }
  }
  try { inter = createInteract({ room, camera, walker, state, storages: Array.isArray(stList) ? stList : (stList.storages || []), eyeHeight: CONFIG.eyeHeight, pano }); }
  catch (e) { console.warn('収納・扉の準備に失敗。開け閉めなしで続ける', e); inter = null; }
  setupButtons();
  setupExtraSpaces(cfg, () => outside3d); // WP53: 別の場所（B1 のトランクルームなど）
  if (qs.has('debug') || CAPTURE) { // 確かめる用（?debug のときだけ。コマ撮りでも使う）
    window.__pano = pano; window.__state = state;
    window.__refl = refl; // setupReflections の戻り値（count・mirrors・lite・probes・setLite(bool)）。映り込みなしなら null
    window.__v2 = {
      get storages() { return inter ? inter.storages.map((s) => ({ id: s.id, label: s.label, open: s.open, leaves: s.leaves.map((l) => l.leaf.name) })) : []; },
      open: (id) => inter && inter.open(id),
      close: (id) => inter && inter.close(id),
      goTo: (id) => inter && inter.goTo(id),
      toggleDoor: (name) => inter && inter.toggleDoor(name),
      hit: (x, y) => inter && inter.hitName(x, y), // 画面の (x,y) を押したら何に当たるか
      get doors() { return inter ? inter.doors.map((d) => ({ name: d.name, open: d.open, sign: d.sign, angle: d.angle })) : []; },
      materials: summarize(matInfo),
      get outside3d() { return outside3d; }, // WP34
      get outblur() { const o = OUTBLUR.st; return o ? { on: o.on, levels: o.levels, w: o.w, h: o.h, ms: +o.ms.toFixed(2), frames: o.frames, setOn: (v) => { o.on = !!v; } } : null; }, // WP61
      get xspace() { const c = XS.cur; return { cur: c ? c.id : null, enterMs: XS.enterMs ?? null, list: XS.list.map((x) => ({ id: x.id, loaded: !!x.group, loadMs: x.loadMs ?? null })), pos: walker ? [+walker.pos.x.toFixed(3), +walker.pos.y.toFixed(3), +walker.pos.z.toFixed(3)] : null, door: c && c.doorSw ? +c.doorSw.a.toFixed(2) : null, doorOpen: c && c.doorSw ? c.doorSw.open : null, doorBtn: XS.dbtn && XS.dbtnVis ? XS.dbtn.textContent : null }; }, // WP53（door: WP55 の扉の開き 0〜1、doorOpen・doorBtn: WP56）
      xsEnter: (id) => { const x = XS.list.find((v) => v.id === id); return x ? xsEnter(x) : null; }, xsLeave: () => xsLeave(), // WP53（確かめ用）
      get outAdapt() { return { k: OUTADAPT.k, f: +OUTADAPT.f.toFixed(4), on: !!OUTADAPT.o3, paneFront: PANE_FILM.front }; }, // WP48c: 外の明るさの倍率（今）と窓のガラスの正面の膜の倍率
      missing: inter ? inter.missing : [],
      // 自動露出: 今の露出・目標・輝度の対数平均。measure() = 今の見え方を測る、calibrate(n) = この位置で n 方向に回して測った相乗平均（key を決める用）
      get ae() { return ae ? { ...ae.state, measure: () => ae.measure(), calibrate: (n, pitch) => ae.calibrate(n, pitch), setOn: (v) => ae.setOn(v) } : { on: false, exposure: renderer.toneMappingExposure }; },
      paths: { glb: glbUrl, ...paths, lightmap: paths.lightmap('<頁>') },
      // WP22: 速さの自動調整の状態（level 0〜3・画素の倍率・鏡の解像度・映り込みを切ったか・直近の fps）と、段を決め打つ setQuality(n)
      get quality() { return qualityState(); },
      setQuality: (n) => { while (quality.level < Math.min(Q_MAX, n)) stepQuality(null); return qualityState(); },
      // WP48b: MSAA の数を決め打つ・FXAA を入れ切りする（確かめ用。FXAA を切ると描き先の入れ替わりの数が変わるので MSAA の描き先も選び直す）
      setMsaa: (n) => setMsaa(Math.max(0, Math.round(Number(n) || 0)), '決め打ち'),
      setFxaa: (on) => { const p = post && post.composer.passes.find((x) => x.material && x.material.uniforms && x.material.uniforms.resolution); if (!p) return null; p.enabled = !!on; MSAA.fxaa = !!on; if (MSAA.n > 0) setMsaa(MSAA.n, 'FXAA を入れ切りした'); return p.enabled; },
      // WP26: 太陽（照り返しと影）と画の仕上げの状態
      get sun() { return sunInfo ? { src: sunInfo.src, dir: sunInfo.dir.toArray(), color: sunInfo.color, intensity: sunInfo.intensity, spread: sunInfo.spread, mapSize: sunInfo.mapSize, texelMm: sunInfo.texelMm, casters: sunInfo.casters, receivers: sunInfo.receivers, unlit: sunInfo.unlit, enabled: sunInfo.enabled } : null; },
      get post() { return post ? { ...post.state } : null; },
      get timing() { return { ...TM, prog: PROG, ready: ready2 }; }, // WP33: 読み込みの時刻（秒）
      // WP46: glb の形の圧縮（draco = Draco で縮めた glb か、kind = 解く道具 wasm|js、prims = 解いた数、decodeMs・initMs = 解く・道具の準備の時間）
      get glbInfo() { return { ...GLB_INFO, ...(GLB_INFO.draco ? { kind: DRACO.stats.kind, prims: DRACO.stats.n, decodeMs: Math.round(DRACO.stats.ms), initMs: DRACO.stats.initMs } : {}) }; },
      get lightmaps() { return { set: LMPLAN.set, why: LMPLAN.why, gpuMB: LMPLAN.gpuMB, formats: LMPLAN.formats, support: LMPLAN.support || null, ktx2Error: LMPLAN.ktx2Error || null, pages: LMPLAN.pages || null }; }, // WP35 B
      get mobile() { return { ...MOBILE }; }, // WP35 C
      get slow() { return SLOW.slice(); }, // WP35: 描くのに 40ms を超えたコマ
      // WP33: 画角とレンズのずらし（vcorr = 縦の線の補正をしているか、fov = 縦の画角、hfov = 横の画角、zoom = ピンチの倍率、shift = ずらしの角度、tilt = カメラの傾き。角度は度）
      get lens() { const hf = (2 * Math.atan(Math.tan((camera.fov * Math.PI) / 360) * camera.aspect) * 180) / Math.PI; return { vcorr: VCORR, fov: +camera.fov.toFixed(2), hfov: +hf.toFixed(2), aspect: +camera.aspect.toFixed(3), zoom, shift: +(((camera.userData.lensShift || 0) * 180) / Math.PI).toFixed(2), tilt: +((camera.rotation.x * 180) / Math.PI).toFixed(2), e9: +camera.projectionMatrix.elements[9].toFixed(4) }; },
      setZoom: (z) => { zoom = Math.max(LENS.zoomMin, Math.min(LENS.zoomMax, Number(z) || 1)); applyFov(); return zoom; },
      three: { renderer, scene, camera, get post() { return post; }, get sunLight() { return sunInfo; }, get floorRefl() { return floorRefl; } }, // 速さを測る用・確かめ用（WP26: post＝画の仕上げ、sunLight＝太陽）
      // 確かめ用: その位置（m）・向き（度。ビューアの yaw）・上下（度）へ移す
      place: (x, z, yawDeg = 0, pitchDeg = 0) => {
        if (!walker.place(x, z)) return false;
        state.dispY = walker.pos.y; state.vel.set(0, 0); state.target = null;
        state.yaw = (yawDeg * Math.PI) / 180; state.pitch = (pitchDeg * Math.PI) / 180; return true;
      },
    };
  }
  // ?spot=421 のように付けると、その地点の360度から始める（v1 と同じ）。config.json の start_spot も同じ。v2 の既定は歩く画面から
  const startSpot = pano && pano.byId.get(Number(qs.get('spot') || cfg.start_spot));
  if (startSpot) pano.goTo(startSpot, { instant: true });
  // WP33: 最初の画面を早く出すとき（PROG）は、最初の1コマを描いてから「読み込み中」の幕を外す（幕を外してから描き終わるまで黒い画面が見えないように）。
  //   見えている物のシェーダーは compileAsync で先に作る（?precompile=0 で作らずに描く＝確かめ用）
  if (PROG) {
    $('loading').textContent = '表示の準備中…';
    if (qs.get('precompile') !== '0' && renderer.compileAsync) {
      // WP35: 仕上げ（post）を使うときは、描くのと同じ形（線形の HDR の描画先）で作る（画面向けで作ると、最初のコマ・映り込みの撮影で作り直していた）
      const prevT = renderer.getRenderTarget(), rtP = post ? new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }) : null;
      try { camera.position.set(walker.pos.x, walker.pos.y + state.eye, walker.pos.z); aimCamera(); renderer.setRenderTarget(rtP); const p = renderer.compileAsync(scene, camera); renderer.setRenderTarget(prevT); await p; } catch (e) { renderer.setRenderTarget(prevT); /* そのまま描く */ }
      if (rtP) rtP.dispose();
      mark('compiled');
    }
  } else { $('loading').style.display = 'none'; mark('shown'); }
  if (!qs.has('nomap') && cfg.minimap) {
    try { minimap = await createMinimap({ camera, walker, state, pano, isTouch, qs, map: cfg.minimap, storageKey: cfg.storage_key, marksOn: () => !!(pano && pano.showMarks) }); }
    catch (e) { console.warn('図面の準備に失敗', e); }
  }
  if (CAPTURE) { window.__v2.capture = makeCapture(); return; } // 実時間の描画の繰り返しは始めない
  showHelp();
  mark('loop');
  renderer.setAnimationLoop(frame);
  if (PROG) {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    $('loading').style.display = 'none'; mark('shown');
    mark('first');
    hidePreview(); // WP47: 前もって撮った最初の絵を外す（3D の最初のコマを描いた後）
    // WP47: 最初の画面を小さい絵で出したとき（mobile.first）は、まず本番の絵・ライトマップに差し替える（近い物から・1 コマに 1 枚）。済んだら __v2.timing.hq
    //   本番の絵を全部頼み終えたら（onIssued）、窓の外（O3_LATER）と法線・粗さの絵（loadDeferred。読むだけ）も読み始める（回線を空けないように。
    //   同じ所へは同時に 6 本までで先に頼んだ物から届くので、本番の絵が先）。映り込みの撮影など（後から読む所）は、本番の絵と窓の外の両方が済んでから
    let issued = null; const issuedP = new Promise((r) => { issued = r; });
    const hqLater = async () => {
      if (!matInfo || !matInfo.upgradeHQ || !matInfo.hqPending) return;
      const n = await matInfo.upgradeHQ({ pos: camera.position.clone(), tick: async () => { await nextFrame(); }, onIssued: () => { mark('hq_issued'); issued(); } });
      mark('hq');
      console.log(`本番の絵に差し替えた: ${n} 枚（近い順: ${(matInfo.hqOrder || []).slice(0, 8).join(', ')}…）`);
    };
    const hqP = hqLater().catch((e) => console.warn('本番の絵への差し替えで失敗（小さい絵のまま続ける）', e)).finally(() => issued());
    // WP46: O3_LATER なら窓の外を読んで入れ替えてから、後から読む所（映り込みの撮影など）へ
    const o3P = issuedP.then(() => {
      if (PROG2 && matInfo && matInfo.loadDeferred) matInfo.loadDeferred({ attach: false }).catch(() => {}); // 読み始めるだけ（upgradeProgressive が同じ物を待つ）
      return O3_LATER && !qs.has('fallback') ? outsideLater() : null;
    });
    Promise.all([hqP, o3P]).then(() => (PROG2 ? upgradeProgressive() : upgrade()))
      .catch((e) => { console.warn('後から読む所で失敗（そのまま続ける）', e); upgrading = false; ready2 = true; });
  } else { mark('first'); hidePreview(); }
}

// 始めの立ち位置: config.json の start（{ spot, yaw_deg? } か { x, z, yaw_deg? }）。spot は spots.json の地点（位置と yaw_deg の向き）。
// どれも無ければ床から自動で決める（autoStart）
function startPose(cfg) {
  const s = cfg.start || CONFIG.start || {};
  const deg = (v, fb) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? (Number(v) * Math.PI) / 180 : fb);
  if (Number.isFinite(s.x) && Number.isFinite(s.z)) return { x: s.x, z: s.z, yaw: deg(s.yaw_deg, s.yaw || 0) };
  const sp = s.spot !== undefined && pano && pano.byId.get(Number(s.spot));
  if (sp) return { x: sp.x, z: sp.z, yaw: deg(s.yaw_deg, sp.yaw) };
  if (s.spot !== undefined) console.warn('config.json の start.spot の地点が無い。自動で決める', s.spot);
  return autoStart(walker);
}

function resetPose() {
  if (XS.cur) { xsLeave(); return; } // WP53: 別の場所にいるときは家の最初の位置へ戻る
  walker.place(start.x, start.z);
  state.yaw = start.yaw || 0; state.pitch = 0;
  state.dispY = walker.pos.y; state.vel.set(0, 0); state.target = null; state.eye = CONFIG.eyeHeight;
}
$('reset').addEventListener('click', () => {
  if (!walker || (inter && inter.moving)) return;
  if (pano && pano.mode !== '3d') { if (pano.mode === 'pano') pano.back(true); else return; }
  resetPose();
});

// ----- WP53（2026-12-10）: 別の場所（config.json の extra_spaces。今は B1 のトランクルーム）-----
//   extra_spaces: [{ id, name（ボタンの文字）, map_label（左上の地図の代わりに出す名前）, glb（.glb か .b64.txt）, offset_m: [x, y, z]（家から十分離れた置き位置）,
//                    size_m: [幅 W（x）, 奥行き D（z）, 高さ H]（当たり判定の箱。部屋の床の中心が offset）, start: { x, z, yaw_deg }（入った時の立つ位置。offset からの m）, door: '+z' }]
//   ・右上のボタン列に name のボタンを足す。押すと glb を初めて読み（最初の画面の秒数は変えない）、その中へ移る。中にいる間はボタンが「お部屋に戻る」になり、押すと家の最初の位置へ戻る
//   ・中では歩く相手（walker）を中の物（床 1 枚と四方の壁。見えない箱）に替える（壁は抜けない）。家・窓の外は隠し、床の映り込み・太陽は切る（戻すと元どおり）。露出は中の明るさで決まる（自動露出を測り直す）
//   ・左上の地図は隠し、「B1 トランクルーム」と小さな四角（今いる所の点と扉の位置）を出す
//   ・glb の材は焼いた絵を貼った MeshBasic（光の計算をしない。外の CG と同じ「色 × 光」の焼き）
const XS = { list: [], cur: null, keep: null, btns: [], map: null };
function setupExtraSpaces(cfg, getOutside) {
  const list = Array.isArray(cfg.extra_spaces) ? cfg.extra_spaces : [];
  if (!list.length || qs.has('noextra')) return;
  const bar = $('bar'), reset = $('reset');
  for (const sp of list) {
    const s = { ...sp, getOutside, loaded: null, group: null, walker: null };
    const b = document.createElement('button'); b.type = 'button'; b.textContent = sp.name || sp.id; b.id = 'btn-xs-' + sp.id;
    b.addEventListener('click', (e) => { e.stopPropagation(); if (XS.cur) xsLeave(); else xsEnter(s); });
    bar.insertBefore(b, reset); s.btn = b; XS.list.push(s);
  }
}
async function xsFetchGlb(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  let buf;
  if (/\.b64\.txt$/.test(url)) { const bin = atob((await r.text()).replace(/\s+/g, '')); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); buf = u8.buffer; }
  else buf = await r.arrayBuffer();
  const g = await new GLTFLoader().parseAsync(buf, new URL(url, location.href).href.replace(/[^/]*$/, ''));
  return g.scene;
}
async function xsLoad(s) {
  const t0 = performance.now();
  const g = await xsFetchGlb(s.glb);
  const [ox, oy, oz] = (s.offset_m || [100, 0, 100]).map(Number);
  g.position.set(ox, oy, oz);
  const maxA = renderer.capabilities.getMaxAnisotropy();
  g.traverse((o) => {
    if (!o.isMesh) return;
    const m0 = [].concat(o.material)[0], map = m0 && m0.map;
    if (map) { map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = maxA; map.needsUpdate = true; }
    // 焼いた絵のある面はその絵だけ。絵の無い細かい物（目地・巾木・枠・取っ手・天井の物）は材の色のまま（光の計算はしない）。天井の灯りは明るく光らせる
    //   絵の無い物の色は × flat_k（既定 0.65。焼いた壁・扉の明るさ ÷ その色＝0.56〜0.7。光を受けた壁・扉と同じくらいの明るさにする）。天井の感知器は灯りのそばで明るいので × 1
    const fk = m0 && /detector/i.test(m0.name || '') ? 1 : Number(s.flat_k) > 0 ? Number(s.flat_k) : 0.65;
    const col = map ? new THREE.Color(1, 1, 1) : (m0 && m0.color ? m0.color.clone().multiplyScalar(fk) : new THREE.Color(0.5, 0.5, 0.5));
    if (m0 && /lamp/i.test(m0.name || '')) col.setScalar(8); // 露出（0.6〜）を掛けても白く光る明るさ
    o.material = new THREE.MeshBasicMaterial({ map: map || null, color: col });
    o.castShadow = false; o.receiveShadow = false; o.raycast = () => {};
  });
  // 当たり判定: 床 1 枚と四方の壁（見えない箱。扉は閉じているので手前の壁も 1 枚）
  const [W, D, H] = (s.size_m || [1.4, 1.8, 2.3]).map(Number), T = 0.2, hid = new THREE.MeshBasicMaterial({ visible: false });
  const boxAt = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), hid); m.position.set(ox + x, oy + y, oz + z); return m; };
  // WP54: floors_rect（[x0, x1, z0, z1] の床の四角。offset からの m）・walls_box（[x0, x1, z0, z1] の壁・閉じた扉の箱。高さ H）があればそれで作る（廊下＋トランクルーム）
  let floors, walls;
  if (Array.isArray(s.floors_rect) && Array.isArray(s.walls_box)) {
    floors = s.floors_rect.map(([x0, x1, z0, z1], i) => { const f = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, z1 - z0).rotateX(-Math.PI / 2), hid); f.position.set(ox + (x0 + x1) / 2, oy, oz + (z0 + z1) / 2); f.name = 'xs_floor_' + i; return f; });
    walls = s.walls_box.map(([x0, x1, z0, z1]) => boxAt(x1 - x0, H, z1 - z0, (x0 + x1) / 2, H / 2, (z0 + z1) / 2));
  } else {
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(W, D).rotateX(-Math.PI / 2), hid); floor.position.set(ox, oy, oz); floor.name = 'xs_floor';
    floors = [floor];
    walls = [boxAt(W + 2 * T, H, T, 0, H / 2, -D / 2 - T / 2), boxAt(W + 2 * T, H, T, 0, H / 2, D / 2 + T / 2), boxAt(T, H, D, -W / 2 - T / 2, H / 2, 0), boxAt(T, H, D, W / 2 + T / 2, H / 2, 0)];
  }
  // WP56: 扉の当たり判定（door_swing.closed_box は閉じている間、open_box は開いている間。[x0, x1, z0, z1]）
  const dsw = s.door_swing || {}, dbox = (b) => (Array.isArray(b) ? boxAt(b[1] - b[0], H, b[3] - b[2], (b[0] + b[1]) / 2, H / 2, (b[2] + b[3]) / 2) : null);
  const dColC = dbox(dsw.closed_box), dColO = dbox(dsw.open_box);
  const hold = new THREE.Group(); hold.name = 'xs_' + s.id; hold.add(g, ...floors, ...walls, ...[dColC, dColO].filter(Boolean)); hold.visible = false; scene.add(hold); hold.updateMatrixWorld(true);
  s.group = hold; s.visual = g;
  // WP55: 動く扉（door_swing.node の節を、前に立つと y 軸で open_deg 回す）
  if (s.door_swing && s.door_swing.node) { const p = g.getObjectByName(s.door_swing.node); if (p) { const ms = []; p.traverse((o) => { if (o.isMesh) ms.push(o); }); s.doorSw = { obj: p, r0: p.rotation.y, a: 0, open: false, meshes: ms, colC: dColC, colO: dColO }; } else console.warn('扉の節が無い', s.door_swing.node); }
  s.walker = new Walker({ floors, colliders: walls.concat(dColC ? [dColC] : []), radius: CONFIG.bodyRadius }); // WP56: 扉は閉じた状態で始まる
  s.loadMs = Math.round(performance.now() - t0);
}
async function xsEnter(s) {
  if (XS.cur || XS.busy || !walker || (inter && inter.moving)) return;
  if (pano && pano.mode !== '3d') { if (pano.mode === 'pano') pano.back(true); else return; }
  XS.busy = true; const t0 = performance.now();
  const label = s.btn.textContent; s.btn.textContent = '読み込み中…'; s.btn.disabled = true;
  try { if (!s.loaded) s.loaded = xsLoad(s); await s.loaded; }
  catch (e) { console.warn('別の場所を読めない', e); toast('読み込めませんでした。もう一度押してください'); s.loaded = null; s.btn.textContent = label; s.btn.disabled = false; XS.busy = false; return; }
  const o3 = s.getOutside();
  XS.keep = { walker, fr: floorRefl ? floorRefl.state.enabled : null, sun: sunInfo ? sunInfo.enabled : null, o3: o3 && o3.group ? o3.group.visible : null, marks: pano ? pano.showMarks : null, label };
  if (roomRef) roomRef.visible = false;
  if (o3 && o3.group) o3.group.visible = false;
  if (floorRefl) floorRefl.setEnabled(false);
  if (sunInfo && sunInfo.enabled) sunInfo.setEnabled(false);
  if (pano) pano.showMarks = false;
  s.group.visible = true;
  walker = s.walker; XS.cur = s;
  const [ox, , oz] = (s.offset_m || [100, 0, 100]).map(Number), st = s.start || {};
  walker.place(ox + (Number(st.x) || 0), oz + (Number(st.z) || 0));
  state.yaw = ((Number(st.yaw_deg) || 0) * Math.PI) / 180; state.pitch = 0;
  if (s.doorSw) { s.doorSw.open = false; s.doorSw.a = 0; s.doorSw.obj.rotation.y = s.doorSw.r0; xsDoorCollide(s); } // WP55: 入るたびに扉は閉じた状態から
  state.dispY = walker.pos.y; state.vel.set(0, 0); state.target = null; state.eye = CONFIG.eyeHeight;
  if (ae) ae.state.first = true; // 露出を中の明るさで測り直す
  const mm = $('minimap'); if (mm) mm.style.display = 'none';
  xsMapShow(s, true);
  s.btn.textContent = 'お部屋に戻る'; s.btn.disabled = false; s.btn.classList.add('on');
  XS.enterMs = Math.round(performance.now() - t0); XS.busy = false;
  console.log(`別の場所へ: ${s.name}（読み込み ${s.loadMs}ms・移るまで ${XS.enterMs}ms）`);
}
function xsLeave() {
  const s = XS.cur, k = XS.keep; if (!s || !k) return;
  s.group.visible = false;
  walker = k.walker; XS.cur = null;
  if (roomRef) roomRef.visible = true;
  const o3 = s.getOutside(); if (o3 && o3.group && k.o3 !== null) o3.group.visible = k.o3;
  if (floorRefl && k.fr) floorRefl.setEnabled(true);
  if (sunInfo && k.sun) sunInfo.setEnabled(true);
  if (pano && k.marks !== null) pano.showMarks = k.marks;
  const mm = $('minimap'); if (mm) mm.style.display = '';
  xsMapShow(s, false); if (XS.dbtn) { XS.dbtn.style.display = 'none'; XS.dbtnVis = false; } // WP56
  s.btn.textContent = k.label; s.btn.classList.remove('on'); XS.keep = null;
  if (ae) ae.state.first = true;
  resetPose();
}
// 左上: 「B1 トランクルーム」と小さな四角（扉の辺に印・今いる所の点）
function xsMapShow(s, on) {
  if (!XS.map) {
    const d = document.createElement('div'); d.id = 'xsmap'; d.className = 'ui';
    d.style.cssText = 'position:fixed;left:calc(10px + env(safe-area-inset-left));top:calc(10px + env(safe-area-inset-top));z-index:5;padding:8px 10px;border-radius:10px;background:rgba(20,20,20,.55);color:#fff;font:600 13px/1.3 system-ui,sans-serif;display:none';
    d.innerHTML = '<div id="xsmap-t"></div><svg id="xsmap-s" width="96" height="96" style="display:block;margin-top:6px"></svg>';
    document.body.appendChild(d); XS.map = d;
  }
  XS.map.style.display = on ? 'block' : 'none';
  if (!on) return;
  $('xsmap-t').textContent = s.map_label || s.name || s.id;
  if (Array.isArray(s.floors_rect)) { // WP54: 床の四角を並べた B1 の形と、302 の印（map_mark: [x, z, 名前]）
    const R = s.floors_rect, bx0 = Math.min(...R.map((r) => r[0])), bx1 = Math.max(...R.map((r) => r[1])), bz0 = Math.min(...R.map((r) => r[2])), bz1 = Math.max(...R.map((r) => r[3]));
    const S = 120, k = (S - 16) / Math.max(bx1 - bx0, bz1 - bz0), ox0 = (S - (bx1 - bx0) * k) / 2 - bx0 * k, oz0 = (S - (bz1 - bz0) * k) / 2 - bz0 * k;
    const sv = $('xsmap-s'); sv.setAttribute('width', S); sv.setAttribute('height', S);
    const mk = s.map_mark || null;
    sv.innerHTML = R.map(([x0, x1, z0, z1]) => `<rect x="${(ox0 + x0 * k).toFixed(1)}" y="${(oz0 + z0 * k).toFixed(1)}" width="${((x1 - x0) * k).toFixed(1)}" height="${((z1 - z0) * k).toFixed(1)}" fill="rgba(255,255,255,.18)"/>`).join('')
      + (mk ? `<circle cx="${(ox0 + mk[0] * k).toFixed(1)}" cy="${(oz0 + mk[1] * k).toFixed(1)}" r="4" fill="#ffb400"/><text x="${(ox0 + mk[0] * k + 6).toFixed(1)}" y="${(oz0 + mk[1] * k + 4).toFixed(1)}" fill="#ffb400" font-size="11" font-weight="700">${mk[2] || ''}</text>` : '')
      + '<circle id="xsmap-p" r="4.5" fill="#ff5a36" stroke="#fff" stroke-width="1.5"/><path id="xsmap-v" fill="rgba(255,90,54,.35)"/>';
    XS.mapK = { k, cx: ox0, cy: oz0 }; xsMapUpdate(); return;
  }
  const [W, D] = (s.size_m || [1.4, 1.8]).map(Number), k = 80 / Math.max(W, D), w = W * k, h = D * k, x0 = (96 - w) / 2, y0 = (96 - h) / 2;
  const dw = Math.min(W * 0.6, 0.8) * k;
  $('xsmap-s').innerHTML = `<rect x="${x0}" y="${y0}" width="${w}" height="${h}" fill="rgba(255,255,255,.12)" stroke="#fff" stroke-width="2"/>`
    + `<line x1="${48 - dw / 2}" y1="${y0 + h}" x2="${48 + dw / 2}" y2="${y0 + h}" stroke="#ffb400" stroke-width="4"/>`
    + '<circle id="xsmap-p" r="5" fill="#ff5a36" stroke="#fff" stroke-width="1.5"/><path id="xsmap-v" fill="rgba(255,90,54,.35)"/>';
  XS.mapK = { k, cx: 48, cy: 48 };
  xsMapUpdate();
}
// WP56: 扉は自分で開け閉めする（扉をタップ・扉の前の「開ける／閉める」ボタン。家の収納のボタンと同じ見た目 .stbtn）。近づいて自動で開くのはやめた（WP55）。
//   door_swing: node（回す節）・open_deg（−90＝蝶番の側＝左へ、廊下側に開く）・center [x, z]・sec（0.7）・btn_m（ボタンを出す距離。既定 2.6）・closed_box・open_box（offset からの m）
function xsDoorCollide(s) { const d = s.doorSw; if (!d || !s.walker) return; if (d.colC) s.walker.setCollider(d.colC, !d.open); if (d.colO) s.walker.setCollider(d.colO, d.open); }
function xsDoorToggle() {
  const s = XS.cur, d = s && s.doorSw; if (!d) return false;
  d.open = !d.open; xsDoorCollide(s); if (XS.dbtn) XS.dbtn.textContent = d.open ? '閉める' : '開ける';
  return true;
}
const rcDoor = new THREE.Raycaster();
function xsDoorPick(cx, cy) { // 扉の板・札・取っ手を押したら開け閉め（見た目の物は raycast を消しているので、元の raycast で当てる）
  const s = XS.cur, d = s && s.doorSw; if (!d) return false;
  rcDoor.setFromCamera(new THREE.Vector2((cx / innerWidth) * 2 - 1, -(cy / innerHeight) * 2 + 1), camera); rcDoor.far = 4;
  const hits = []; for (const m of d.meshes) THREE.Mesh.prototype.raycast.call(m, rcDoor, hits);
  if (!hits.length) return false;
  xsDoorToggle(); return true;
}
function xsDoorUpdate(dt) {
  const s = XS.cur, d = s && s.doorSw; if (!d || !walker) return;
  const c = s.door_swing, [ox, , oz] = (s.offset_m || [100, 0, 100]).map(Number), [cx, cz] = (c.center || [0, 0]).map(Number);
  const goal = d.open ? 1 : 0;
  if (d.a !== goal) {
    const st = dt / (Number(c.sec) || 0.7); d.a = goal > d.a ? Math.min(1, d.a + st) : Math.max(0, d.a - st);
    const e = 0.5 - 0.5 * Math.cos(Math.PI * d.a); d.obj.rotation.y = d.r0 + (e * (Number(c.open_deg) || -90) * Math.PI) / 180;
  }
  // 扉の前（と戸口・中）で「開ける／閉める」のボタンを扉の真ん中の高さ 1.1m に出す
  if (!XS.dbtn) {
    const b = document.createElement('button'); b.className = 'stbtn ui'; b.type = 'button'; b.style.display = 'none'; b.id = 'xs-door-btn';
    b.addEventListener('click', (e) => { e.stopPropagation(); xsDoorToggle(); });
    for (const t of ['pointerdown', 'pointerup', 'dblclick']) b.addEventListener(t, (e) => e.stopPropagation());
    document.body.appendChild(b); XS.dbtn = b; XS.dbtnVis = false;
  }
  const b = XS.dbtn; b.textContent = d.open ? '閉める' : '開ける';
  const ax = ox + cx, az = oz + cz + 0.08, near = Math.hypot(walker.pos.x - ax, walker.pos.z - az) <= (Number(c.btn_m) || 2.6);
  let ok = near && (!pano || pano.mode === '3d');
  if (ok) { const v = new THREE.Vector3(ax, 1.1, az).project(camera); ok = v.z < 1 && Math.abs(v.x) < 0.95 && Math.abs(v.y) < 0.95; if (ok) b.style.transform = `translate(${((v.x + 1) / 2 * innerWidth).toFixed(1)}px,${((1 - v.y) / 2 * innerHeight).toFixed(1)}px) translate(-50%,-50%)`; }
  if (ok && !XS.dbtnVis) { b.style.display = 'block'; XS.dbtnVis = true; } else if (!ok && XS.dbtnVis) { b.style.display = 'none'; XS.dbtnVis = false; }
}
function xsMapUpdate() {
  const s = XS.cur; if (!s || !XS.map) return;
  const [ox, , oz] = (s.offset_m || [100, 0, 100]).map(Number), { k, cx, cy } = XS.mapK;
  const px = cx + (walker.pos.x - ox) * k, py = cy + (walker.pos.z - oz) * k;
  const p = $('xsmap-p'); if (p) { p.setAttribute('cx', px.toFixed(1)); p.setAttribute('cy', py.toFixed(1)); }
  const v = $('xsmap-v'); if (v) { const a = -state.yaw, r = 22, f = 0.6; const x1 = px + r * Math.sin(a - f) * -1, y1 = py - r * Math.cos(a - f), x2 = px + r * Math.sin(a + f) * -1, y2 = py - r * Math.cos(a + f); v.setAttribute('d', `M${px.toFixed(1)},${py.toFixed(1)} L${x1.toFixed(1)},${y1.toFixed(1)} L${x2.toFixed(1)},${y2.toFixed(1)} Z`); }
}

// ----- 右上のボタン（収納・360度の写真）-----
function setupButtons() {
  const bSt = $('btn-storage'), bPano = $('btn-pano'), menu = $('stmenu');
  // 収納の一覧
  if (inter && inter.storages.length) {
    bSt.style.display = '';
    for (const st of inter.storages) {
      const it = document.createElement('button');
      it.type = 'button'; it.className = 'stitem'; it.textContent = st.label;
      it.addEventListener('click', (e) => { e.stopPropagation(); menu.style.display = 'none'; inter.goTo(st.id); });
      menu.appendChild(it);
    }
    bSt.addEventListener('click', (e) => {
      e.stopPropagation();
      const show = menu.style.display !== 'block';
      if (show) { const r = bSt.getBoundingClientRect(); menu.style.top = (r.bottom + 6) + 'px'; menu.style.right = Math.max(8, innerWidth - r.right) + 'px'; }
      menu.style.display = show ? 'block' : 'none';
    });
    addEventListener('pointerdown', (e) => { if (menu.style.display === 'block' && !menu.contains(e.target) && e.target !== bSt) menu.style.display = 'none'; }, true);
  }
  // 360度の写真: 押すと地点の印（床の丸・扉の名札）と地図の地点の点を出す。もう一度押すと消す（写真の中なら歩く画面へ戻る）
  if (pano && pano.spots.length) {
    bPano.style.display = '';
    bPano.addEventListener('click', (e) => {
      e.stopPropagation();
      const on = !pano.showMarks;
      pano.showMarks = on; bPano.classList.toggle('on', on);
      if (on) toast('床の丸い印・扉の名札を押すと、その場所の360度の写真になります。もう一度押すと印を消します');
      else if (pano.mode === 'pano') pano.back();
    });
  }
}

// ----- コマ撮り（?capture。WP18）-----
// load(tour) で道筋（tools/tour.json の中身）を渡し、frame(t) を t = 0, 1/30, 2/30 … の順に呼ぶ。
// frame(t): 時刻 t の姿勢に置き、t までの出来事（収納の開け閉め・扉）を起こし、扉の動き・自動露出を dt だけ進めて1コマ描く。
//           描いた絵が画面に出てから resolve する（呼んだ側が Page.captureScreenshot で撮る）。
// check(fps): 描かずに全コマを進めて調べる。出来事を起こして扉や収納が動くので、check の後は読み直してから frame を呼ぶ。
//   ・床の上にいるか、段差 8cm 以下か
//   ・近さ: 壁・閉じた扉・家具（当たり判定の物）に、開いた扉の板・収納の扉・扉の額縁（deco_case_）を足した物から 0.5m 以上（水平 24 方向×高さ 3 段）。
//     例外1（扉を通る所）: 道筋が開口（床の floor_REV_<扉> の範囲）を通り抜ける所の前後で、開口の幅の内・開口の面から 0.6m 以内に
//       いる間は、開口の真ん中から横に 0.12m 以内を通っていて 0.25m 以上ならよい（幅 0.6〜0.8m の開口では 0.5m 離れられないため）
//     例外2（そのほかの狭い所）: おおむね向かい合う 2 方向（なす角 120° 以上。曲がり角の出っ張りと向かいの壁も含む）の和が
//       1.1m 未満の所は、その 2 つの真ん中（差 0.12m 以内）を通っていて 0.3m 以上ならよい
//     例外3（開いた部屋の扉の板の横）: 歩いて横を通り過ぎる間だけ、開いた扉の板（leaf_・開けた door_）は 0.25m まで可
//       （狭い部屋の内開きの扉は、通った先で板が横に立つため）。止まっている間は 0.5m。板が画面を埋めないかは下の「近い面」で見る
//   ・画面の 4 割以上が 2m 以内の1枚の面（同じ部品・同じ向きの面。名前の頭の furn_/leaf_/door_ と末尾の _body/_数字 を除いて同じなら同じ部品とみなす＝収納の本体と扉は1枚。
//     床と天井は除く）で埋まるコマが 1 秒以上続かない。ただし画面中央の奥行きが 3m 以上のコマ（開口や廊下の先を見ている）は数えない
//     （12×7 本の線で 2 コマおきに測る）
//   ・警告（warn。撮るのは止めない）: 画面中央の奥行きが 1.2m 未満のコマ／遠さに関係なく 1枚の面が画面の 7 割以上のコマが 1 秒以上（白い壁だけ等）
//   ・歩く速さ 1.1m/s 以下、首振り 45°/秒 以下、上下 −8°〜+5°
const CLEAR_M = 0.5, CLEAR_NARROW_M = 0.3, CLEAR_DOOR_M = 0.25, DOOR_ZONE_M = 0.6, NARROW_M = 1.1, CENTER_TOL = 0.12, MAX_SPEED = 1.1, MAX_YAW_RATE = 45, PITCH_RANGE = [-8, 5];
const NEAR_M = 2.0, DEEP_M = 3.0, NEAR_FRAC = 0.4, NEAR_RUN_S = 1.0, DEPTH_WARN_M = 1.2, BIG_FRAC = 0.7, GRID = [12, 7];
function makeCapture() {
  let T = null, evIdx = 0, lastT = null;
  const rc = new THREE.Raycaster(), o = new THREE.Vector3(), dirs = [];
  for (let i = 0; i < 24; i++) { const a = (i / 24) * Math.PI * 2; dirs.push(new THREE.Vector3(Math.sin(a), 0, Math.cos(a))); }
  function fire(e) {
    if (!inter) return;
    if (e.open) inter.open(e.open);
    else if (e.close) inter.close(e.close);
    else if (e.door) inter.toggleDoor(e.door);
  }
  function step(t, dt) {
    const p = T.pose(t);
    while (evIdx < T.events.length && T.events[evIdx].t <= t + 1e-6) fire(T.events[evIdx++]);
    if (pano) pano.update(dt); // 地点の印を隠したままにする（showMarks=false）
    if (inter) inter.update(dt);
    const fy = walker.floorAt(p.x, p.z, walker.pos.y);
    walker.pos.set(p.x, fy === null ? walker.pos.y : fy, p.z);
    if (lastT === null) state.dispY = walker.pos.y;
    state.dispY += (walker.pos.y - state.dispY) * Math.min(1, dt * 14);
    state.yaw = p.yaw; state.pitch = p.pitch; state.eye = CONFIG.eyeHeight;
    camera.position.set(walker.pos.x, state.dispY + state.eye, walker.pos.z);
    aimCamera(); // WP33: ±25° まではレンズのずらし（?vcorr=0 なら今までどおり傾ける）
    lastT = t;
    return { p, floor: fy };
  }
  const nodeName = (m) => { let x = m; while (x.parent && !x.userData.name) x = x.parent; return x.userData.name || m.name; };
  // 近さを測る相手: 当たり判定の物 ＋ 扉の板（開いていても）・収納の扉・額縁
  let extra = null;
  const nearObjs = () => {
    if (!extra) {
      extra = [];
      if (inter) { for (const d of inter.doors) extra.push(...d.leaf.meshes); for (const st of inter.storages) for (const l of st.leaves) extra.push(...l.leaf.meshes); }
      if (roomRef) roomRef.traverse((m) => { if (m.isMesh && /^deco_case_/i.test(nodeName(m))) extra.push(m); });
    }
    return [...new Set(walker.colliders.concat(extra))];
  };
  // 開口の一覧（floor_REV_<扉> の範囲。長い方の向きが開口の幅）
  let openings = null;
  const getOpenings = () => {
    if (!openings) {
      openings = [];
      if (roomRef) roomRef.traverse((m) => {
        const nm = m.userData && m.userData.name;
        if (!nm || !/^floor_REV_/i.test(nm)) return;
        const b = new THREE.Box3().setFromObject(m), wx = b.max.x - b.min.x, wz = b.max.z - b.min.z;
        openings.push({ name: nm.replace(/^floor_REV_/i, ''), alongX: wx >= wz, cx: (b.min.x + b.max.x) / 2, cz: (b.min.z + b.max.z) / 2, hw: Math.max(wx, wz) / 2 });
      });
    }
    return openings;
  };
  // 扉を通る所: 道筋が開口の面を開口の幅の内で横切るコマを見つけ、その前後で開口の幅の内・面から 0.6m 以内にいるコマに印を付ける
  function doorZones(poses) {
    const zone = new Array(poses.length).fill(null);
    for (const op of getOpenings()) {
      const L = (p) => (op.alongX ? [p.x - op.cx, p.z - op.cz] : [p.z - op.cz, p.x - op.cx]);
      const inZ = (k) => { const [la, lo] = L(poses[k]); return Math.abs(la) <= op.hw && Math.abs(lo) <= DOOR_ZONE_M; };
      const mark = (k) => { zone[k] = { name: op.name, off: Math.abs(L(poses[k])[0]) }; };
      for (let i = 1; i < poses.length; i++) {
        const [, lo0] = L(poses[i - 1]), [la1, lo1] = L(poses[i]);
        if ((lo0 <= 0) === (lo1 <= 0) || Math.abs(la1) > op.hw) continue;
        for (let k = i - 1; k >= 0 && inZ(k); k--) mark(k);
        for (let k = i; k < poses.length && inZ(k); k++) mark(k);
      }
    }
    return zone;
  }
  function clearance(mx = 0, mz = 0, dz = null) { // 水平 24 方向の近さ（高さ 3 段の最小）。扉を通る所・狭い所（向かい合う 2 方向の和 < 1.1m）かも見る
    const objs = nearObjs(), d = new Array(24).fill(Infinity), nm = new Array(24).fill(''), leafHit = new Array(24).fill(false);
    const openLeaf = new Set();
    if (inter) for (const dr of inter.doors) if (dr.open) for (const me of dr.leaf.meshes) openLeaf.add(me);
    let dLeaf = Infinity, dOther = Infinity;
    for (const h of [0.5, 0.9, 1.4]) dirs.forEach((dir, i) => {
      o.set(walker.pos.x, walker.pos.y + h, walker.pos.z); rc.set(o, dir); rc.near = 0; rc.far = 1.0;
      const hit = rc.intersectObjects(objs, false)[0];
      if (!hit) return;
      const isLeaf = openLeaf.has(hit.object);
      if (isLeaf) dLeaf = Math.min(dLeaf, hit.distance); else dOther = Math.min(dOther, hit.distance);
      if (hit.distance < d[i]) { d[i] = hit.distance; nm[i] = nodeName(hit.object); leafHit[i] = isLeaf; }
    });
    let best = Infinity, bi = 0, pair = Infinity, pi = 0;
    let pj = 12;
    for (let i = 0; i < 24; i++) {
      if (d[i] < best) { best = d[i]; bi = i; }
      for (let k = 8; k <= 12; k++) { const j = (i + k) % 24, s2 = d[i] + d[j]; if (s2 < pair) { pair = s2; pi = i; pj = j; } } // なす角 120°〜180°
    }
    const moving = Math.hypot(mx, mz) > 1e-4;
    const narrow = !dz && pair < NARROW_M, asym = narrow ? Math.abs(d[pi] - d[pj]) : 0;
    const okNormal = dOther >= CLEAR_M && dLeaf >= (moving ? CLEAR_DOOR_M : CLEAR_M);
    const ok = okNormal || (dz ? (dz.off <= CENTER_TOL && best >= CLEAR_DOOR_M) : narrow ? (asym <= CENTER_TOL && best >= CLEAR_NARROW_M) : false);
    return { d: best, name: nm[bi], door: dz, narrow, leaf: leafHit[bi], width: pair, asym, ok };
  }
  // 画面の近い面の割合と中央の奥行き（見えている物だけ。薄いガラスは通す）
  let vis = null;
  const visible = () => {
    if (!vis) { vis = []; if (roomRef) roomRef.traverse((m) => { if (!m.isMesh) return; const mt = m.material; if (mt && !Array.isArray(mt) && mt.transparent && mt.opacity < 0.3) return; vis.push(m); }); }
    return vis;
  };
  const ndc = new THREE.Vector2(), rcs = new THREE.Raycaster();
  const firstVisible = (hits) => { for (const h of hits) { let ok = true; for (let x = h.object; x; x = x.parent) if (!x.visible) { ok = false; break; } if (ok) return h; } return null; };
  const nw = new THREE.Vector3();
  function screenNear() { // frac = 近い 1枚の面が占める割合の最大、big = 遠さに関係なく 1枚の面が占める割合の最大
    camera.updateMatrixWorld();
    const objs = visible(), near = new Map(), all = new Map(), [gx, gy] = GRID, n = gx * gy;
    let nearKey = '', bigKey = '';
    for (let iy = 0; iy < gy; iy++) for (let ix = 0; ix < gx; ix++) {
      ndc.set(-1 + (ix + 0.5) * 2 / gx, -1 + (iy + 0.5) * 2 / gy); rcs.setFromCamera(ndc, camera); rcs.near = 0; rcs.far = 30;
      const h = firstVisible(rcs.intersectObjects(objs, false));
      if (!h) continue;
      const nm = nodeName(h.object);
      if (/^(floor_|ceil_)/i.test(nm)) continue;
      nw.copy(h.face ? h.face.normal : new THREE.Vector3()).transformDirection(h.object.matrixWorld);
      const key = `${nm.replace(/^(furn_|leaf_|door_)/i, '').replace(/(_body|_\d+)$/i, '')}|${Math.round(nw.x)},${Math.round(nw.y)},${Math.round(nw.z)}`;
      all.set(key, (all.get(key) || 0) + 1);
      if (h.distance < NEAR_M) near.set(key, (near.get(key) || 0) + 1);
    }
    let frac = 0, big = 0;
    for (const [k, v] of near) if (v / n > frac) { frac = v / n; nearKey = k.split('|')[0]; }
    for (const [k, v] of all) if (v / n > big) { big = v / n; bigKey = k.split('|')[0]; }
    ndc.set(0, 0); rcs.setFromCamera(ndc, camera); rcs.far = 30;
    const hc = firstVisible(rcs.intersectObjects(objs, false));
    return { frac, nearKey, big, bigKey, depth: hc ? hc.distance : Infinity, centerObj: hc ? nodeName(hc.object) : '' };
  }
  return {
    load(tour) { T = makeTour(tour); evIdx = 0; lastT = null; return { duration: T.duration, points: T.points.length, events: T.events.length }; },
    async frame(t) {
      if (!T) throw new Error('先に load(tour)');
      const dt = lastT === null ? 1 / 30 : Math.max(1e-4, t - lastT);
      const { p } = step(t, dt);
      if (inter) inter.updateUi(dt);
      if (refl) refl.update(camera, dt); // 鏡は見えるときだけ描く（WP22）
      if (ae) ae.update(dt, true);
      draw(dt);
      if (minimap) minimap.update();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { t, x: +p.x.toFixed(3), z: +p.z.toFixed(3), yaw: +p.yawDeg.toFixed(1), pitch: +p.pitchDeg.toFixed(1), exposure: +renderer.toneMappingExposure.toFixed(3) };
    },
    // seek(t): 描かずに t の手前まで 1/30 秒ずつ進める（出来事と扉の動きは進む）。撮る範囲の一部だけ確かめるとき（capture.mjs --at）に使う
    seek(t, fps = 30) {
      if (!T) throw new Error('先に load(tour)');
      let tt = lastT === null ? 0 : lastT + 1 / fps;
      for (; tt < t - 1e-6; tt += 1 / fps) step(tt, 1 / fps);
      return lastT;
    },
    // still(x, z, yaw, pitch): 道筋なしで、その位置（m）・向き（度）に立って1コマ描く（WP22 の見比べの絵。capture.mjs --shots）。
    //   露出は最初の測りで合わせる（開いた直後と同じ）。描いた絵が画面に出てから resolve する。床が無ければ null
    async still(x, z, yawDeg = 0, pitchDeg = 0, settle = 0.5) {
      if (!walker.place(x, z)) return null;
      state.dispY = walker.pos.y; state.vel.set(0, 0); state.target = null; state.eye = CONFIG.eyeHeight;
      state.yaw = (yawDeg * Math.PI) / 180; state.pitch = (pitchDeg * Math.PI) / 180;
      camera.position.set(walker.pos.x, state.dispY + state.eye, walker.pos.z);
      aimCamera(); // WP33
      if (pano) pano.update(1 / 30); // 地点の印を隠したままにする（showMarks=false）
      if (refl) refl.update(camera, 1);
      if (ae) { ae.state.first = true; for (let tt = 0; tt <= settle; tt += 1 / 30) ae.update(1 / 30, true); }
      draw(1 / 30);
      if (minimap) minimap.update();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { x: +walker.pos.x.toFixed(3), z: +walker.pos.z.toFixed(3), yaw: yawDeg, pitch: pitchDeg, exposure: +renderer.toneMappingExposure.toFixed(3), mirrors: refl ? refl.active : 0 };
    },
    // plan(ppm): 道筋を決める用の上から見た図。天井と高い所の物（吊り戸棚・照明）を隠して真上から正射影で描き、
    //   PNG の dataURL と、図の左上の (x,z)・1m あたりの画素を返す。描いた後は元の大きさに戻す（撮る前に呼ぶ物ではない）
    plan(ppm = 60) {
      const box = new THREE.Box3().setFromObject(roomRef), fy = walker.pos.y, hidden = [];
      roomRef.traverse((m) => {
        if (!m.isMesh || !m.visible) return;
        const b = new THREE.Box3().setFromObject(m);
        if (/^ceil_/i.test(nodeName(m)) || b.min.y > fy + 1.6) { m.visible = false; hidden.push(m); }
      });
      const w = box.max.x - box.min.x, d = box.max.z - box.min.z, W = Math.round(w * ppm), H = Math.round(d * ppm);
      const cam = new THREE.OrthographicCamera(-w / 2, w / 2, d / 2, -d / 2, 0.1, 50);
      cam.up.set(0, 0, -1); cam.position.set((box.min.x + box.max.x) / 2, box.max.y + 5, (box.min.z + box.max.z) / 2); cam.lookAt(cam.position.x, 0, cam.position.z);
      const size = renderer.getSize(new THREE.Vector2()), pr = renderer.getPixelRatio();
      renderer.setPixelRatio(1); renderer.setSize(W, H, false); renderer.render(scene, cam);
      const url = renderer.domElement.toDataURL('image/png');
      renderer.setPixelRatio(pr); renderer.setSize(size.x, size.y, false);
      for (const m of hidden) m.visible = true;
      return { url, x0: box.min.x, z0: box.min.z, ppm, W, H };
    },
    check(fps = 30) {
      if (!T) throw new Error('先に load(tour)');
      const n = Math.round(T.duration * fps) + 1, bad = [], warn = [];
      const zones = doorZones(Array.from({ length: n }, (_, i) => T.pose(i / fps)));
      let prev = null, minClear = { d: Infinity }, maxSpeed = 0, maxYawRate = 0, pitchMin = Infinity, pitchMax = -Infinity;
      const runs = { near: null, depth: null, big: null }, nearRuns = [], depthRuns = [], bigRuns = [], track = [];
      const endRun = (k, t, list) => { const r = runs[k]; if (r) { r.to = t; r.s = +(r.to - r.from).toFixed(2); list.push(r); runs[k] = null; } };
      for (let i = 0; i < n; i++) {
        const t = i / fps, { p, floor } = step(t, 1 / fps);
        const c = prev ? clearance(p.x - prev.x, p.z - prev.z, zones[i]) : clearance(0, 0, zones[i]);
        if (!c.narrow && !c.door && !c.leaf && c.d < minClear.d) minClear = { ...c, t };
        if (floor === null) bad.push({ t, what: '床が無い', x: p.x, z: p.z });
        if (!c.ok) bad.push({ t, what: c.door ? `扉${c.door.name}を真ん中で通っていない ずれ${c.door.off.toFixed(2)}m・最短${c.d.toFixed(2)}m`
          : c.narrow ? `狭い所で真ん中を通っていない 左右の差${c.asym.toFixed(2)}m・最短${c.d.toFixed(2)}m（幅${c.width.toFixed(2)}m）` : `近い ${c.d.toFixed(2)}m`, obj: c.name, x: +p.x.toFixed(2), z: +p.z.toFixed(2) });
        if (i % 2 === 0) {
          const sn = screenNear();
          if (sn.frac >= NEAR_FRAC && sn.depth < DEEP_M) { if (!runs.near) runs.near = { from: t, max: 0, obj: sn.nearKey }; runs.near.max = Math.max(runs.near.max, +sn.frac.toFixed(2)); } else endRun('near', t, nearRuns);
          if (sn.depth < DEPTH_WARN_M) { if (!runs.depth) runs.depth = { from: t, min: 9, obj: sn.centerObj }; runs.depth.min = Math.min(runs.depth.min, +sn.depth.toFixed(2)); } else endRun('depth', t, depthRuns);
          if (sn.big >= BIG_FRAC) { if (!runs.big) runs.big = { from: t, max: 0, obj: sn.bigKey }; runs.big.max = Math.max(runs.big.max, +sn.big.toFixed(2)); } else endRun('big', t, bigRuns);
          track.push([+t.toFixed(3), +p.x.toFixed(3), +p.z.toFixed(3), +p.yawDeg.toFixed(1), +sn.frac.toFixed(2), +Math.min(sn.depth, 30).toFixed(2), +sn.big.toFixed(2), c.ok ? 1 : 0]);
        }
        if (prev) {
          const v = Math.hypot(p.x - prev.x, p.z - prev.z) * fps, w = Math.abs(p.yawDeg - prev.yawDeg) * fps;
          maxSpeed = Math.max(maxSpeed, v); maxYawRate = Math.max(maxYawRate, w);
          if (v > MAX_SPEED + 0.02) bad.push({ t, what: `速すぎる ${v.toFixed(2)}m/s` });
          if (w > MAX_YAW_RATE + 0.5) bad.push({ t, what: `首振りが速い ${w.toFixed(1)}°/s` });
          if (floor !== null && prev.floor !== null && Math.abs(floor - prev.floor) > walker.maxStep) bad.push({ t, what: `段差 ${(floor - prev.floor).toFixed(3)}m` });
        }
        pitchMin = Math.min(pitchMin, p.pitchDeg); pitchMax = Math.max(pitchMax, p.pitchDeg);
        if (p.pitchDeg < PITCH_RANGE[0] - 0.01 || p.pitchDeg > PITCH_RANGE[1] + 0.01) bad.push({ t, what: `上下 ${p.pitchDeg.toFixed(1)}°` });
        prev = { x: p.x, z: p.z, yawDeg: p.yawDeg, floor };
      }
      endRun('near', T.duration, nearRuns); endRun('depth', T.duration, depthRuns); endRun('big', T.duration, bigRuns);
      for (const r of nearRuns) if (r.s >= NEAR_RUN_S) bad.push({ t: r.from, what: `近い面が画面の4割以上 ${r.s}秒（最大 ${Math.round(r.max * 100)}%）`, obj: r.obj });
      for (const r of depthRuns) warn.push({ t: r.from, what: `画面中央の奥行き ${r.min}m（1.2m 未満が ${r.s}秒）`, obj: r.obj });
      for (const r of bigRuns) if (r.s >= NEAR_RUN_S) warn.push({ t: r.from, what: `1枚の面が画面の7割以上 ${r.s}秒（最大 ${Math.round(r.max * 100)}%）`, obj: r.obj });
      warn.sort((a, b) => a.t - b.t);
      bad.sort((a, b) => a.t - b.t);
      return { frames: n, ok: bad.length === 0, bad: bad.slice(0, 300), badCount: bad.length, warn, track,
        nearRuns: nearRuns.filter((r) => r.s >= 0.3), minClear: { d: +minClear.d.toFixed(3), obj: minClear.name, t: minClear.t },
        maxSpeed: +maxSpeed.toFixed(3), maxYawRate: +maxYawRate.toFixed(1), pitch: [+pitchMin.toFixed(1), +pitchMax.toFixed(1)] };
    },
  };
}

function showHelp() {
  const h = $('help');
  h.textContent = isTouch
    ? '1本指ドラッグ：見回す\n左下のスティック：歩く\n床をタップ：そこへ歩く\n扉・収納の扉をタップ：開け閉め'
    : 'ドラッグ：見回す\nWASD・矢印キー：歩く\n床をダブルクリック：そこへ歩く\n扉・収納の扉をクリック：開け閉め';
  setTimeout(() => { h.style.opacity = 0; }, 6000);
}

// ----- 入力 -----
const keys = new Set();
addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) { keys.add(k); e.preventDefault(); }
  if (k === 'p' && qs.has('debug') && pano && !e.repeat) pano.togglePeek(); // ?debug: 写真を 50% で重ねて止める
});
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => keys.clear());

const stick = { x: 0, y: 0, id: null };
if (isTouch) $('stick').style.display = 'block';
const stickEl = $('stick'), knob = $('knob');
function stickUpdate(e) {
  const r = stickEl.getBoundingClientRect();
  let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
  const max = r.width / 2 - 10, l = Math.hypot(dx, dy);
  if (l > max) { dx = (dx / l) * max; dy = (dy / l) * max; }
  stick.x = dx / max; stick.y = dy / max;
  knob.style.transform = `translate(${dx}px,${dy}px)`;
}
stickEl.addEventListener('pointerdown', (e) => { stick.id = e.pointerId; stickEl.setPointerCapture(e.pointerId); stickUpdate(e); state.target = null; e.preventDefault(); });
stickEl.addEventListener('pointermove', (e) => { if (e.pointerId === stick.id) stickUpdate(e); });
const stickEnd = (e) => { if (e.pointerId === stick.id) { stick.id = null; stick.x = stick.y = 0; knob.style.transform = ''; } };
stickEl.addEventListener('pointerup', stickEnd); stickEl.addEventListener('pointercancel', stickEnd);

// 見回し: ドラッグ。2本指はピンチで画角
const TAP_MOVE_PX = 10, TAP_MS = 600; // タップとみなす指の動き（押してから離すまでの合計）と時間
const ptrs = new Map();
let pinch0 = 0, zoom0 = 1, lastType = 'mouse';
const MOUSE_INV = qs.get('mouseinv') === '1'; // WP58 で景色をつかむ向きにした → WP67（依頼者「マウスの動き逆です」）で既定を前の向き（マウスの向きへカメラが回る）に戻した。?mouseinv=1 で景色をつかむ向き
const TOUCH_INV = qs.get('touchinv') !== '0'; // WP66: 指・ペンもマウスと同じ「景色をつかむ」向き。?touchinv=0 で前の向き（指の向きへカメラが回る）
// WP68: ?debug の隅に出す見回しの入力の様子（最後の pointerType・buttons、lostpointercapture で終えた数、ボタンが離れているのに押したままだった数、blur・隠れたときに消した数〈押していた/全部〉、指の動きの時刻がコマの時刻より先だったコマの数）
const PDBG = { type: '-', buttons: 0, lost: 0, stuck: 0, blurHit: 0, blur: 0, future: 0, rule: '-' }; // rule: 最後の見回しに使った向きの決まり（WP69）
canvas.addEventListener('pointerdown', (e) => {
  lastType = e.pointerType; PDBG.type = e.pointerType; PDBG.buttons = e.buttons;
  canvas.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: 0, b0: e.buttons }); // WP68: b0 = 押したときの buttons
  LOOK.h.length = 0; // WP48: 見回しの指の動きの記録は指ごとに始め直す
  if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = Math.hypot(a.x - b.x, a.y - b.y); zoom0 = zoom; }
});
canvas.addEventListener('pointermove', (e) => {
  PDBG.type = e.pointerType; PDBG.buttons = e.buttons;
  let p = ptrs.get(e.pointerId);
  // WP68: マウスのボタンが離れているのに押したままの扱いになっている（mouseup がページに届かなかった。強めのクリックの「調べる」・OS のジェスチャーなど）
  //   → ここでドラッグを終え、この動きはふつうのカーソルの動きとして扱う（回さない）。今までは戻すカーソルの動きで景色が逆へ回っていた
  //   押したときの buttons が 0 だった（buttons を出さない環境）ならこの判定はしない（そこではドラッグのたびにすぐ止まってしまうため。今までどおり）
  if (p && e.pointerType === 'mouse' && e.buttons === 0 && p.b0 !== 0) { ptrs.delete(e.pointerId); LOOK.h.length = 0; PDBG.stuck++; p = null; }
  if (!p) { if (e.pointerType === 'mouse' && inter) inter.hover(e.clientX, e.clientY, canvas); return; } // v2: 扉の上で指の形
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY; p.moved += Math.abs(dx) + Math.abs(dy);
  if (inter && inter.moving) return; // 収納の前へ移動している間は見回さない
  if (ptrs.size === 1) {
    const k = (isTouch && e.pointerType === 'touch') ? 0.005 : 0.003; // WP69: タッチの端末でないのに touch で届く（トラックパッド等）ときはマウスと同じ速さ
    // WP58→WP67: マウスの既定は「マウスを動かした向きへカメラが回る」（右へ → 右を向く）。?mouseinv=1 で景色をつかむ向き
    // WP66: 指・ペンも同じ向きに（依頼者「移動のあべこべ直して欲しい」。右へなぞる → 左を向く〈yaw が増える〉、下へなぞる → 見上げる〈pitch が増える〉）。?touchinv=0 で前の向き
    // WP69: 向きは端末で決める。タッチの端末でない（isTouch が false）なら pointerType に関係なくマウスの決まり（MOUSE_INV）。
    //   Mac のトラックパッド・ペンタブレットが pen や touch で届いても、マウスと同じ「動かした向きへ回る」にする（依頼者「Mac のトラックパッドで逆」）。
    //   タッチの端末では今までどおり pointerType ごと（mouse は MOUSE_INV、指・ペンは TOUCH_INV）
    const inv = ((!isTouch || e.pointerType === 'mouse') ? MOUSE_INV : TOUCH_INV) ? -1 : 1;
    PDBG.rule = (!isTouch || e.pointerType === 'mouse') ? 'mouse式' : '指式';
    // WP48: 動かし始め（記録が無い・0.1 秒より古い）は、動かす前の向きを 1 回分前の時刻で覚えて起点にする（aimSmooth）
    // WP68: イベントの時刻は今より先にしない（イベントの時計が描くコマの時計より先に進んでいると、画が遅れて往復のたびに逆へ流れた）
    const te = Math.min(e.timeStamp || performance.now(), performance.now()) / 1000, hl = LOOK.h.length ? LOOK.h[LOOK.h.length - 1] : null;
    if (!hl || te - hl.t > 0.1) { LOOK.h.length = 0; lookPush(te - 1 / 60, state.yaw, state.pitch); }
    state.yaw -= inv * dx * k;
    state.pitch = Math.max(-1.3, Math.min(1.3, state.pitch - inv * dy * k));
    lookPush(te, state.yaw, state.pitch); // WP48: 時刻つきで覚える（aimSmooth）
  } else if (ptrs.size === 2 && pinch0 > 0) {
    LOOK.h.length = 0;
    const [a, b] = [...ptrs.values()];
    // WP33: ピンチは tan(縦の半画角) への倍率（lens.js の zoomMin〜zoomMax）。指を広げると狭く（拡大）
    zoom = Math.max(LENS.zoomMin, Math.min(LENS.zoomMax, zoom0 * (pinch0 / (Math.hypot(a.x - b.x, a.y - b.y) || pinch0))));
    applyFov();
  }
});
const ptrEnd = (e) => {
  const p = ptrs.get(e.pointerId); ptrs.delete(e.pointerId);
  if (!p || e.type === 'pointercancel') return;
  // タップ（指の動きが 10px 以内で 600ms 以内）= 床へ歩く。マウスはダブルクリックで別処理
  // （v1 は 350ms。重い端末では指を離すまでの処理が遅れてタップにならないので、動いていなければ 600ms まで緩めた。2026-12-06）
  const tap = ptrs.size === 0 && p.moved < TAP_MOVE_PX && performance.now() - p.t < TAP_MS;
  if (tap && pano && pano.pick(e.clientX, e.clientY)) return; // 地点の目印・扉の名札を押した（印を出しているときだけ）
  if (tap && XS.cur && xsDoorPick(e.clientX, e.clientY)) return; // WP56: 別の場所の扉を押した → 開け閉め
  if (tap && !XS.cur && inter && inter.pick(e.clientX, e.clientY)) return; // v2: 扉・収納の扉を押した → 開け閉め（WP56: 別の場所にいる間は家の扉を拾わない）
  if (e.pointerType === 'touch' && tap) walkToScreen(e.clientX, e.clientY);
};
canvas.addEventListener('pointerup', ptrEnd); canvas.addEventListener('pointercancel', ptrEnd);
// WP68: pointerup が届かずに capture が外れた（mouseup が OS に食われた等）ときもドラッグを終える。タップ・歩く扱いにはしない。
//   ふつうは pointerup の後に来る（そのときは ptrEnd で消えているので何もしない）
canvas.addEventListener('lostpointercapture', (e) => { if (ptrs.delete(e.pointerId)) { LOOK.h.length = 0; PDBG.lost++; } });
// WP68: 窓が裏に回った・タブが隠れたら、押している扱いの指・マウスを全部消す（戻ったときに押したままで回らないように）
const ptrsClear = () => { PDBG.blur++; if (ptrs.size) PDBG.blurHit++; ptrs.clear(); LOOK.h.length = 0; };
addEventListener('blur', ptrsClear);
document.addEventListener('visibilitychange', () => { if (document.hidden) ptrsClear(); });
canvas.addEventListener('dblclick', (e) => { if (lastType !== 'touch') walkToScreen(e.clientX, e.clientY); });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

const rcPick = new THREE.Raycaster();
function walkToScreen(cx, cy) {
  if (!walker || (pano && pano.mode !== '3d') || (inter && inter.moving)) return;
  const ndc = new THREE.Vector2((cx / innerWidth) * 2 - 1, -(cy / innerHeight) * 2 + 1);
  camera.updateMatrixWorld();
  rcPick.setFromCamera(ndc, camera);
  rcPick.far = 30;
  const hits = rcPick.intersectObjects(floorsAndWalls, false); // 壁越しには選べない
  if (hits.length && walker.floors.includes(hits[0].object)) {
    state.target = { x: hits[0].point.x, z: hits[0].point.z, stall: 0 };
  }
}

// ----- 毎フレーム -----
const clock = new THREE.Clock();
let fpsAcc = 0, fpsN = 0, fps = 0;
const dbg = $('debug'); if (qs.has('debug')) dbg.style.display = 'block';
const wish = new THREE.Vector2();

// ----- 速さが足りないときに自動で軽くする（WP22。v2 の「最初の 3 秒の平均が 42fps 未満なら映り込みを切る」を置き換え）-----
// 順番: ①映り込みの解像度を下げる（鏡の描画先を半分・多重サンプルなし）→ ②画素の倍率を下げる（1.5）→ ③映り込みを切る（鏡もツヤの映り込みも）。
// 開いて 2 秒後から、2 秒ごとに「コマの間隔の中央値」で fps を出し（読み込み直後の引っかかり・一瞬の重さに左右されないため）、
// 2 回続けて目標（PC 48・スマホ 26）を下回ったら 1 段下げる（効かない段は飛ばす。上げ直さない）。
// 写真（360度）を見ている間・裏のタブ・0.5 秒を超える止まり（タブの切り替えなど）の間は測らない。?refl では下げない（確かめ用）。
let Q_FPS = isTouch ? 26 : 48; const Q_WIN = 2.0, PR_LOW = 1.5, Q_MAX = 4; // WP35 C: スマホの判定（?mobile=1 を含む）で init が 26 にする
const quality = { level: 0, t: -2.0, dts: [], fps: null, slow: 0, log: [] };
// WP33: 描く解像度（画素の倍率）を fps で下げ上げして 60fps を保つ（上の段①〜④の前に効く。上限は PR_CAP 1.5）。
//   2 秒ごとの fps（コマの間隔の中央値）が DYN_LO 未満なら 1 段下げる（倍率 × 0.85 ずつ、下限 PR_MIN）。DYN_HI 以上が 3 回（6 秒）続いたら 1 段上げる。
//   上げてから 2 回のうちにまた DYN_LO を下回ったら戻して、その段へは 30 秒上げない（行ったり来たりしない）。下限でも足りなければ段①〜④へ。
let DYN_LO = isTouch ? 30 : 55, DYN_HI = isTouch ? 50 : 58.5; const PR_MIN = 0.75;
//   下げても fps が 8% 以上は上がらなければ（CPU が足りない＝画素の数は関係ない）元の倍率に戻し、段①〜④に任せる（段を1つ下げたらまた試す）。
const dyn = { levels: [], i: 0, good: 0, raisedAt: -1, block: new Map(), log: [], clock: 0, lastDown: null, noHelp: false };
function setPrLevels(top) { // WP35 C: 描く倍率の段（top から × 0.85 ずつ、下限 PR_MIN）。スマホは top = config.json の mobile.pixel_ratio（既定 1.0）
  dyn.levels = []; dyn.i = 0;
  for (let p = top, k = 0; k < 6; k++, p *= 0.85) { if (p < PR_MIN - 1e-6 && dyn.levels.length) break; dyn.levels.push(+Math.max(PR_MIN, p).toFixed(3)); if (p <= PR_MIN) break; }
}
setPrLevels(PR_MAX);
// WP52（2026-12-09）: スマホは描く倍率を 0.5 秒かけて 3 回に分けて変える（PR_RAMP。毎コマの frame で進める）。一度に変えると画面のぼけ方が急に変わって見えた
const PR_RAMP = { on: false, from: 1, to: 1, t: 0, k: 0, s: 0.5, n: 3 };
function prRampStep(dt) {
  if (!PR_RAMP.on) return;
  PR_RAMP.t += dt;
  const k = Math.min(PR_RAMP.n, Math.floor(PR_RAMP.t / (PR_RAMP.s / PR_RAMP.n)) + 1);
  if (k === PR_RAMP.k) return;
  PR_RAMP.k = k; renderer.setPixelRatio(+(PR_RAMP.from + ((PR_RAMP.to - PR_RAMP.from) * k) / PR_RAMP.n).toFixed(3)); resize();
  if (k >= PR_RAMP.n) PR_RAMP.on = false;
}
function setDyn(i, why) {
  const was = renderer.getPixelRatio(); dyn.i = i;
  if (MOBILE.on && !CAPTURE && !qs.has('noramp')) Object.assign(PR_RAMP, { on: true, from: was, to: dyn.levels[i], t: 0, k: 0 }); // WP52
  else { renderer.setPixelRatio(dyn.levels[i]); resize(); }
  const msg = `描く倍率 ${was} → ${dyn.levels[i]}（${why}）`; dyn.log.push(msg); if (dyn.log.length > 20) dyn.log.shift(); console.log('速さの調整', msg);
}
// 戻り値: true = 解像度で対処した（段①〜④は見送る）
function dynResolution(f) {
  if (CAPTURE || qs.has('fixres') || dyn.levels.length < 2) return false;
  const now = dyn.clock;
  if (dyn.lastDown) { // 前の回に下げた: 効いたか
    const ld = dyn.lastDown; dyn.lastDown = null;
    if (f < DYN_LO && f < ld.f * 1.08) { dyn.noHelp = true; setDyn(ld.i, `下げても ${ld.f.toFixed(0)} → ${f.toFixed(0)}fps で効かないので戻す`); return false; }
  }
  if (f < DYN_LO) {
    dyn.good = 0;
    if (dyn.raisedAt >= 0 && now - dyn.raisedAt <= 2 * Q_WIN + 0.5) { dyn.block.set(dyn.i, now + 30); dyn.raisedAt = -1; setDyn(dyn.i + 1, `上げたら ${f.toFixed(0)}fps に落ちたので戻す`); return true; }
    if (!dyn.noHelp && dyn.i < dyn.levels.length - 1) { dyn.lastDown = { f, i: dyn.i }; setDyn(dyn.i + 1, `${f.toFixed(0)}fps`); return true; }
    return false;
  }
  if (f >= DYN_HI && dyn.i > 0) {
    if (++dyn.good >= 3 && !((dyn.block.get(dyn.i - 1) || 0) > now)) { dyn.good = 0; dyn.raisedAt = now; setDyn(dyn.i - 1, `${f.toFixed(0)}fps が続いた`); }
  } else dyn.good = 0;
  return f >= DYN_LO;
}
function qualityState() {
  return { level: quality.level, fps: quality.fps === null ? null : +quality.fps.toFixed(1), pixelRatio: renderer.getPixelRatio(), dpr: window.devicePixelRatio || 1,
    prCap: PR_CAP, prLevels: dyn.levels.slice(), prIndex: dyn.i, prLog: dyn.log.slice(),
    mirrorScale: refl ? refl.mirrorScale : null, bloomScale: post ? post.state.bloomScale : null, sun: sunInfo ? sunInfo.enabled : null,
    floorReflect: floorRefl ? { enabled: floorRefl.state.enabled, scale: floorRefl.state.scale } : null,
    lite: refl ? refl.lite : null, mirrorsDrawn: refl ? refl.active : 0, target: Q_FPS, log: quality.log.slice(),
    lightmaps: { set: LMPLAN.set, gpuMB: LMPLAN.gpuMB, formats: LMPLAN.formats, support: LMPLAN.support || null }, mobile: MOBILE.on, // WP35
    hold: { on: MOBILE.on && !qs.has('nohold'), want: HOLD.want ? { ...HOLD.want } : null, log: HOLD.log.slice(), still: +(performance.now() / 1000 - HOLD.lastMove).toFixed(2) }, // WP48
    msaa: { n: MSAA.n, max: MSAA.max, fxaa: MSAA.fxaa, why: MSAA.why, log: MSAA.log.slice() }, // WP48b
    fix: MOBILE.on ? { on: QFIX.on, done: QFIX.done, fs: QFIX.fs.slice(), level: QFIX.level } : null }; // WP52
}
const qlog = (msg) => { quality.log.push(msg); console.log('速さの調整', msg); };
// WP48b（2026-12-09）: スマホは、部屋を描く主の描き先（仕上げの前の HDR の描画先）を MSAA 4 倍にする。
//   扉の鏡板の溝・框の縁・扉の枠の 1 画素の細い線が、歩くと 1 画素単位で出たり消えたりしてチカチカした（WP48。FXAA は 1 画素より細い線は直せない）。
//   Apple の GPU は画面を区切って描く方式なので MSAA は軽いはず（未確認）。数は min(4, その端末で HalfFloat〈RGBA16F〉に使える最大)、WebGL2 で使えなければ 0。
//   ?msaa=0 で切る（?msaa=2 などで数を決め打つ。比べ用）。PC（MOBILE.on でない）は今までどおり MSAA なし。
//   速さが足りないときは、自動で軽くする最初の段（①）で 0 にする（スマホは WP48 の決まりで止まって 1 秒たってから＝描き先を作り直す 1 コマの止まりを歩く間に出さない）。
//   描き先は EffectComposer のうち、RenderPass が描き込む方だけ（通る段の入れ替わりが偶数なら毎コマ同じ方。奇数なら両方）。
const MSAA = { n: 0, max: 0, fxaa: null, why: '', log: [] };
function msaaMax() {
  const gl = renderer.getContext();
  if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) return 0;
  try {
    const s = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES); // HalfFloat の描き先で使える数（大きい順）
    const m = s && s.length ? Math.max(...s) : 0;
    return Math.max(0, Math.min(m, gl.getParameter(gl.MAX_SAMPLES) || 0));
  } catch (e) { return 0; }
}
function setMsaa(n, why) {
  if (!post || !post.composer) return false;
  const c = post.composer;
  const swaps = c.passes.filter((p) => p.enabled && p.needsSwap).length;
  const targets = swaps % 2 === 0 ? [c.readBuffer] : [c.renderTarget1, c.renderTarget2]; // RenderPass は毎コマの始めの readBuffer に描く
  for (const rt of [c.renderTarget1, c.renderTarget2]) {
    const want = targets.includes(rt) ? n : 0;
    if (rt.samples !== want) { rt.samples = want; rt.dispose(); } // 次に描くときに作り直す
  }
  const was = MSAA.n; MSAA.n = n;
  MSAA.log.push(`${(performance.now() / 1000).toFixed(1)}s MSAA ${was} → ${n}（${why}）`); if (MSAA.log.length > 10) MSAA.log.shift();
  console.log('MSAA:', was, '→', n, why, `（描き先 ${targets.length} 枚）`);
  return true;
}
function msaaStart() {
  if (!MOBILE.on || CAPTURE || !post) { MSAA.why = MOBILE.on ? 'コマ撮り・仕上げなし' : 'PC'; return; }
  MSAA.max = msaaMax();
  const q = qs.get('msaa'), want = q !== null && q !== '' && Number.isFinite(Number(q)) ? Math.max(0, Math.round(Number(q))) : 4;
  const n = Math.min(want, MSAA.max);
  MSAA.why = q !== null ? `?msaa=${q}` : MSAA.max > 0 ? `スマホ（端末の上限 ${MSAA.max}）` : 'スマホだが HalfFloat の MSAA が使えない';
  if (n > 0) setMsaa(n, MSAA.why);
}
// 次の段へ（効かない段は飛ばす）。戻り値: したこと（無ければ null）。
// WP26 で4段に: ①映り込みの解像度（鏡の描画先）とまぶしさの解像度を半分 → ②画素の倍率 1.5 → ③太陽の照り返しと影を切る → ④映り込みを切る
function stepQuality(f) {
  while (quality.level < Q_MAX) {
    quality.level++;
    const L = quality.level, fs = f === null ? '決め打ち' : `${f.toFixed(0)}fps`;
    if (L === 1 && ((refl && refl.mirrors && !refl.lite) || post || floorRefl)) {
      const done = [];
      if (refl && refl.mirrors && !refl.lite) { refl.setMirrorScale(0.5); done.push('鏡'); }
      if (post) { post.setBloomScale(post.state.bloomScale * 0.5); done.push('まぶしさ'); }
      if (floorRefl) { floorRefl.setScale(floorRefl.state.scale * 0.5); done.push('床の映り込み'); }
      const msaaCut = MSAA.n > 0 && setMsaa(0, `①${fs}`); // WP48b: スマホの MSAA は最初の段で切る（止まって 1 秒たってから＝HOLD）
      qlog(`①${done.join('・')}の解像度を半分に${msaaCut ? '・MSAA を切った' : ''}（${fs}）`); return 'res';
    }
    if (L === 2 && !(MOBILE.on && !qs.has('nohold')) && renderer.getPixelRatio() > PR_LOW) { // WP48: スマホは倍率を描く倍率の段（dyn）だけで下げる（倍率は最後）
      const was = renderer.getPixelRatio(); renderer.setPixelRatio(PR_LOW); resize();
      qlog(`②画素の倍率 ${was} → ${PR_LOW}（${fs}）`); return 'pixel';
    }
    if (L === 3 && ((sunInfo && sunInfo.enabled) || (floorRefl && floorRefl.state.enabled))) {
      if (sunInfo) sunInfo.setEnabled(false);
      if (floorRefl) floorRefl.setEnabled(false);
      qlog(`③太陽の照り返しと影・床の映り込みを切った（${fs}）`); return 'sun';
    }
    if (L === 4 && refl && !refl.lite && (refl.count || refl.mirrors)) {
      refl.setLite(true);
      qlog(`④映り込みを切った（${fs}）`);
      const nt = $('notice'); nt.textContent = `動きが重いので映り込みを切りました（${fs}）。?lite でも切れます`; nt.style.display = 'block';
      setTimeout(() => { nt.style.display = 'none'; }, 6000);
      return 'lite';
    }
  }
  return null;
}
// WP48: スマホ（MOBILE.on）では、描く倍率と画質の段を「歩いている・見回している・指が画面にある間」は変えない。
//   変える瞬間に画面のぼけ方が変わり 1 コマ止まるのが、移動中のブレに見えた（tools/walk_probe.mjs: CPU 4 倍遅いスマホの真似で、歩いている間に倍率が 2 → 1.7 → 2 と変わった）。
//   測った結果（下げたい・上げたい）は覚えておき、止まって HOLD.s（1 秒）たってから当てる。
//   下げる順: ①鏡・まぶしさ・床の映り込みの解像度を半分 → ③太陽の照り返し・床の映り込みを切る → 描く倍率（0.85 倍ずつ）→ ④映り込みを切る（②の「倍率 1.5」は飛ばす＝倍率は最後）。
//   下げるのは 2 回続けて DYN_LO 未満のとき。上げるのは描く倍率だけで、動いている間に測った fps が DYN_HI 以上の回が 3 回続いたとき（止まっている間の速さでは上げない＝行ったり来たりしない）。
//   上げてすぐ落ちたら戻してその段へは 30 秒上げない・下げても効かなければ戻す、は今までと同じ（どちらも止まってから当てる）。PC と ?nohold は今までどおり。
const HOLD = { s: 1.0, lastMove: -1e9, moving: false, want: null, log: [] };
// WP52（2026-12-09）: スマホは、画質の段（①鏡・まぶしさ・床の映り込みの解像度を半分／③太陽・床の映り込みを切る／④映り込みを切る）を途中で変えない。
//   依頼者（12/09 iPhone）「光を反射させるのはめっちゃいいけど、急に消えると不自然」。歩いて止まった所で ③④ が入ると、床の映り込みが急に消えていた。
//   全部そろった後の最初の 2 回（4 秒）の fps の速い方で 1 回だけ決め（30fps 未満なら ①。③④ は使わない）、その後は描く倍率だけを止まっている時に 0.5 秒かけて変える。
//   ?qstep で今までどおり（段も途中で下げる）。PC は今までどおり
const QFIX = { on: !qs.has('qstep'), done: false, fs: [], level: null };
function mobileWant(f, moved) {
  const now = dyn.clock, last = qs.has('fixres') ? 0 : dyn.levels.length - 1; // ?fixres: 描く倍率は動かさない（段だけ）
  if (dyn.lastDown) { // 前に描く倍率を下げた: 効いたか
    const ld = dyn.lastDown; dyn.lastDown = null;
    if (f < DYN_LO && f < ld.f * 1.08) { dyn.noHelp = true; return { kind: 'pr', i: ld.i, why: `下げても ${ld.f.toFixed(0)} → ${f.toFixed(0)}fps で効かないので戻す` }; }
  }
  if (f < DYN_LO) {
    dyn.good = 0;
    if (++quality.slow < 2) return null;
    quality.slow = 0;
    if (dyn.raisedAt >= 0 && now - dyn.raisedAt <= 3 * Q_WIN + 0.5 && dyn.i < last) { dyn.block.set(dyn.i, now + 30); dyn.raisedAt = -1; return { kind: 'pr', i: dyn.i + 1, why: `上げたら ${f.toFixed(0)}fps に落ちたので戻す` }; }
    if (QFIX.on) return !dyn.noHelp && dyn.i < last ? { kind: 'pr', i: dyn.i + 1, down: true, f, why: `${f.toFixed(0)}fps` } : null; // WP52: 段は変えない（描く倍率だけ）
    if (quality.level < 1) return { kind: 'q', to: 1, f };
    if (quality.level < 3) return { kind: 'q', to: 3, f };
    if (!dyn.noHelp && dyn.i < last) return { kind: 'pr', i: dyn.i + 1, down: true, f, why: `${f.toFixed(0)}fps` };
    if (quality.level < Q_MAX) return { kind: 'q', to: Q_MAX, f };
    return null;
  }
  quality.slow = 0;
  if (f >= DYN_HI && dyn.i > 0 && moved >= 0.5) {
    if (++dyn.good >= 3 && !((dyn.block.get(dyn.i - 1) || 0) > now)) { dyn.good = 0; return { kind: 'pr', i: dyn.i - 1, up: true, why: `動いている間 ${f.toFixed(0)}fps が続いた` }; }
  } else if (f < DYN_HI) dyn.good = 0;
  return null;
}
function mobileApply(w) {
  HOLD.log.push(`${(performance.now() / 1000).toFixed(1)}s ${w.kind === 'pr' ? '倍率 ' + dyn.levels[w.i] : '段 ' + w.to}（${w.why || (w.f ? w.f.toFixed(0) + 'fps' : '')}）`); if (HOLD.log.length > 20) HOLD.log.shift();
  if (w.kind === 'pr') {
    if (w.up) dyn.raisedAt = dyn.clock;
    if (w.down) dyn.lastDown = { f: w.f, i: dyn.i };
    setDyn(w.i, w.why || '');
  } else {
    while (quality.level < w.to) { if (!stepQuality(w.f === undefined ? null : w.f)) break; }
    dyn.noHelp = false; // 段を下げたら、また倍率も試す
  }
}
function monitorQuality(raw) {
  if (!ready2) return; // WP33: 後から読む所が済むまでは測らない（映り込みの撮影・シェーダー作りの重さで段を下げないため）
  if (CAPTURE || qs.has('refl')) return;
  if (document.hidden || (pano && pano.mode !== '3d') || raw > 0.5) { quality.dts.length = 0; quality.mv = 0; quality.t = Math.min(quality.t, 0); return; }
  quality.t += raw; dyn.clock += raw;
  // WP48: スマホは、覚えておいた変更を止まって 1 秒たってから当てる
  if (MOBILE.on && HOLD.want && performance.now() / 1000 - HOLD.lastMove >= HOLD.s) { const w = HOLD.want; HOLD.want = null; mobileApply(w); quality.t = -1.0; quality.dts = []; quality.mv = 0; return; }
  if (quality.t < 0) return;
  quality.dts.push(raw); quality.mv = (quality.mv || 0) + (HOLD.moving ? 1 : 0);
  if (quality.t < Q_WIN) return;
  const moved = quality.mv / Math.max(1, quality.dts.length);
  const s = quality.dts.sort((a, b) => a - b), f = 1 / Math.max(1e-4, s[s.length >> 1]);
  quality.fps = f; quality.t = 0; quality.dts = []; quality.mv = 0;
  if (MOBILE.on && !qs.has('nohold')) {
    if (QFIX.on && !QFIX.done) { // WP52: 最初の 2 回（4 秒）の fps の速い方で段を 1 回だけ決める（読み込み直後の一時的な重さで下げないため）（30fps 未満なら ①＝鏡・まぶしさ・床の映り込みの解像度を半分）。止まってから当てる
      QFIX.fs.push(+f.toFixed(1)); if (QFIX.fs.length < 2) return;
      QFIX.done = true; const fm = Math.max(...QFIX.fs); QFIX.level = fm < DYN_LO ? 1 : 0;
      qlog(`最初の段を ${QFIX.level} に決めた（${QFIX.fs.join('・')}fps。この後は段を変えず、描く倍率だけを止まっている時に変える）`);
      if (QFIX.level > 0) HOLD.want = { kind: 'q', to: QFIX.level, f: fm, why: '最初に決めた段' };
      return;
    }
    const w = mobileWant(f, moved); if (w) HOLD.want = w; return;
  } // WP48（?nohold で今までどおり）
  // WP33: まず描く解像度で合わせる（下げたら 1 秒待ってから測る）
  const pr0 = renderer.getPixelRatio();
  if (dynResolution(f)) { if (renderer.getPixelRatio() !== pr0) quality.t = -1.0; quality.slow = 0; return; }
  if (quality.level >= Q_MAX) return;
  if (f >= Q_FPS) { quality.slow = 0; return; }
  if (++quality.slow < 2) return;
  quality.slow = 0;
  stepQuality(f);
  dyn.noHelp = false; // 段を下げたら、また解像度も試す
  quality.t = -1.0; // 段を変えた直後は 1 秒待ってから測る
}

// 1コマ描く: 歩く画面では画の仕上げ（post）を通す。360度の写真を見ている間・仕上げが無いときは今までどおり（WP26）
const SLOW = []; // WP35（?debug）: 描くのに 40ms を超えたコマの内わけ（床の映り込み・仕上げ。ms）。__v2.slow
// WP48c（2026-12-09）: 窓の外の CG（outside3d の網）だけ、自動露出の上げ幅の一部を打ち消す。外の明るさ × (基準の露出 ÷ 今の露出)^k
//   （k = config.json の outside3d.adapt_k、既定 0.7。?outk=数 で上書き・?outk=0 で切る。1 倍を超えて明るくはしない）。
//   k は 0.5・0.6・0.7 を測って 0.7（LD の大窓の前の外の明るさの平均が 179 → 156、実写 IMG_8776 の 144 に一番近い。彩度 0.066 → 0.080）。
//   部屋の暗い所（LD の大窓の前 露出 1.10・斜め 1.28・洋室1 の北の窓 1.55）では自動露出が部屋に合わせて上がり、外の景色も同じ倍率で明るくなって
//   AgX の明るい所の圧縮で白く平たくなっていた（tools/window_probe.mjs: 外の所の明るさの平均 175〜179・彩度 0.066〜0.083。露出を基準 0.6 に止めると 124〜143・0.087〜0.13）。
//   実写（iPhone）は窓の外を部屋ほど持ち上げないので、外だけ上げ幅を戻す。部屋の中の明るさ・露出の動きは変えない。バルコニー（露出 = 基準）は 1 倍で今のまま。
//   色は網の材ごとに覚えた元の色 × 倍率（outside3d.setGain で明るさを変えたら覚え直す）。映り込み・床の映り込みに写る外も同じ材なので同じ倍率
const OUTADAPT = { k: 0, o3: null, mats: null, g: null, f: 1, panes: null };
function outAdaptSet(o3, cfg) {
  const c = (cfg && cfg.outside3d) || {}, q = qs.get('outk');
  OUTADAPT.k = q !== null && Number.isFinite(Number(q)) ? Math.max(0, Number(q)) : Number.isFinite(Number(c.adapt_k)) ? Math.max(0, Number(c.adapt_k)) : 0.7;
  OUTADAPT.o3 = o3 && o3.enabled && o3.group ? o3 : null; OUTADAPT.mats = null; OUTADAPT.f = 1;
}
function outsideAdapt() {
  const o = OUTADAPT, o3 = o.o3;
  if (!o3) return;
  if (!o.mats || o.g !== o3.gain) { // 元の色を覚える（最初・setGain の後。setGain は倍率なしの色を入れる）
    const set = new Set();
    o3.group.traverse((m) => { if (m.isMesh) for (const x of [].concat(m.material)) if (x && x.color) set.add(x); });
    o.mats = [...set].map((x) => [x, x.color.clone()]); o.g = o3.gain; o.f = 1;
  }
  const base = ae ? ae.state.base : 0; // 自動露出を切った（setOn(false)）ときも、露出が基準より上なら同じ式（?noae は露出 = 基準なので 1 倍）
  const f = o.k > 0 && base > 0 ? Math.min(1, Math.pow(base / Math.max(1e-3, renderer.toneMappingExposure), o.k)) : 1;
  if (Math.abs(f - o.f) < 1e-3) return;
  o.f = f;
  for (const [x, c0] of o.mats) x.color.copy(c0).multiplyScalar(f);
}
// 自動露出の測りの描画は、外を元の明るさ（倍率 1）・窓のガラスの膜を今までどおり（正面の倍率 1。materials_v2.js の paneU）で描く。
//   外を暗くした絵で測ると対数平均が下がって露出がさらに上がり、部屋が明るくなってしまう（入れた直後に測った: LD の大窓の前の露出 1.095 → 1.367・洋室1 の北 1.547 → 1.934。
//   外だけ戻すと 1.121・1.592、膜も戻して前と同じ）。測りが済んだら今の倍率に戻す
function outsideRaw(fn) {
  const o = OUTADAPT;
  if (!o.panes && matInfo) o.panes = matInfo.list.map((m) => m.userData.v2 && m.userData.v2.paneU).filter(Boolean);
  const dim = !!o.mats && o.f !== 1, pu = o.panes || [];
  if (!dim && !pu.length) return fn();
  if (dim) for (const [x, c0] of o.mats) x.color.copy(c0);
  const pv = pu.map((u) => u.value); for (const u of pu) u.value = 1;
  try { return fn(); } finally {
    if (dim) for (const [x, c0] of o.mats) x.color.copy(c0).multiplyScalar(o.f);
    pu.forEach((u, i) => { u.value = pv[i]; });
  }
}
const OUTBLUR = { st: null }; // WP61
// WP62: 自動露出の測りの間は、外を空の色にしない（WP61 と同じ測り。明るい空の背景で部屋が暗くならないように）
function aeOutside(f) { const o3 = OUTADAPT.o3; if (!o3 || !o3.setPass) return f(); o3.setPass('ae'); try { return f(); } finally { o3.setPass('all'); } }
function draw(dt) {
  const t0 = performance.now();
  outsideAdapt(); // WP48c
  if (floorRefl) { if ((!pano || pano.mode === '3d') && !(refl && refl.lite)) floorRefl.update(camera); else floorRefl.pause(); } // WP30: 床の映り込みを描く（写真を見ている間・映り込みを切った後は描かない）
  const t1 = performance.now();
  // WP61: 窓の外の遠い物を画面の上でぼかして背景に（outblur.js）。トランクルーム（外を隠す）・写真を見ている間はしない
  const o3b = OUTADAPT.o3; // 窓の外の状態（outAdaptSet が入れる。outside3d は init の中の変数なのでここからは見えない）
  const ob = (!pano || pano.mode === '3d') && o3b && o3b.screenBlur ? (OUTBLUR.st || (OUTBLUR.st = createOutBlur({ renderer, scene, camera, qs }))) : null;
  const obOn = ob ? ob.begin(o3b) : false;
  if (post && (!pano || pano.mode === '3d')) post.render(dt);
  else if (pano) pano.render(); else renderer.render(scene, camera);
  if (obOn) ob.end();
  const t2 = performance.now();
  if (t2 - t0 > 40 && SLOW.length < 40) SLOW.push({ at: +(t0 / 1000).toFixed(2), floor: Math.round(t1 - t0), main: Math.round(t2 - t1), programs: renderer.info.programs.length });
}

// WP48: 見回しのなめらかさ。指の動き（pointermove）はコマと同じ間隔では来ない（指は 60Hz、描くのは 30〜60fps で間隔もばらつく）ので、
//   1 コマに入る向きの量が 0〜2 回分とばらつき、見回すと画面がガタついた（tools/walk_probe.mjs の「向きの進みの狂い」）。
//   指の動きを時刻つき（e.timeStamp）で覚えておき（LOOK.h）、カメラは「表示のコマの時刻 − LOOK.D（25ms＝指 1 回分の間隔＋遅れて届く分）」の向きを、前後の指の動きの間を補って出す。
//   指の動きが一定ならコマの間隔に比例して回る。指を止める・離すと LOOK.D 後に入力の向きに追いつく（それ以上は遅れない）。
//   入力の向き（state.yaw・pitch）は変えない（歩く向き・地図・収納の前への移動は今までどおり）。?nosmooth で切る（比べ用）
const LOOK = { h: [], D: 0.025, on: !qs.has('nosmooth') };
function lookPush(t, yaw, pitch) { const h = LOOK.h; h.push({ t, yaw, pitch }); if (h.length > 40) h.shift(); }
function lookOffset(now) { // 戻り値: 入力の向きに足す量 { yaw, pitch }（無ければ null）
  const h = LOOK.h; if (!LOOK.on || h.length < 2) return null;
  const last = h[h.length - 1]; if (now - last.t > 0.25 || now < h[0].t - 1) { h.length = 0; return null; } // 古い（指を離して時間がたった）・時刻の基準が違う
  // WP68: 指の動きの時刻がこのコマの時刻より先のときは、基準を新しい方（last.t）にして LOOK.D 前を補う（前は now 基準で最大 1 秒遅れ、往復のたびに逆へ流れた）。
  //   基準の時刻はコマごとに戻らない（now も last.t も増える一方）ので、なめらかにする／しないの入れ替わりで 1 コマ戻ることもない。先だったコマの数は ?debug に出す
  if (last.t > now) PDBG.future++;
  const q = Math.max(now, last.t) - LOOK.D; if (q >= last.t) return null;
  let i = h.length - 1; while (i > 0 && h[i - 1].t > q) i--;
  if (i === 0) return { yaw: h[0].yaw - last.yaw, pitch: h[0].pitch - last.pitch };
  const a = h[i - 1], b = h[i], u = (q - a.t) / Math.max(1e-6, b.t - a.t);
  return { yaw: a.yaw + (b.yaw - a.yaw) * u - last.yaw, pitch: a.pitch + (b.pitch - a.pitch) * u - last.pitch };
}
function aimSmooth(now, snap) {
  const o = snap ? null : lookOffset(now);
  if (snap) LOOK.h.length = 0;
  if (!o) { aimCamera(); return; }
  setView(camera, state.yaw + o.yaw, Math.max(-1.3, Math.min(1.3, state.pitch + o.pitch)), VCORR);
}

// WP48: 1 コマに進む量（dt）は rAF の時刻（表示のコマの時刻。three が setAnimationLoop の 1 つ目の引数で渡す）の差で決める。
//   今までの clock.getDelta（描く処理が始まった時刻の差）は、同じコマで先に動く物（指の入力・後から読む所）で表示の間隔から中央 3.5ms・95% で 14ms ずれ、
//   歩くと 1 コマの進みが表示の間隔に合わずにガタついた（tools/walk_probe.mjs の「位置の進みの狂い」、CPU 4 倍遅いスマホの真似で 0.3 超が 38%）。?rafdt=0 で今までどおり
const RAF_DT = qs.get('rafdt') !== '0';
let lastFrameT = null;
function frame(time) {
  let raw;
  if (RAF_DT && Number.isFinite(time) && time > 0) { raw = lastFrameT === null ? 1 / 60 : (time - lastFrameT) / 1000; lastFrameT = time; if (!(raw > 0)) raw = 1 / 240; clock.getDelta(); }
  else raw = clock.getDelta();
  const dt = Math.min(raw, 0.1);
  const frameNow = (Number.isFinite(time) && time > 0 ? time : performance.now()) / 1000; // WP48: 表示のコマの時刻（秒。指の動きの e.timeStamp と同じ基準）
  // 入力ベクトル（x=右, y=前、長さ 0〜1）
  let fx = 0, fy = 0;
  if (keys.has('w') || keys.has('arrowup')) fy += 1;
  if (keys.has('s') || keys.has('arrowdown')) fy -= 1;
  if (keys.has('d') || keys.has('arrowright')) fx += 1;
  if (keys.has('a') || keys.has('arrowleft')) fx -= 1;
  fx += stick.x; fy += -stick.y;
  let l = Math.hypot(fx, fy);
  if (l > 1) { fx /= l; fy /= l; l = 1; }
  const sy = Math.sin(state.yaw), cy = Math.cos(state.yaw);
  if (pano) pano.update(dt);
  if (inter) inter.update(dt); // 扉の動き・収納の前への移動
  const inPano = pano && pano.mode !== '3d';
  const auto = inter && inter.moving;
  if (inPano || auto) {
    // 写真の表示中・移動中は歩かない。移動キー・スティックを触ったら 3D へ戻る
    if (inPano && l > 0.05 && pano.mode === 'pano') pano.back();
    state.target = null; state.vel.set(0, 0); wish.set(0, 0);
  } else if (l > 0.05) {
    state.target = null; // 手動操作が優先
    wish.set((fx * cy - fy * sy) * CONFIG.walkSpeed, (-fx * sy - fy * cy) * CONFIG.walkSpeed);
  } else if (state.target) {
    const dx = state.target.x - walker.pos.x, dz = state.target.z - walker.pos.z, d = Math.hypot(dx, dz);
    if (d < 0.06) { state.target = null; wish.set(0, 0); }
    else { const s = CONFIG.walkSpeed * Math.min(1, 0.25 + d / 0.8); wish.set((dx / d) * s, (dz / d) * s); }
  } else wish.set(0, 0);
  // 滑らかに加減速
  state.vel.lerp(wish, 1 - Math.exp(-10 * dt));
  const cmd = state.vel.length() * dt;
  if (cmd > 1e-5 && !inPano && !auto) {
    const moved = walker.move(state.vel.x * dt, state.vel.y * dt);
    if (state.target) { // 壁に詰まったら諦める
      state.target.stall = moved < cmd * 0.25 ? state.target.stall + dt : 0;
      if (state.target.stall > 0.4) { state.target = null; state.vel.set(0, 0); }
    }
  }
  // 段差は見た目も滑らかに
  state.dispY += (walker.pos.y - state.dispY) * Math.min(1, dt * 14);
  camera.position.set(walker.pos.x, state.dispY + state.eye, walker.pos.z);
  aimSmooth(frameNow, inPano || auto); // WP48: 見回しは指の動きの時刻に合わせて出す（上の aimSmooth）。WP33: ±25° まではカメラを水平のままレンズのずらしで上下を見る
  // WP48: 動いているか（歩く・見回す・指が画面にある・収納の前へ移動・段差でカメラが動いている）。スマホの速さの調整はこの間は何も変えない
  HOLD.moving = l > 0.05 || !!state.target || state.vel.lengthSq() > 1e-4 || !!auto || ptrs.size > 0 || Math.abs(state.yaw - (HOLD.yaw ?? state.yaw)) > 1e-4 || Math.abs(state.pitch - (HOLD.pitch ?? state.pitch)) > 1e-4;
  HOLD.yaw = state.yaw; HOLD.pitch = state.pitch;
  if (HOLD.moving) HOLD.lastMove = performance.now() / 1000;
  if (inter) inter.updateUi(dt); // 収納の前の「開ける／閉める」ボタンを、今のカメラで置く
  if (refl) refl.update(camera, dt); // 鏡は見えるときだけ描く（WP22）
  if (sunRamp && sunInfo) { sunRamp.t += dt; const k = Math.min(1, sunRamp.t / 0.6); sunInfo.light.intensity = sunRamp.full * k; if (k >= 1) sunRamp = null; } // WP35: 太陽の照り返しを 0.6 秒で上げる
  if (upgrading) { quality.dts.length = 0; return; } // WP33: 後から読む所の仕上げ中（シェーダーを作っている間）は描かない。前のコマが見えたまま
  if (!TM.f1) mark('f1'); // 最初のコマ（確かめ用）
  prRampStep(dt); // WP52: 描く倍率を 0.5 秒かけて変える途中
  if (ae) ae.update(dt, !pano || pano.mode === '3d'); // 自動露出（写真を見ている間は測らない）
  if (!TM.f1ae) mark('f1ae');
  draw(dt);
  if (!TM.f1draw) mark('f1draw');
  monitorQuality(raw);
  if (minimap) minimap.update();
  if (XS.cur) { xsDoorUpdate(dt); xsMapUpdate(); } // WP53（扉は WP55）

  if (qs.has('debug')) {
    fpsAcc += dt; fpsN++;
    if (fpsAcc >= 0.5) { fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }
    dbg.textContent = `fps ${fps.toFixed(0)}  画質${quality.level} 倍率${+renderer.getPixelRatio().toFixed(2)}${upgrading ? '  仕上げ中' : ready2 ? '' : '  読み込み中'}${refl ? (refl.lite ? '  lite' : `  映り込み ${refl.count}面 鏡${refl.active}/${refl.mirrors}`) : ''}${pano ? '  [' + pano.mode + (pano.peek ? ' 50%' : '') + ']  P:写真を重ねる' : ''}\nx ${walker.pos.x.toFixed(2)}  y ${walker.pos.y.toFixed(3)}  z ${walker.pos.z.toFixed(2)}\nyaw ${(state.yaw * 57.3).toFixed(0)}°  pitch ${(state.pitch * 57.3).toFixed(0)}°  画角 縦${camera.fov.toFixed(0)}°${VCORR ? '' : '（vcorr=0）'}  露出 ${renderer.toneMappingExposure.toFixed(2)}${ae && ae.state.on ? ` → 目標 ${ae.state.target.toFixed(2)}（明るさ ${ae.state.lum !== null ? ae.state.lum.toFixed(4) : '-'}）` : ''}`
      + `\n入力 ${PDBG.type} buttons ${PDBG.buttons} isTouch ${isTouch} 向き ${PDBG.rule} 押下 ${ptrs.size}  capture外れ ${PDBG.lost}  押したまま ${PDBG.stuck}  blur ${PDBG.blurHit}/${PDBG.blur}  先の時刻 ${PDBG.future}`; // WP68
  }
}

if (qs.has('selftest')) {
  $('loading').textContent = 'selftest 実行中…';
  let runSelftest = null;
  try { ({ runSelftest } = await import('./selftest.js')); }
  catch (e) { console.error(e); fail('selftest.js がありません（このフォルダには入れていない）'); }
  if (runSelftest) setTimeout(() => {
    const r = runSelftest(console.log);
    console.log(r.summary);
    $('loading').style.fontSize = '14px'; $('loading').style.padding = '20px';
    $('loading').style.color = r.pass ? '#8f8' : '#f88'; $('loading').textContent = r.summary;
    import('./selftest.js').then((m) => m.runSpotsSelftest(qs.get('glb') || CONFIG.glb, console.log)).then((q) => {
      console.log(q.summary); $('loading').textContent += '\n' + q.summary;
      $('loading').style.color = r.pass && q.pass ? '#8f8' : '#f88'; $('loading').style.whiteSpace = 'pre-wrap';
    }).catch((e) => { console.error(e); $('loading').textContent += '\n地点データの検査を実行できなかった: ' + e; $('loading').style.color = '#f88'; });
  }, 50);
} else {
  init().catch((e) => { console.error(e); fail('部屋のデータを読み込めませんでした。再読み込みしてください'); });
}
