// 床や台の映り込み・鏡。焼き付けの絵はそのまま見せ、その上に周りの映り込みだけを足す。
// 目印(glb の extras → mesh.userData): refl 0〜1(粗さ) / metal 1=金属 / mirror 1=鏡(名前 mirror_ も鏡)。
// 目印が無い古い glb では floor_ の面を refl 0.3 とみなす。
// v2（2026-12-06）: 元の材が「繰り返しの絵 × ライトマップ」(materials_v2.js) のとき、置き換えの材でも
//   emissive = color × 絵(UV0) × ライトマップ(UV1) × lightMapIntensity × RECIPROCAL_PI にして、映り込みの有無で見た目が変わらないようにした。
//   （MeshStandardMaterial の color は黒のままなので、lightMap の拡散の分は 0。ライトマップは emissive にだけ掛かる）
// WP22（2026-12-06）:
//   ・撮影点は config.json の reflect.probes（全部の部屋）。読み込み後に1回だけ周りを撮って PMREM にする（毎コマ撮らない。
//     収納・扉を動かしても撮り直さない）。
//   ・ツヤのある材（materials_v2.js が MeshStandard にした物）に、その部屋の映り込みを箱に合わせて投影して掛ける。
//     同じ材でも部屋ごとに映り込みが違うので、材を部屋ごとに写す（シェーダーは共通）。
//   ・鏡（Reflector）は「見えるときだけ」描く: 鏡と同じ部屋にいるか、目から鏡の点（中央と四隅）までが壁・閉じた扉・家具に
//     遮られないときだけ。それまでは壁の向こうの鏡も毎コマ家じゅうを描き直していた（描く回数が 536 → 1386。32fps の主な原因）。
//   ・legacy（?basic）: 今までと同じく、目印（refl）の付いた面だけ MeshStandard にする。
import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { patchGloss, envFadeOf } from './materials_v2.js';

// 部屋ごとの撮影点(m, three.js の X,Y,Z)。box は視差補正(box projection)に使う部屋の箱。
// 物件ごとの値は config.json の reflect.probes（{ name, pos_m, box_min_m, box_max_m }）から渡す。
function toProbes(list) {
  return (list || []).map((p) => ({ id: p.name, pos: p.pos_m, min: p.box_min_m, max: p.box_max_m }))
    .filter((p) => [p.pos, p.min, p.max].every((v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)));
}
const MIRROR_COLOR = new THREE.Color().setRGB(0.42, 0.42, 0.42); // Reflector は overlay 合成。0.5 で無加工、これで少し暗く
const MIRROR_MAX_M = 12;   // これより遠い鏡は描かない
const LOS_EVERY = 0.15;    // 見通しを調べ直す間隔（秒）
const HOLD_S = 0.4;        // 見えなくなってからも描き続ける時間（境目でちらつかないように）
const MIRROR_MARGIN_M = 1.5; // 鏡に写す物 = 鏡の部屋の箱をこれだけ広げた箱にかかる物（扉の向こうの近くまで写る。それより遠くは背景の色）
const FADE_S = 0.6;        // WP35: 撮り終えた部屋の映り込みを 0 から上げきるまでの秒数（入れ替えの瞬間に急に明るくならないように）

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));

function readMarks(m) {
  const mat = Array.isArray(m.material) ? m.material[0] : m.material;
  const srcs = [m.userData, mat && mat.userData, m.parent && m.parent.userData];
  const pick = (k) => { for (const u of srcs) if (u && num(u[k]) !== undefined) return num(u[k]); return undefined; };
  const name = (m.name || '').toLowerCase();
  let refl = pick('refl');
  const metal = pick('metal') === 1;
  const mirror = pick('mirror') === 1 || name.startsWith('mirror_');
  if (refl === undefined && name.startsWith('floor_')) refl = 0.3; // 古い版
  return { refl, metal, mirror };
}

