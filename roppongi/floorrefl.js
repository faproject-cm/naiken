// WP30（2026-12-06）: 床の平面の映り込み。実写の床は窓・扉・日だまりがくっきり映るほど光っているが、箱に合わせた映り込み（reflect.js の撮影点）は
// ぼやけて床全体に薄く白いベールがかかったように見えた（映り込みの中身が部屋の箱に貼った絵なので、扉や家具の位置が合わず、ぼかすと平均の明るさになる）。
//   ・毎コマ、今の床の高さ（歩く人の足元）で折り返したカメラで部屋を描く（three の Reflector と同じ式。床より下は斜めの近い面で切る）。
//     解像度は画面の scale 倍（既定 0.5）。鏡（Reflector）は描かない（reflect.js の withoutMirrors）。床の材そのものは隠す。
//   ・ツヤの床の材（materials.json の名前が match に合う物。既定 floor_・tile_entry）の映り込み（envMap の分）を、この絵に置き換える
//     （materials_v2.js の planarUniforms。同じ高さの床なら隣の部屋の床にも正しく映る。高さの違う床・絵の外は今までの映り込み）。
//     強さ・Fresnel は今の映り込みと同じ（three の IBL の式）。粗さでぼかす（blur）。板の凹凸で少しゆがめる（warp）。
//   ・窓の外の景色の板など env_emit のある材は、この絵を描く間だけ明るくする（撮影点で撮る間と同じ。窓が床にはっきり映る）。
//   ・速さ: 半分の解像度で部屋をもう1回描く分（このMacで 1〜3ms）。自動で軽くする①で解像度を半分、③で切る（viewer.js）。
//     WP31: 描く物を今いる部屋の箱（config.json の reflect.probes）を 1.5m 広げた箱にかかる物だけにする（部屋ごとの層 10〜。鏡と同じやり方。描く回数を減らす）。
//     太陽（DirectionalLight）もその層に入れる（入れないと太陽なしのシェーダーを別に作ってしまう）。
// config.json の floor_reflect: { on, scale, match, mix, blur, warp, r0, r1, far, stretch, dist }（無い・on: false なら使わない）。WP35: stretch（縦＝見る向きのぼけの倍率）・dist（映る物までの距離でぼけを変える）
// WP42（12/08）: 開口ごしに床に出た青白い四角を直す。折り返すと隣の部屋の天井（今いる部屋の層に無い＝描いていない）の向こうが見え、
//   そこに窓の外の景色（outside3d。全部の層に入っている奥の箱・建物の板）の空がそのまま映っていた（背景の色 0x2a2622 は暗いので lo で消えていた）。
//   ・この絵を描く間は背景を外し、透明（alpha 0）で消す。描いた所 = alpha 1、何も無い所 = alpha 0（床のシェーダーが今までの映り込みに戻す。materials_v2.js）
//   ・窓の外の景色は窓のガラス（_pane）ごしに見える所だけに描く（ガラスがステンシルに 1 を書き、景色はその後で 1 の所だけ描く）。
//     景色 = outside3d の物と ?outside=flat の景色の板（deco_outside_*）。景色だけの層 OUT_LAYER に入れ、2 回目の描画でその層だけを描く。
//     描く物と回数は今までと同じ（景色を後ろに回すだけ。OUTSIDE_VIA_PANES = false で今までどおり全部に描く）
// WP52（2026-12-09）: 歩く場所で床の映り込みが変わる・急に消えるのを直す（依頼者 12/09 14:18「廊下は床に廊下がくっきり映るのに、リビング側に入ると消えて明るい点だけ」）。
//   ・暗い物を消すしきい値（lo〜hi）は「露出を掛けた後の明るさ」で見ていたので、自動露出が高い廊下（約 2.1）では壁まで映り、低い LD（約 0.7）では窓・日だまりだけになっていた。
//     → 露出は決まった値 exp_ref（config.json の floor_reflect.exp_ref）で掛ける（どこでも同じ物が同じ強さで映る）。0 なら今までどおり今の露出。
//   ・描く物を「今いる部屋の箱」の層だけにしていたので、扉をまたぐ瞬間（部屋 6 → なし → 0）に映る中身が入れ替わって跳ねた。
//     → rooms: 'all'（既定）なら全部の部屋の物を描く。'near' なら、足元から near_m 以内の部屋の層を全部足す（境の前後で両方の部屋が映る）。'room' で今までどおり。
//   ・カーペット（平面の映り込みの床でない所）に立つと平面の映り込みを切っていたので、洋室・主寝室に入った瞬間に廊下の床の映り込みが消えた。
//     → keep（既定 true）なら、最後に立った映り込みの床の高さのまま続ける（高さが 0.15m 以上違う所だけ切る）。
import * as THREE from 'three';
import { patchGloss, planarUniforms } from './materials_v2.js';