// 鏡のメッシュから、一番大きい面（法線ごとに面積を集計）の位置・向き・大きさを取る
function mirrorFrame(mesh) {
  mesh.updateWorldMatrix(true, false);
  const g = mesh.geometry, pos = g.attributes.position, idx = g.index;
  const v = (i) => new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
  const nTri = (idx ? idx.count : pos.count) / 3;
  const groups = new Map();
  for (let t = 0; t < nTri; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3, i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    const a = v(i0), b = v(i1), c = v(i2);
    const n = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a));
    const area = n.length() / 2; if (area < 1e-9) continue;
    n.normalize();
    const key = `${n.x.toFixed(1)},${n.y.toFixed(1)},${n.z.toFixed(1)}`;
    const gr = groups.get(key) || { n: new THREE.Vector3(), area: 0, pts: [] };
    gr.n.addScaledVector(n, area); gr.area += area; gr.pts.push(a, b, c);
    groups.set(key, gr);
  }
  let best = null; for (const gr of groups.values()) if (!best || gr.area > best.area) best = gr;
  if (!best) return null;
  const n = best.n.normalize();
  const up = Math.abs(n.y) > 0.9 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
  const tx = new THREE.Vector3().crossVectors(up, n).normalize();
  const ty = new THREE.Vector3().crossVectors(n, tx).normalize();
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; const c = new THREE.Vector3();
  for (const p of best.pts) { const a = p.dot(tx), b = p.dot(ty); x0 = Math.min(x0, a); x1 = Math.max(x1, a); y0 = Math.min(y0, b); y1 = Math.max(y1, b); c.add(p); }
  c.multiplyScalar(1 / best.pts.length);
  const w = x1 - x0, h = y1 - y0;
  const ctr = tx.clone().multiplyScalar((x0 + x1) / 2).add(ty.clone().multiplyScalar((y0 + y1) / 2)).add(n.clone().multiplyScalar(c.dot(n)));
  return { n, tx, ty, w, h, center: ctr };
}

// その点（の水平位置）が入る撮影点の箱のうち一番小さい物。どれにも入らなければ箱までの水平距離が一番近い物
const inBox = (p, P, pad = 0.05) => p.x >= P.min[0] - pad && p.x <= P.max[0] + pad && p.z >= P.min[2] - pad && p.z <= P.max[2] + pad;
function probeFor(PROBES, p) {
  let bi = -1, ba = Infinity;
  PROBES.forEach((P, i) => { if (inBox(p, P)) { const a = (P.max[0] - P.min[0]) * (P.max[2] - P.min[2]); if (a < ba) { ba = a; bi = i; } } });
  if (bi >= 0) return bi;
  let bd = Infinity;
  PROBES.forEach((P, i) => {
    const dx = Math.max(P.min[0] - p.x, 0, p.x - P.max[0]), dz = Math.max(P.min[2] - p.z, 0, p.z - P.max[2]), d = Math.hypot(dx, dz);
    if (d < bd) { bd = d; bi = i; }
  });
  return bi;
}

// room: 読み込んだ glb の scene。scene: 描画する scene。
//   probes: config.json の reflect.probes。walker: 鏡の見通しを調べる相手（walker.colliders = 壁・閉じた扉・家具）。
//   basicOf(材): ツヤの材 → 同じ絵の MeshBasic（映り込みを切るときに差し替える。materials_v2.js の info.basicOf）
//   legacy: true なら今までの描き方（目印 refl の付いた面だけ MeshStandard。?basic）
// 返り値 { count, mirrors, gloss, probes, lite, setLite(bool), update(camera, dt), setMirrorScale(s), withoutMirrors(fn), active }。
// 呼ぶのは glb を scene に足し、材を作り直したあと・最初の描画の前。
// WP35: 中身は prepareReflections（下）。ここでは全部の撮影点を1回で撮ってから組み立てる（?probes=sync・?sync・?capture・?basic の今までの撮り方）。
export function setupReflections(room, scene, renderer, opts = {}) {
  const R = prepareReflections(room, scene, renderer, opts);
  if (!R.ok) return R.out;
  const t0 = performance.now();
  for (let i = 0; i < R.probes.length; i++) R.captureStep(i, Infinity);
  R.out.captureMs = Math.round(performance.now() - t0);
  R.build();
  R.finish();
  return R.out;
}

// WP35（12/07）: 映り込みの撮影を何コマかに分けるための中身。
//   ok: 撮る物があるか（false なら out をそのまま使う）。probes: 撮影点。
//   nextProbe(pos): まだ撮っていない撮影点のうち pos（目の位置）に一番近い物の番号（その点が入る箱があれば一番小さい箱。無ければ -1）。
//   captureStep(i, deadline): 撮影点 i を、performance.now() が deadline を超えるまで1面ずつ撮る（6 面のあと PMREM）。撮り終えたら true。
//   build({ onClone }): ツヤの材を部屋ごとに写して映り込みを入れ、鏡を置く（今の setupReflections の 2a・2b・3）。
//     まだ撮っていない撮影点の材には、撮った撮影点の映り込みを仮に入れ、その部屋の映り込みの強さ（envFadeOf）は 0 にしておく（live の後で撮ったら入れ替えて上げる）。
//     onClone(写し, 元の材): 写した材に手を加える（viewer.js: 後回しにした法線・粗さの絵を写しにだけ付ける）。
//   live({ mask }): 画面に出した後の印。これ以降に撮るときは、撮る間だけ映り込みの強さを 0・鏡を描かない・mask(true/false)（太陽を消す等）にする
//     （画面に出す前と同じ「映り込みなしの部屋」を撮る。シェーダーを作り直さないよう、値だけを変える）。
//   finish(): 撮影の道具を捨てる。
export function prepareReflections(room, scene, renderer, { touch = false, probes = [], walker = null, basicOf = (m) => m, legacy = false } = {}) {
  const PROBES = toProbes(probes);
  const items = [], mirrors = [], glossMeshes = [];
  room.updateWorldMatrix(true, true);
  room.traverse((m) => {
    if (!m.isMesh) return;
    const k = readMarks(m);
    if (k.mirror) mirrors.push(m);
    const isGlossMesh = [].concat(m.material).some((x) => x && x.userData && x.userData.v2 && x.userData.v2.gloss);
    if (!legacy && isGlossMesh) glossMeshes.push(m); // 鏡のメッシュもツヤの材なら入れる（鏡を描かない間はこれが見える）
    else if (legacy && !k.mirror && k.refl !== undefined && k.refl > 0) items.push({ m, k });
  });
  const out = { count: legacy ? items.length : glossMeshes.length, mirrors: mirrors.length, gloss: glossMeshes.length, legacy, lite: false, probes: PROBES.length,
    captureMs: 0, mirrorScale: 1, get active() { return 0; }, setLite() {}, update() {}, setMirrorScale() {}, withoutMirrors: (fn) => fn() };
  const R = { ok: false, out, probes: PROBES, envs: PROBES.map(() => null), nextProbe: () => -1, captureStep: () => true, build() {}, live() {}, finish() {} };
  if (!PROBES.length) { console.warn('reflect.probes が無い・形が違う。映り込みなし'); out.count = 0; out.mirrors = 0; out.gloss = 0; return R; }
  if (!items.length && !mirrors.length && !glossMeshes.length) return R;
  R.ok = true;

  // 1) 撮影点ごとに、いまの見た目(焼き付けのまま。ツヤの材もまだ映り込みなし)を一度だけ撮ってぼかす
  //    WP35: 1 面ずつ撮れるようにした（CubeCamera.update と同じ手順を面ごとに。6 面目のあと PMREM）
  const pm = new THREE.PMREMGenerator(renderer);
  const size = touch ? 128 : 256;
  const rt = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType });
  const cam = new THREE.CubeCamera(0.05, 30, rt);
  // WP24: 映り込みの中だけ明るくする材（materials.json の env_emit → userData.v2.envEmit）。撮る間だけ色（ツヤの材は emissive）を倍にする。
  //   実写では磨りガラスの窓が壁よりずっと明るく、壁や浴槽にはっきり映るが、画面の明るさのままだと映り込みでは目立たないため
  const boostList = new Map();
  room.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of [].concat(o.material)) {
      const k = m && m.userData && m.userData.v2 && m.userData.v2.envEmit;
      if (!(k > 0) || k === 1 || boostList.has(m)) continue;
      boostList.set(m, k);
    }
  });
  out.envEmit = boostList.size;
  const st = PROBES.map(() => ({ face: 0, done: false }));
  const fades = PROBES.map((p) => envFadeOf(p.id));
  let isLive = false, mask = null, reflectorsRef = [];
  // 撮る前後: env_emit の材を明るくする・（live の後は）映り込みの強さを 0・鏡を描かない・mask
  const begin = () => {
    const keep = { auto: renderer.autoClear, cols: [], fades: null, refs: null };
    renderer.autoClear = true;
    for (const [m, k] of boostList) { const c = m.isMeshStandardMaterial ? m.emissive : m.color; keep.cols.push([c, c.clone()]); c.multiplyScalar(k); }
    if (isLive) {
      keep.fades = fades.map((u) => u.value); for (const u of fades) u.value = 0;
      keep.refs = reflectorsRef.filter((R) => R.r.visible); for (const R of keep.refs) { R.r.visible = false; R.m.layers.enable(0); } // 鏡は元のメッシュで（withoutMirrors と同じ）
      if (mask) mask(true);
    }
    return keep;
  };
  const end = (keep) => {
    renderer.autoClear = keep.auto;
    for (const [c, v] of keep.cols) c.copy(v);
    if (keep.fades) fades.forEach((u, i) => { u.value = keep.fades[i]; });
    if (keep.refs) for (const R of keep.refs) { R.r.visible = true; R.m.layers.disable(0); }
    if (isLive && mask) mask(false);
  };
  R.nextProbe = (pos) => {
    const part = st.findIndex((x) => !x.done && x.face > 0); if (part >= 0) return part; // 撮りかけ（立方体の絵を共有しているので先に撮り切る）
    const left = PROBES.map((P, i) => i).filter((i) => !st[i].done);
    if (!left.length) return -1;
    const k = probeFor(left.map((i) => PROBES[i]), pos);
    return left[Math.max(0, k)];
  };
  R.captureStep = (i, deadline) => {
    const s = st[i]; if (s.done) return true;
    const t0 = performance.now(), keep = begin();
    try {
      if (s.face === 0) { cam.position.set(...PROBES[i].pos); cam.updateMatrixWorld(); }
      if (cam.coordinateSystem !== renderer.coordinateSystem) { cam.coordinateSystem = renderer.coordinateSystem; cam.updateCoordinateSystem(); }
      const prevT = renderer.getRenderTarget(), prevF = renderer.getActiveCubeFace(), prevM = renderer.getActiveMipmapLevel();
      try {
        while (s.face < 6) {
          renderer.setRenderTarget(rt, s.face, 0);
          renderer.render(scene, cam.children[s.face]);
          s.face++;
          if (performance.now() > deadline) break;
        }
      } finally { renderer.setRenderTarget(prevT, prevF, prevM); }
      if (s.face === 6 && (performance.now() <= deadline || deadline === Infinity)) {
        rt.texture.needsPMREMUpdate = true;
        const env = pm.fromCubemap(rt.texture).texture;
        s.done = true; R.envs[i] = env;
        if (R.onEnv) R.onEnv(i, env);
      }
    } finally { end(keep); out.captureMs += performance.now() - t0; }
    return s.done;
  };
  R.finish = () => { rt.dispose(); pm.dispose(); out.captureMs = Math.round(out.captureMs); };
  R.live = ({ mask: mk = null } = {}) => { isLive = true; mask = mk; };
  const box = new THREE.Box3(), ctr = new THREE.Vector3();
  const nearest = (m) => { box.setFromObject(m).getCenter(ctr); return probeFor(PROBES, ctr); };

  R.build = ({ onClone = null } = {}) => {
  const first = R.envs.findIndex((e) => e);
  const envs = R.envs.map((e) => e || R.envs[first] || null);
  for (let i = 0; i < PROBES.length; i++) if (!R.envs[i]) fades[i].value = 0; // まだ撮っていない部屋は映り込みなし（撮ったら上げる）
  // 2a) ツヤのある材: その部屋の映り込みを箱に合わせて掛ける（材を部屋ごとに写す）。映り込みを切るときは同じ絵の MeshBasic へ
  const clones = new Map();
  for (const m of glossMeshes) {
    const i = nearest(m), arr = [].concat(m.material);
    const g = arr.map((x) => {
      if (!(x && x.userData.v2 && x.userData.v2.gloss)) return x;
      const key = x.uuid + '|' + i;
      let c = clones.get(key);
      if (!c) { c = x.clone(); if (onClone) onClone(c, x); patchGloss(c, PROBES[i]); c.envMap = envs[i]; c.userData.v2.probe = PROBES[i].id; clones.set(key, c); }
      return c;
    });
    const lite = arr.map((x) => basicOf(x));
    m.userData.__glossMat = Array.isArray(m.material) ? g : g[0];
    m.userData.__liteMat = Array.isArray(m.material) ? lite : lite[0];
    m.material = m.userData.__glossMat;
  }
  out.glossMaterials = clones.size;

  // 2b) legacy（?basic）: refl が付いた面だけ、焼き付けの絵を emissive に、周りを envMap の鏡面反射に
  for (const { m, k } of items) {
    const orig = m.material;
    if (Array.isArray(orig)) continue;
    const i = nearest(m);
    const mat = new THREE.MeshStandardMaterial({
      color: k.metal ? 0x8c8c8c : 0x000000,
      // v2: 絵がある材でも color（= color × tint）を掛ける。v1 の材は絵があるとき color が白なので結果は同じ
      emissive: orig.map && !orig.userData.v2 ? 0xffffff : orig.color,
      emissiveMap: orig.map || null,
      roughness: k.refl,
      metalness: k.metal ? 1 : 0,
      envMap: envs[i],
      envMapIntensity: 1.0,
      side: orig.side, transparent: orig.transparent, opacity: orig.opacity, alphaTest: orig.alphaTest,
      vertexColors: orig.vertexColors,
    });
    if (orig.lightMap) { mat.lightMap = orig.lightMap; mat.lightMapIntensity = orig.lightMapIntensity; }
    patchGloss(mat, PROBES[i]);
    m.userData.__origMat = orig; m.userData.__reflMat = mat;
    m.material = mat;
  }

  // 3) 鏡: そのメッシュの大きさ・向きの Reflector に置き換える。描くのは見えるときだけ（update）
  const RES = touch ? 384 : 512, SAMPLES = touch ? 0 : 2; // WP33: PC の鏡の描画先 768 → 512（画素の倍率の上限 1.5 に合わせて。重い描き方は縮めて描く）
  const reflectors = [];
  for (const m of mirrors) {
    const f = mirrorFrame(m); if (!f) continue;
    const r = new Reflector(new THREE.PlaneGeometry(f.w, f.h), {
      color: MIRROR_COLOR, textureWidth: RES, textureHeight: RES, clipBias: 0.003, multisample: SAMPLES,
    });
    r.name = 'reflector_' + m.name;
    r.position.copy(f.center).addScaledVector(f.n, 0.004);
    r.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(f.tx, f.ty, f.n));
    scene.add(r);
    // 見通しを調べる点: 中央と四隅（少し内側）を、鏡の面から 3cm 手前に
    const pts = [[0, 0], [-0.4, -0.4], [0.4, -0.4], [-0.4, 0.4], [0.4, 0.4]].map(([a, b]) =>
      f.center.clone().addScaledVector(f.tx, a * f.w).addScaledVector(f.ty, b * f.h).addScaledVector(f.n, 0.03));
    r.visible = false; m.visible = true; // 最初は描かない（update で見えたら描く）
    reflectors.push({ r, m, f, pts, probe: PROBES[probeFor(PROBES, f.center)], on: false, seen: false, t: 0, until: -1, layer: 0 });
  }
  out.mirrors = reflectors.length;
  // WP31: 同じ面に並んだ鏡（洗面の鏡 2 枚・浴室の鏡 2 枚など。向きが同じで面の距離 5mm 以内・中心が 3m 以内）は、1 枚目だけが部屋を描き、
  //   2 枚目以降はその絵を使う（折り返したカメラは同じ面なら同じ。投影の行列だけ自分の位置で作り直す）。洗面で鏡の描き直しが 3 → 2 回になる。
  //   1 枚目は先に描かれるよう renderOrder を下げ、画面の外でも描く（frustumCulled = false）。どれか 1 枚が見えたら組の全部を描く。
  scene.updateMatrixWorld(true);
  const groups = [];
  for (const R of reflectors) {
    const G = groups.find((g) => { const A = g[0]; return A.f.n.dot(R.f.n) > 0.999 && Math.abs(A.f.n.dot(R.f.center.clone().sub(A.f.center))) < 0.005 && A.f.center.distanceTo(R.f.center) < 3; });
    if (G) G.push(R); else groups.push([R]);
  }
  for (const g of groups) {
    for (const R of g) R.group = g;
    if (g.length < 2) continue;
    const A = g[0], Ainv = A.r.matrixWorld.clone().invert(), Atm = A.r.material.uniforms.textureMatrix.value;
    A.r.renderOrder = -1; A.r.frustumCulled = false;
    for (const S of g.slice(1)) {
      S.shared = A;
      S.r.getRenderTarget().dispose();
      S.r.material.uniforms.tDiffuse.value = A.r.getRenderTarget().texture;
      const Stm = S.r.material.uniforms.textureMatrix.value;
      S.r.onBeforeRender = () => { Stm.copy(Atm).multiply(Ainv).multiply(S.r.matrixWorld); };
    }
  }
  out.mirrorGroups = groups.length;
  // WP37（12/08。依頼者の指摘4「中央トイレの手洗いの質感」の鏡）: 近くて画面に大きく映る鏡だけ、描画先を大きくする（PC 1024・スマホ 512。ほかは RES のまま）。
  //   組（同じ面の鏡）ごとに、カメラから鏡の長方形まで NEAR.dist（2.5m）以内で、組の鏡が画面に占める割合が NEAR.frac（1/4）以上のとき。
  //   戻すのは NEAR.distOff（2.8m）より遠いか NEAR.fracOff（1/5）未満になったとき（境目で行ったり来たりしない）。切り替えは NEAR.holdS 秒に 1 回まで。
  //   描画先の大きさを変えたコマも、鏡を描く前（Reflector の onBeforeRender）に新しい描画先へ描き直してから使うので、黒いコマ・前の絵の引き伸ばしは出ない。
  //   速さの段①（setMirrorScale 0.5）は大きい方にも掛ける（1024 → 512）。__refl.mirrorNear（確かめ）・__refl.setMirrorNear(false)（やめる。比べ用）
  const RES_NEAR = touch ? 512 : 1024;
  const NEAR = { on: true, dist: 2.5, frac: 0.25, distOff: 2.8, fracOff: 0.2, holdS: 0.5 };
  const leaders = groups.map((g) => g[0]);
  for (const A of leaders) { A.near = false; A.nearT = -Infinity; A.nearDist = Infinity; A.nearFrac = 0; }
  const resOf = (A) => Math.max(64, Math.round((NEAR.on && A.near ? RES_NEAR : RES) * out.mirrorScale));
  const applyRes = (A) => {
    const t = A.r.getRenderTarget(), n = resOf(A);
    if (t.width === n && t.height === n) return;
    t.samples = out.mirrorScale < 1 ? 0 : SAMPLES; t.setSize(n, n);
  };
  const _v = new THREE.Vector3(), _q = new THREE.Vector3();
  // カメラから鏡の長方形までの距離（m）
  const rectDist = (cp, f) => {
    _v.subVectors(cp, f.center);
    const a = _v.dot(f.tx), b = _v.dot(f.ty), d = _v.dot(f.n);
    const ca = Math.max(-f.w / 2, Math.min(f.w / 2, a)), cb = Math.max(-f.h / 2, Math.min(f.h / 2, b));
    return Math.hypot(a - ca, b - cb, d);
  };
  // 鏡の長方形が画面に占める割合（0〜1）: カメラの前（近い面）で切ってから画面へ映し、画面の枠で切った多角形の面積 ÷ 画面
  const clipPoly = (P, inside, cut) => {
    const out2 = [];
    for (let i = 0; i < P.length; i++) {
      const A = P[i], B = P[(i + 1) % P.length], ia = inside(A), ib = inside(B);
      if (ia) out2.push(A);
      if (ia !== ib) out2.push(cut(A, B));
    }
    return out2;
  };
  const screenFrac = (camera, f) => {
    let P = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([s, t]) => _q.copy(f.center).addScaledVector(f.tx, (s * f.w) / 2).addScaledVector(f.ty, (t * f.h) / 2).applyMatrix4(camera.matrixWorldInverse).toArray());
    const zn = -0.05; // カメラの前（z < 0）だけ
    P = clipPoly(P, (p) => p[2] <= zn, (A, B) => { const k = (zn - A[2]) / (B[2] - A[2]); return [A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, zn]; });
    if (P.length < 3) return 0;
    let S = P.map((p) => { _q.fromArray(p).applyMatrix4(camera.projectionMatrix); return [_q.x, _q.y]; });
    for (const [ax, sg] of [[0, 1], [0, -1], [1, 1], [1, -1]]) { // x ≤ 1・x ≥ −1・y ≤ 1・y ≥ −1
      S = clipPoly(S, (p) => p[ax] * sg <= 1, (A, B) => { const k = (sg - A[ax]) / (B[ax] - A[ax]); return [A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k]; });
      if (S.length < 3) return 0;
    }
    let area = 0;
    for (let i = 0; i < S.length; i++) { const A = S[i], B = S[(i + 1) % S.length]; area += A[0] * B[1] - B[0] * A[1]; }
    return Math.abs(area) / 2 / 4; // 画面（NDC）の面積は 4
  };
  const updateNear = (camera) => {
    camera.updateMatrixWorld();
    for (const A of leaders) {
      let want = false;
      if (NEAR.on && A.group.some((x) => x.on)) {
        A.nearDist = Math.min(...A.group.map((x) => rectDist(camera.position, x.f)));
        A.nearFrac = A.group.reduce((s, x) => s + screenFrac(camera, x.f), 0);
        want = A.near ? !(A.nearDist > NEAR.distOff || A.nearFrac < NEAR.fracOff) : A.nearDist <= NEAR.dist && A.nearFrac >= NEAR.frac;
      }
      if (want !== A.near && clock - A.nearT >= NEAR.holdS) { A.near = want; A.nearT = clock; applyRes(A); }
    }
  };
  Object.defineProperty(out, 'mirrorNear', { get: () => leaders.map((A) => ({ name: A.r.name.replace(/^reflector_/, ''), group: A.group.length, on: A.on, near: A.near, res: A.r.getRenderTarget().width, dist: +A.nearDist.toFixed(2), frac: +A.nearFrac.toFixed(3) })) });
  out.setMirrorNear = (on) => { NEAR.on = !!on; for (const A of leaders) { A.near = false; A.nearT = -Infinity; applyRes(A); } return NEAR.on; };
  // 鏡に写す物を、その鏡の部屋の箱（＋1.5m）にかかる物だけにする（鏡ごとに家じゅうを描き直さない）。
  //   鏡の描画のカメラ（Reflector.camera）は鏡ごとの層（1〜31）だけを見る。部屋の物にその層を足す（ふつうのカメラは層 0 なので見え方は変わらない）。
  //   元の鏡のメッシュはいつも visible のまま、Reflector を描く間だけ層 0 を外す（ほかの鏡の中には元のメッシュが写る）。
  if (reflectors.length) {
    const boxes = new Map();
    room.traverse((o) => { if (o.isMesh) boxes.set(o, new THREE.Box3().setFromObject(o)); });
    reflectors.forEach((R, k) => {
      R.layer = 1 + (k % 31);
      R.r.camera.layers.set(R.layer);
      const P = R.probe, M = MIRROR_MARGIN_M;
      const bx = P ? new THREE.Box3(new THREE.Vector3(P.min[0] - M, P.min[1] - 0.5, P.min[2] - M), new THREE.Vector3(P.max[0] + M, P.max[1] + 0.5, P.max[2] + M)) : null;
      for (const [o, b] of boxes) if (!bx || b.intersectsBox(bx)) o.layers.enable(R.layer);
      R.m.layers.disable(R.layer); // 自分の元のメッシュは写さない
    });
  }

  // 鏡の見通し: 目から点までの間に、壁・閉じた扉・家具（walker.colliders）があれば見えない
  const rc = new THREE.Raycaster(), dir = new THREE.Vector3(), toCam = new THREE.Vector3();
  const sees = (from, pts) => {
    const occ = walker && walker.colliders ? walker.colliders : [];
    for (const p of pts) {
      dir.subVectors(p, from); const len = dir.length(); if (len < 0.05) return true;
      rc.set(from, dir.divideScalar(len)); rc.near = 0; rc.far = len - 0.02;
      if (!rc.intersectObjects(occ, false).length) return true;
    }
    return false;
  };
  let clock = 0;
  // 鏡を描く／描かない: 描く間は元のメッシュの層 0 を外す（ふつうのカメラには Reflector だけが見える）
  const showMesh = (R, show) => { if (show) R.m.layers.enable(0); else R.m.layers.disable(0); };
  const setOn = (R, on) => { if (R.on === on) return; R.on = on; R.r.visible = on; showMesh(R, !on); };
  // 毎コマ（描く前）: 鏡を描くかを決める
  out.update = (camera, dt = 1 / 60) => {
    out.tickFade(dt); // WP35: 映り込みの強さの上げ途中
    if (out.lite) return;
    clock += dt;
    const cp = camera.position;
    for (const R of reflectors) {
      toCam.subVectors(cp, R.f.center);
      let want = false;
      if (toCam.dot(R.f.n) > 0.02 && toCam.length() < MIRROR_MAX_M) { // 鏡の表側で、遠すぎない
        if (R.probe && inBox(cp, R.probe)) want = true;                // 同じ部屋にいる
        else {
          R.t -= dt;
          if (R.t <= 0) { R.t = LOS_EVERY; R.seen = sees(cp, R.pts); }
          want = R.seen;
        }
      } else R.t = 0;
      if (want) R.until = clock + HOLD_S;
      R.want = want || clock < R.until;
    }
    for (const R of reflectors) setOn(R, R.group.some((x) => x.want)); // 同じ面の組は一緒に（1 枚目が描く）
    updateNear(camera); // WP37: 近くて大きく映る鏡だけ描画先を大きく
  };
  Object.defineProperty(out, 'active', { get: () => reflectors.filter((R) => R.on).length });
  Object.defineProperty(out, 'passes', { get: () => reflectors.filter((R) => R.on && !R.shared).length }); // 実際に部屋を描き直す回数（WP31）
  // 映り込みの解像度（鏡の描画先の大きさ）: 1 = 元、0.5 = 半分（多重サンプルもやめる）。速さが足りないときの1段目
  out.setMirrorScale = (s) => {
    out.mirrorScale = s;
    for (const A of leaders) applyRes(A); // 同じ面の 2 枚目は 1 枚目の絵を使う。WP37: 近い鏡（1024）にも同じ倍率
  };
  // fn の間だけ鏡を描かない（自動露出の測り。小さい描画先に鏡まで描き直すと重いので、鏡は元のメッシュで代える）
  out.withoutMirrors = (fn) => {
    const on = reflectors.filter((R) => R.r.visible);
    for (const R of on) { R.r.visible = false; showMesh(R, true); }
    try { return fn(); } finally { for (const R of on) { R.r.visible = true; showMesh(R, false); } }
  };
  out.setLite = (lite) => {
    out.lite = lite;
    for (const m of glossMeshes) m.material = lite ? m.userData.__liteMat : m.userData.__glossMat;
    for (const { m } of items) m.material = lite ? m.userData.__origMat : m.userData.__reflMat;
    for (const R of reflectors) { setOn(R, false); R.until = -1; R.t = 0; }
  };
  out.reflectors = reflectors.map((R) => R.r.name);
  reflectorsRef = reflectors;
  out.reflectorMeshes = reflectors.map((R) => R.r); // WP35: シェーダーを先に作る相手（viewer.js）
  out.mirrorLayerMask = reflectors.reduce((a, R) => a | (1 << R.layer), 0); // WP35: 鏡に写る物の層（鏡の中は太陽の層ではないので、太陽なしのシェーダーも要る）
  return out;
  }; // R.build

  // WP35: 撮った撮影点の映り込みを、その部屋の材（ツヤの材の写し・太陽を受けない写し・床の材。userData.v2.probe が同じ物）に入れる。
  //   映り込みの絵の大きさは撮影点どうしで同じなので、入れ替えてもシェーダーは作り直さない（three は同じ形のシェーダーを探して使う）
  R.setEnv = (i, env, mats) => {
    const id = PROBES[i].id;
    for (const m of mats) if (m && m.isMeshStandardMaterial && m.userData.v2 && m.userData.v2.probe === id && m.envMap !== env) m.envMap = env;
  };
  // 映り込みの強さを 0 → 1 へなめらかに上げる（撮り終わって入れ替わる瞬間にチカッとしないように。WP35_FADE_S 秒）
  const rising = new Set();
  R.fadeIn = (i) => { rising.add(i); };
  out.tickFade = (dt) => {
    for (const i of rising) { const u = fades[i]; u.value = Math.min(1, u.value + dt / FADE_S); if (u.value >= 1) rising.delete(i); }
  };
  R.fades = fades;
  Object.defineProperty(out, 'envOf', { value: (id) => R.envs[PROBES.findIndex((P) => P.id === id)] || null }); // 確かめ用
  Object.defineProperty(out, 'fades', { get: () => Object.fromEntries(PROBES.map((P, i) => [P.id, +fades[i].value.toFixed(2)])) }); // 確かめ用（部屋ごとの映り込みの強さ）
  return R;
}