const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

const ROOM_LAYER0 = 10, ROOM_MARGIN_M = 1.5;
// WP33: 平面の映り込みを使う床は、今いる部屋の箱を USE_MARGIN_M だけ広げた範囲だけ（描く物の範囲 ROOM_MARGIN_M より内側。外の床は撮影点の映り込み）
const USE_MARGIN_M = 0.6;
const OUTSIDE_VIA_PANES = true; // WP42: 窓の外の景色は窓のガラスごしの所だけ（上の説明）
const OUT_LAYER = 31; // WP42: 窓の外の景色だけの層（2 回目に描く物。鏡は層 1〜、部屋は 10〜30）
const ST_KEYS = ['stencilWrite', 'stencilRef', 'stencilFunc', 'stencilFail', 'stencilZFail', 'stencilZPass', 'stencilFuncMask', 'stencilWriteMask'];
const PANE_ST = { stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp, stencilZPass: THREE.ReplaceStencilOp, stencilFuncMask: 0xff, stencilWriteMask: 0xff };
const OUT_ST = { stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc, stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp, stencilZPass: THREE.KeepStencilOp, stencilFuncMask: 0xff, stencilWriteMask: 0 };
export function setupFloorReflection({ renderer, scene, room, walker, refl = null, cfg = {}, rooms = [] }) {
  const st = {
    scale: num(cfg.scale, 0.5), mix: num(cfg.mix, 1), blur: num(cfg.blur, 0.08), warp: num(cfg.warp, 0.04), r0: num(cfg.r0, 0.15), r1: num(cfg.r1, 0.4),
    far: num(cfg.far, 15), lo: num(cfg.lo, 0), hi: num(cfg.hi, 0), enabled: true, active: false, floors: 0, materials: 0,
    stretch: num(cfg.stretch, 1), dist: num(cfg.dist, 0), // WP35 D: 縦（見る向き）のぼけの倍率・映る物までの距離でぼけを変える（0〜1）
    hole: num(cfg.hole, planarUniforms.v2PlanarHole.value), // WP42: 穴の所の戻し先（今までの映り込みを読む粗さ。< 0 で映り込みなし）
    fill: num(cfg.fill, planarUniforms.v2PlanarFill.value), // WP42e: 穴を埋めるミップの段（0 で埋めない）
    out: num(cfg.out, planarUniforms.v2PlanarOut.value), // WP42c: 範囲の外の床（0 = 今までの映り込み・0〜1 = その粗さでぼかす・2 = 平面の映り込み）
    expRef: num(cfg.exp_ref, 0), rooms: ['all', 'near', 'room'].includes(cfg.rooms) ? cfg.rooms : 'all', nearM: num(cfg.near_m, 1.5), keep: cfg.keep !== false, lastY: null, // WP52
  };
  const re = new RegExp(cfg.match || '^(floor_|tile_entry)');
  const U = planarUniforms;
  U.v2PlanarMix.value = st.mix; U.v2PlanarBlur.value = st.blur; U.v2PlanarWarp.value = st.warp; U.v2PlanarR0.value = st.r0; U.v2PlanarR1.value = st.r1;
  U.v2PlanarLo.value = st.lo; U.v2PlanarHi.value = st.hi; U.v2PlanarStretch.value = st.stretch; U.v2PlanarDist.value = st.dist; U.v2PlanarHole.value = st.hole; U.v2PlanarOut.value = st.out; U.v2PlanarFill.value = st.fill;
  // ツヤの床の材（箱に合わせた映り込みのある写し）に平面の映り込みを入れる。床のメッシュとその箱（足元の判定用）
  const mats = new Set(), meshes = [], boxes = [], boost = new Map();
  room.updateWorldMatrix(true, true);
  room.traverse((o) => {
    if (!o.isMesh) return;
    let hit = false;
    for (const m of [].concat(o.material)) {
      if (!m) continue;
      if (m.isMeshStandardMaterial && m.userData.v2box && re.test(m.name || '')) { mats.add(m); hit = true; }
      const ee = m.userData && m.userData.v2 && Number(m.userData.v2.envEmit);
      if (ee > 0 && ee !== 1 && !boost.has(m)) boost.set(m, ee);
    }
    if (hit) { meshes.push(o); boxes.push(new THREE.Box3().setFromObject(o)); }
  });
  for (const m of mats) { patchGloss(m, m.userData.v2box, { sun: m.userData.v2sun !== false, planar: true }); m.needsUpdate = true; }
  // WP42: 窓のガラス（materials_v2.js の kind 'glass'・pane）の材と、窓の外の景色のメッシュ・材
  //   景色 = outside3d.js の印（outside3d）の材か、自分・親の名前が deco_outside で始まる物（outside3d の group・?outside=flat の景色の板 deco_outside_W/N/S/E）
  const paneMats = new Set(), outs = [], outMats = new Set();
  const outName = (o) => { for (let x = o; x; x = x.parent) if (/^deco_outside/i.test((x.userData && x.userData.name) || x.name || '')) return true; return false; };
  room.traverse((o) => {
    if (!o.isMesh) return;
    let out = outName(o);
    for (const m of [].concat(o.material)) {
      const v = m && m.userData && m.userData.v2;
      if (v && v.kind === 'glass' && v.pane) paneMats.add(m);
      if (v && v.outside3d) out = true;
    }
    if (out) { outs.push(o); for (const m of [].concat(o.material)) if (m) outMats.add(m); }
  });
  const masked = OUTSIDE_VIA_PANES && paneMats.size > 0 && outs.length > 0;
  // 景色だけの層（2 回目に描く物）。光にも入れる（入れないと 2 回目で光の数が変わり、次の主の描画でツヤの材のシェーダーを引き直す）
  if (masked) { for (const o of outs) o.layers.enable(OUT_LAYER); scene.traverse((o) => { if (o.isLight) o.layers.enable(OUT_LAYER); }); }
  // 部屋ごとの層（WP31）: 部屋の箱を広げた箱にかかるメッシュにその部屋の層を足す。太陽にも足す（WP42: 層 31 は景色に使うので部屋は 21 まで）
  const roomBoxes = (rooms || []).filter((r) => r && r.box_min_m && r.box_max_m).slice(0, OUT_LAYER - ROOM_LAYER0)
    .map((r) => new THREE.Box3(new THREE.Vector3(...r.box_min_m), new THREE.Vector3(...r.box_max_m)));
  if (roomBoxes.length) {
    const wide = roomBoxes.map((b) => b.clone().expandByVector(new THREE.Vector3(ROOM_MARGIN_M, 0.5, ROOM_MARGIN_M))), mb = new THREE.Box3();
    // どの部屋の箱にもかからない物（窓の外の景色など）と env_emit の材の物は、全部の部屋の層に入れる（窓の映り込みを消さない）
    const all = (o) => roomBoxes.forEach((x, i) => o.layers.enable(ROOM_LAYER0 + i));
    room.traverse((o) => {
      if (!o.isMesh) return;
      mb.setFromObject(o);
      let n = 0;
      wide.forEach((b, i) => { if (b.intersectsBox(mb)) { o.layers.enable(ROOM_LAYER0 + i); n++; } });
      if (!n || [].concat(o.material).some((m) => m && boost.has(m))) all(o);
    });
    scene.traverse((o) => { if (o.isLight) all(o); });
  }
  const roomAt = (x, y, z) => { for (let i = 0; i < roomBoxes.length; i++) { const b = roomBoxes[i]; if (x >= b.min.x && x <= b.max.x && z >= b.min.z && z <= b.max.z) return i; } return -1; };
  st.floors = meshes.length; st.materials = mats.size;
  st.panes = paneMats.size; st.outside = outs.length; st.outsideViaPanes = masked; // WP42（確かめ用）
  const size = new THREE.Vector2();
  // WP35 D: ミップ付き（床の映り込みをぼかすとき、ぼけの大きさに合った段を読む。materials_v2.js の PLANAR_CODE。blur 0 なら段 0 だけを読む）
  // WP42: ステンシル付き（窓の外の景色を窓のガラスごしの所だけに描く）
  const rt = new THREE.WebGLRenderTarget(16, 16, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, stencilBuffer: masked });
  rt.texture.name = 'v2_floor_reflect';
  U.tPlanar.value = rt.texture;
  const vcam = new THREE.PerspectiveCamera();
  const normal = new THREE.Vector3(0, 1, 0), P = new THREE.Vector3(), C = new THREE.Vector3(), view = new THREE.Vector3(), look = new THREE.Vector3(), target = new THREE.Vector3();
  const rot = new THREE.Matrix4(), plane = new THREE.Plane(), clip = new THREE.Vector4(), q = new THREE.Vector4();
  const bias = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
  const keep = new Map();
  // WP42: 材のステンシルの設定を入れる（st）・元に戻す（null）
  const prevColor = new THREE.Color(), stKeep = new Map();
  function setStencil(set, s) {
    for (const m of set) {
      if (s) { if (!stKeep.has(m)) stKeep.set(m, ST_KEYS.map((k) => m[k])); for (const k of ST_KEYS) m[k] = s[k]; }
      else if (stKeep.has(m)) { const v = stKeep.get(m); ST_KEYS.forEach((k, i) => { m[k] = v[i]; }); stKeep.delete(m); }
    }
  }
  function resize() {
    renderer.getDrawingBufferSize(size);
    const w = Math.max(16, Math.round(size.x * st.scale)), h = Math.max(16, Math.round(size.y * st.scale));
    if (rt.width !== w || rt.height !== h) rt.setSize(w, h);
  }
  // 足元が平面の映り込みを使う床か（床の箱の中で、高さが足元と同じ）
  function floorUnder(x, y, z) {
    for (const b of boxes) if (x >= b.min.x && x <= b.max.x && z >= b.min.z && z <= b.max.z && Math.abs(b.max.y - y) < 0.05) return true;
    return false;
  }
  function off() { st.active = false; U.v2PlanarOn.value = 0; }
  // 毎コマ（描く前）: 折り返したカメラで描き、床の材が使う行列と高さを入れる
  function update(camera) {
    if (!st.enabled || !meshes.length) return off();
    let y = walker.pos.y;
    camera.updateMatrixWorld();
    C.setFromMatrixPosition(camera.matrixWorld);
    if (!floorUnder(walker.pos.x, y, walker.pos.z)) { // WP52: カーペットの上でも、最後に立った映り込みの床の高さで続ける（keep）
      if (!st.keep || st.lastY === null || Math.abs(y - st.lastY) > 0.15) return off();
      y = st.lastY;
    } else st.lastY = y;
    if (C.y < y + 0.05) return off();
    resize();
    // three の Reflector と同じ: 床の面で折り返したカメラ
    P.set(C.x, y, C.z);
    view.subVectors(P, C).reflect(normal).negate().add(P);
    rot.extractRotation(camera.matrixWorld);
    look.set(0, 0, -1).applyMatrix4(rot).add(C);
    target.subVectors(P, look).reflect(normal).negate().add(P);
    vcam.position.copy(view);
    vcam.up.set(0, 1, 0).applyMatrix4(rot).reflect(normal);
    vcam.lookAt(target);
    vcam.near = camera.near; vcam.far = Math.min(camera.far, st.far);
    const ri = roomAt(walker.pos.x, y, walker.pos.z);
    if (st.rooms === 'all') vcam.layers.set(0); // WP52: 全部の物（部屋をまたいでも映る中身が変わらない）
    else if (st.rooms === 'near' && roomBoxes.length) { // WP52: 足元から nearM 以内の部屋の層を全部
      let mask = 0; const px = walker.pos.x, pz = walker.pos.z, e = st.nearM;
      roomBoxes.forEach((b, i) => { if (px >= b.min.x - e && px <= b.max.x + e && pz >= b.min.z - e && pz <= b.max.z + e) mask |= 1 << (ROOM_LAYER0 + i); });
      if (mask) vcam.layers.mask = mask; else vcam.layers.set(0);
    } else if (ri >= 0) vcam.layers.set(ROOM_LAYER0 + ri); else vcam.layers.set(0);
    st.room = ri;
    if (ri >= 0) { const b = roomBoxes[ri]; U.v2PlanarBox.value.set(b.min.x - USE_MARGIN_M, b.min.z - USE_MARGIN_M, b.max.x + USE_MARGIN_M, b.max.z + USE_MARGIN_M); }
    else U.v2PlanarBox.value.set(-1e5, -1e5, 1e5, 1e5);
    vcam.updateMatrixWorld();
    vcam.projectionMatrix.copy(camera.projectionMatrix);
    U.v2PlanarMat.value.copy(bias).multiply(vcam.projectionMatrix).multiply(vcam.matrixWorldInverse);
    // 床より下を切る（斜めの近い面）
    plane.setFromNormalAndCoplanarPoint(normal, P).applyMatrix4(vcam.matrixWorldInverse);
    clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    const e = vcam.projectionMatrix.elements;
    q.set((Math.sign(clip.x) + e[8]) / e[0], (Math.sign(clip.y) + e[9]) / e[5], -1, (1 + e[10]) / e[14]);
    clip.multiplyScalar(2 / clip.dot(q));
    e[2] = clip.x; e[6] = clip.y; e[10] = clip.z + 1 - 0.003; e[14] = clip.w;
    vcam.projectionMatrixInverse.copy(vcam.projectionMatrix).invert();
    // 描く: 床の材を隠し、env_emit の材を明るくし、鏡は描かない
    for (const m of meshes) m.visible = false;
    for (const [m, k] of boost) { keep.set(m, [m.color ? m.color.clone() : null, m.emissive ? m.emissive.clone() : null]); if (m.color) m.color.multiplyScalar(k); if (m.emissive) m.emissive.multiplyScalar(k); }
    const prevT = renderer.getRenderTarget(), prevAuto = renderer.shadowMap.autoUpdate, prevNeeds = renderer.shadowMap.needsUpdate;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = false; // WP35: 影の地図はここで作らない（このカメラは今いる部屋の層しか見ないので、影を落とす物がその部屋のまわりだけになる）。次の主の描画で全部の物で作る
    // WP42: 背景を外して透明（alpha 0）で消す（何も描かない所を床のシェーダーが今までの映り込みに戻せるように）
    const prevBg = scene.background, prevAlpha = renderer.getClearAlpha(), prevAutoClear = renderer.autoClear;
    renderer.getClearColor(prevColor);
    scene.background = null; renderer.setClearColor(0x000000, 0);
    // WP42: 1 回目は景色を隠し、窓のガラスがステンシルに 1 を書く。2 回目に景色の層（OUT_LAYER）だけを、ステンシルが 1 の所に描く（深さは 1 回目のまま）
    const outVis = masked ? outs.map((o) => o.visible) : null, layerKeep = vcam.layers.mask;
    if (masked) { for (const o of outs) o.visible = false; setStencil(paneMats, PANE_ST); rt.texture.generateMipmaps = false; }
    const draw = () => {
      renderer.setRenderTarget(rt); renderer.clear(); renderer.render(scene, vcam);
      if (!masked) return;
      outs.forEach((o, i) => { o.visible = outVis[i]; });
      setStencil(paneMats, null); setStencil(outMats, OUT_ST);
      rt.texture.generateMipmaps = true; renderer.autoClear = false;
      vcam.layers.set(OUT_LAYER);
      renderer.render(scene, vcam);
    };
    try { if (refl && refl.withoutMirrors) refl.withoutMirrors(draw); else draw(); } finally {
      renderer.setRenderTarget(prevT); renderer.shadowMap.autoUpdate = prevAuto; renderer.shadowMap.needsUpdate = prevNeeds;
      scene.background = prevBg; renderer.setClearColor(prevColor, prevAlpha); renderer.autoClear = prevAutoClear;
      vcam.layers.mask = layerKeep;
      if (masked) { outs.forEach((o, i) => { o.visible = outVis[i]; }); setStencil(paneMats, null); setStencil(outMats, null); rt.texture.generateMipmaps = true; }
      for (const m of meshes) m.visible = true;
      for (const [m, [c, em]] of keep) { if (c) m.color.copy(c); if (em) m.emissive.copy(em); }
      keep.clear();
    }
    U.v2PlanarY.value = y; U.v2PlanarOn.value = 1; U.v2PlanarExp.value = st.expRef > 0 ? st.expRef : renderer.toneMappingExposure; st.active = true; // WP52: しきい値の露出は決まった値（exp_ref）
  }
  return {
    state: st, update, rt,
    setScale(s) { st.scale = s; resize(); },
    setEnabled(on) { st.enabled = !!on; if (!on) off(); },
    pause: off, // このコマは使わない（写真を見ている間など）
    set(v = {}) { for (const [k, u] of [['mix', 'v2PlanarMix'], ['blur', 'v2PlanarBlur'], ['warp', 'v2PlanarWarp'], ['r0', 'v2PlanarR0'], ['r1', 'v2PlanarR1'], ['lo', 'v2PlanarLo'], ['hi', 'v2PlanarHi'], ['stretch', 'v2PlanarStretch'], ['dist', 'v2PlanarDist'], ['hole', 'v2PlanarHole'], ['out', 'v2PlanarOut'], ['fill', 'v2PlanarFill']]) if (Number.isFinite(Number(v[k]))) { st[k] = Number(v[k]); U[u].value = st[k]; } },
  };
}
