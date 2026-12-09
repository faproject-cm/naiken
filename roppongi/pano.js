// 撮った地点で実際の360度写真に切り替える。
// 3D の床に地点の目印 → 押すと歩いて寄り、目の高さを写真のカメラ高へ下げながら 3D から写真へ溶かす。
// 写真の中でもドラッグで見回せ、ほかの地点の目印が写真の上に出る。向き(yaw/pitch)は 3D のカメラと共通。
// v2（2026-12-06）: 歩く画面では地点の印を出さない。P.showMarks=true（画面の「360度の写真」ボタン）のときだけ出して選べる。
import * as THREE from 'three';

const FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN",sans-serif';
const LABEL_HDR = 1.6; // 歩く画面で仕上げを使うときの札の明るさ（露出を掛けた後。まぶしさの閾値 1.8 未満）
const TAU = Math.PI * 2;
const sm = (t) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
const MOVE_T = 0.7, FADE_T = 0.35, FADE_AT = MOVE_T - 0.3; // 移動 0.7 秒。溶かすのは着く直前の 0.35 秒だけ（3D と写真のずれが二重に見える時間を短くする。11/12）
const PRELOAD_M = 3.0;

// 正距円筒の球。画像の中心(u=0.5)が yaw の方位、右へ行くほど時計回り。mesh.rotation.y = yaw(rad)
function makeSphere() {
  const nu = 96, nv = 48, R = 20, pos = [], uv = [], idx = [];
  for (let j = 0; j <= nv; j++) {
    const lat = (0.5 - j / nv) * Math.PI;
    for (let i = 0; i <= nu; i++) {
      const lam = (i / nu - 0.5) * TAU;
      pos.push(R * Math.cos(lat) * Math.sin(lam), R * Math.sin(lat), -R * Math.cos(lat) * Math.cos(lam));
      uv.push(i / nu, 1 - j / nv);
    }
  }
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

// 札（地点の名前・扉の名札）: WP28 で画面の上の物と同じ「透明＋白」に（3D の中ではぼかしが使えないので、ぼかしが効かないときと同じ 黒 0.42 ＋ 白 0.14）。
// 縁は白 0.62 の細い線、字は白・細め（400）・薄い影。
const LABEL_DIM = 'rgba(0,0,0,0.42)', LABEL_WHITE = 'rgba(255,255,255,0.14)', LABEL_LINE = 'rgba(255,255,255,0.62)';
function labelTexture(text, opt = {}) {
  const fs = opt.size || 44, pad = 24;
  const cv = document.createElement('canvas'), g = cv.getContext('2d');
  g.font = `400 ${fs}px ${FONT}`;
  const w = Math.ceil(g.measureText(text).width) + pad * 2, h = fs + pad;
  cv.width = w; cv.height = h;
  g.font = `400 ${fs}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  const r = h / 2, lw = 2.5;
  const pill = () => { g.beginPath(); g.moveTo(r, lw / 2); g.lineTo(w - r, lw / 2); g.arc(w - r, r, r - lw / 2, -Math.PI / 2, Math.PI / 2); g.lineTo(r, h - lw / 2); g.arc(r, r, r - lw / 2, Math.PI / 2, Math.PI * 1.5); g.closePath(); };
  pill(); g.fillStyle = opt.bg || LABEL_DIM; g.fill();
  if (!opt.bg) { g.fillStyle = LABEL_WHITE; g.fill(); }
  g.strokeStyle = LABEL_LINE; g.lineWidth = lw; g.stroke();
  g.shadowColor = 'rgba(0,0,0,0.55)'; g.shadowBlur = 6; g.shadowOffsetY = 1;
  g.fillStyle = '#fff'; g.fillText(text, w / 2, h / 2 + 2);
  const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return { tex: t, aspect: w / h };
}

// 画の仕上げ（post.js）で描くときは HDR の描画先で線形に重なるので、半透明の暗さが薄く見える（札が白くかすむ）。
// そのときだけ不透明度を 1 − (1 − a)^2.2 にして、画面に直接描くとき（sRGB で重なる）と同じ濃さに見せる（WP28）
const LABEL_LIN = { value: 0 };
const LABEL_LIN_PATCH = 'if ( v2Lin > 0.5 ) diffuseColor.a = 1.0 - pow( max( 1.0 - diffuseColor.a, 0.0 ), 2.2 );\n\t#include <opaque_fragment>';
function makeLabel(text, height, opts = {}) {
  const { tex, aspect } = labelTexture(text, opts);
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: opts.depthTest !== false, toneMapped: false });
  mat.customProgramCacheKey = () => 'v2label';
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.v2Lin = LABEL_LIN;
    sh.fragmentShader = 'uniform float v2Lin;\n' + sh.fragmentShader.replace('#include <opaque_fragment>', LABEL_LIN_PATCH);
  };
  const sp = new THREE.Sprite(mat);
  sp.scale.set(height * aspect, height, 1);
  sp.userData.base = 1;
  return sp;
}

// postOn(): 歩く画面を画の仕上げ（post.js）で描いているか（WP28: 札の白さを合わせるため）
export async function createPano({ scene, camera, renderer, walker, state, floorsAndWalls, qs, isTouch, eyeHeight, spotsUrl = './pano/spots.json', base = './pano/', postOn = () => false }) {
  let data;
  try { data = await (await fetch(spotsUrl)).json(); } catch (e) { console.warn('spots.json を読めなかった。写真の切り替えなし', e); return null; }

  const panoScene = new THREE.Scene(); // 写真の球とその上の目印（3D とは別に描いて、深さを無視して重ねる）
  const marks3d = new THREE.Group(); marks3d.name = 'spot_marks'; scene.add(marks3d);
  const loader = new THREE.TextureLoader();
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const sphereGeo = makeSphere();

  // ---- 地点 ----
  const spots = [];
  for (const s of data.spots) {
    const p = s.kind === 'door' ? s.stand_mm : s.pos_mm;
    const x = p[0] / 1000, z = p[1] / 1000;
    const fy = walker.floorAt(x, z, 0);
    if (fy === null) { console.warn('地点が床の外:', s.id, s.name); continue; }
    spots.push({ ...s, x, z, floorY: fy, camY: fy + s.cam_h_mm / 1000, yaw: (s.yaw_deg * Math.PI) / 180, tex: { s: null, big: null }, picks: [] });
  }
  const byId = new Map(spots.map((s) => [s.id, s]));
  const hdist = (a, bx, bz) => Math.hypot(a.x - bx, a.z - bz);

  // ---- 写真の読み込み ----
  function loadTex(url) {
    return new Promise((res, rej) => loader.load(url, (t) => { t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = maxAniso; res(t); }, undefined, rej));
  }
  // 生成画像（Blender を下絵に実写を参考にして作った360度）。?gen=N で候補 N、無ければ spots.json の gen_pick、どちらも無ければ実写
  const genN = Number(qs?.get?.('gen')) || 0;
  const fileOf = (s) => {
    const k = genN || s.gen_pick || 0;
    return (k && Array.isArray(s.gen) && s.gen[k - 1]) ? s.gen[k - 1] : s.file;
  };
  const getSmall = (s) => (s.tex.s ||= loadTex(`${base}${fileOf(s)}_s.jpg`));
  const getBig = (s) => (s.tex.big ||= loadTex(`${base}${fileOf(s)}.jpg`));

  // ---- 3D の目印 ----
  const ringGeo = new THREE.RingGeometry(0.17, 0.21, 48).rotateX(-Math.PI / 2);
  const discGeo = new THREE.CircleGeometry(0.42, 20).rotateX(-Math.PI / 2);
  const pickMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });
  // 歩く画面の印と札は、画の仕上げ（post.js）を使うとトーンマップと露出が掛かって灰色にくすむ（WP26 から）。
  // 白が白く見えるように、毎コマ 色 × LABEL_HDR ÷ 露出 にする（まぶしさの閾値 1.8 を超えない値。360度の写真の画面は直接描くので 1 のまま）
  const boostMats = [];
  let boostNow = 1;
  function addMarks3d(s) {
    if (s.kind === 'walk') {
      const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false }));
      ring.position.set(s.x, s.floorY + 0.012, s.z); ring.renderOrder = 3;
      const disc = new THREE.Mesh(discGeo, pickMat); disc.position.set(s.x, s.floorY + 0.014, s.z);
      const name = makeLabel(s.name, 0.13); name.position.set(s.x, s.floorY + 0.55, s.z); name.material.opacity = 0; name.renderOrder = 4;
      marks3d.add(ring, disc, name); boostMats.push(ring.material, name.material);
      s.m3 = { ring, name, picks: [disc] };
      disc.userData.spot = s;
    } else {
      const lab = makeLabel(s.name, 0.15, { size: 48 }); lab.position.set(...s.label_m); lab.renderOrder = 4; lab.material.opacity = 0.92;
      marks3d.add(lab); boostMats.push(lab.material);
      s.m3 = { name: lab, picks: [lab], door: true };
      lab.userData.spot = s;
    }
  }
  spots.forEach(addMarks3d);

  // ---- 写真の球（現在 cur / 次 next の 2 枚。写真から写真へは重ねて溶かす）----
  function makeSph() {
    const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthTest: false, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    const mesh = new THREE.Mesh(sphereGeo, mat); mesh.renderOrder = 1000; mesh.visible = false; mesh.frustumCulled = false;
    panoScene.add(mesh);
    return { mesh, mat, spot: null };
  }
  const sphA = makeSph(), sphB = makeSph();
  let cur = sphA, nxt = sphB;   // cur = いま見えている写真
  function showOn(sph, spot, tex) {
    sph.spot = spot; sph.mat.map = tex; sph.mat.needsUpdate = true;
    sph.mesh.position.set(spot.x, spot.camY, spot.z); sph.mesh.rotation.y = spot.yaw; sph.mesh.visible = true;
  }

  // ---- 見通し（壁の向こうの地点の目印は写真に出さない。11/12）----
  // 写真を撮った本当の位置（扉の地点は stand_mm でなく pos_mm）のカメラの高さから相手へ線を引き、wall_・door_・furn_ に当たれば出さない。
  // 相手は、歩ける地点なら写真の位置（カメラの高さ）、扉の地点なら名札か写真の位置のどちらかが見えればよい。
  // 窓ガラス(_pane)と、両端の地点の扉（door_node と同じ wdNN の取っ手）は遮る物に数えない。面は裏表どちらでも当てる。
  // 作り付け furn_ も遮る（背の高い収納の向こうの名札が透けて見えた。2026-12-06）。3D の線なので低いカウンターの上越しは見える。
  const blockers = floorsAndWalls.filter((o) => /^(wall_|door_|furn_)/.test(o.name) && !/_pane/.test(o.name));
  // 扉の目印: 蒲田の名前(door_FRWD2a → wd2a)なら wdNN、それ以外(六本木 door_LAV1 など)は door_node の名前そのもの（2026-12-05）
  const doorKey = (s) => { if (!s.door_node) return null; const n = s.door_node.toLowerCase(), m = n.match(/wd\d+[a-z]?/); return m ? m[0] : n; };
  for (const s of spots) {
    const x = s.pos_mm[0] / 1000, z = s.pos_mm[1] / 1000, fy = walker.floorAt(x, z, 0);
    s.eye = new THREE.Vector3(x, (fy ?? s.floorY) + s.cam_h_mm / 1000, z);
  }
  const rcSee = new THREE.Raycaster();
  const sidesOf = (o) => (Array.isArray(o.material) ? o.material.map((m) => m.side) : o.material.side);
  const setSides = (o, v) => { if (Array.isArray(o.material)) o.material.forEach((m, i) => { m.side = Array.isArray(v) ? v[i] : v; }); else o.material.side = v; };
  function clearLine(from, to, skip) {
    const dir = to.clone().sub(from), len = dir.length(); if (len < 0.1) return true;
    rcSee.set(from, dir.divideScalar(len)); rcSee.far = len - 0.05;
    const list = blockers.filter((o) => !o.name.startsWith('door_') || !skip.some((k) => k && o.name.toLowerCase().includes(k)));
    const keep = list.map(sidesOf); list.forEach((o) => setSides(o, THREE.DoubleSide));
    const hit = rcSee.intersectObjects(list, false).length > 0;
    list.forEach((o, i) => setSides(o, keep[i]));
    return !hit;
  }
  function canSee(at, s) {
    const skip = [doorKey(at), doorKey(s)];
    if (s.kind === 'door') return clearLine(at.eye, new THREE.Vector3(...s.label_m), skip) || clearLine(at.eye, s.eye, skip);
    return clearLine(at.eye, s.eye, skip);
  }

  // ---- 写真の上の目印（ほかの地点の方向）----
  const panoMarks = new THREE.Group(); panoScene.add(panoMarks);
  const panoPicks = [];
  function clearPanoMarks() {
    for (const c of [...panoMarks.children]) { panoMarks.remove(c); if (c.material && c.material.map) c.material.map.dispose(); if (c.material) c.material.dispose(); }
    panoPicks.length = 0;
  }
  function buildPanoMarks(at) {
    clearPanoMarks();
    const o = at.eye; // 向きと距離は写真を撮った位置から測り、置くのは球の中心（at.x, at.z）のまわり
    for (const s of spots) {
      if (s === at) continue;
      // 向く先: 歩ける地点は床の目印、扉は名札の位置
      const tx = s.kind === 'door' ? s.label_m[0] : s.x, tz = s.kind === 'door' ? s.label_m[2] : s.z;
      const dx = tx - o.x, dz = tz - o.z, d = Math.hypot(dx, dz); if (d < 0.35) continue;
      if (!canSee(at, s)) continue;
      const D = Math.max(1.2, Math.min(d, 3.0));
      const px = at.x + (dx / d) * D, pz = at.z + (dz / d) * D;
      if (s.kind === 'walk') {
        const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false, toneMapped: false }));
        ring.position.set(px, at.floorY + 0.02, pz); ring.renderOrder = 1001; ring.userData.base = 0.55;
        const disc = new THREE.Mesh(discGeo, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthTest: false, depthWrite: false }));
        disc.position.set(px, at.floorY + 0.03, pz); disc.userData.spot = s; disc.userData.base = 0;
        const nm = makeLabel(s.name, 0.15, { depthTest: false }); nm.position.set(px, at.floorY + 0.5, pz); nm.renderOrder = 1002; nm.material.opacity = 0.9; nm.userData.base = 0.9; nm.userData.spot = s;
        panoMarks.add(ring, disc, nm); panoPicks.push(disc, nm);
      } else {
        const nm = makeLabel(s.name, 0.17, { depthTest: false, size: 48 }); nm.position.set(px, at.floorY + 1.2, pz); nm.renderOrder = 1002; nm.material.opacity = 0.9; nm.userData.base = 0.9; nm.userData.spot = s;
        panoMarks.add(nm); panoPicks.push(nm);
      }
    }
  }

  // ---- 状態 ----
  const P = {
    mode: '3d',        // '3d' | 'wait' | 'move'(3D→写真/写真→写真) | 'pano' | 'back'(写真→3D)
    peek: false,       // ?debug の P キー: 写真を 50% で 3D に重ねて止める
    showMarks: false,  // v2（2026-12-06）: 歩く画面の地点の印（床の丸・扉の名札）。「360度の写真」ボタンを押したときだけ true
    spots, byId, current: null,
    canSee: (a, b) => canSee(a, b), // 確かめる用: P.canSee(byId.get(412), byId.get(413))
    get opaque() { return !this.peek && cur.mat.opacity > 0.999 && (this.mode === 'pano' || (this.mode === 'move' && T && T.fromPano)); },
    get active() { return this.mode !== '3d'; },
  };
  let T = null; // 動いている遷移
  const backBtn = document.getElementById('back');
  const setBack = (v) => { if (backBtn) backBtn.style.display = v ? 'block' : 'none'; };
  if (backBtn) backBtn.addEventListener('click', () => P.back());

  function releaseBig(sph) { // 見終わった大きい写真はメモリから外す（小さい方は残す）
    const s = sph.spot; if (!s || !s.tex.big) return;
    const p = s.tex.big; s.tex.big = null; p.then((t) => t.dispose());
  }

  // spot へ。fromPano なら写真から写真へ
  P.goTo = async function (spot, { instant = false, opacity = 1 } = {}) {
    if (!spot || P.mode === 'wait' || P.mode === 'move' || P.mode === 'back') return;
    if (spot === P.current && P.mode === 'pano') return;
    const prev = P.mode;
    P.mode = 'wait';
    let small;
    try { small = await getSmall(spot); } catch (e) { console.warn('写真を読めなかった', spot.file, e); P.mode = prev; return; }
    showOn(nxt, spot, small); nxt.mat.opacity = 0;
    buildPanoMarks(spot);
    panoMarks.visible = false;
    state.target = null; state.vel.set(0, 0);
    getBig(spot).then((t) => {
      const sph = [cur, nxt].find((x) => x.spot === spot && x.mesh.visible);
      if (sph) { sph.mat.map = t; sph.mat.needsUpdate = true; } else { spot.tex.big = null; t.dispose(); }
    }).catch(() => console.warn('大きい写真を読めなかった', spot.file));
    T = { t: instant ? 99 : 0, spot, x0: walker.pos.x, z0: walker.pos.z, eye0: state.eye, fromPano: prev === 'pano', opacity };
    P.mode = 'move'; setBack(false);
    P.current = spot;
  };

  P.back = function (instant = false) {
    if (P.mode !== 'pano' || !P.current) return;
    const s = P.current;
    T = { t: instant ? 99 : 0, spot: s, eye0: state.eye, op0: cur.mat.opacity };
    P.mode = 'back'; setBack(false); panoMarks.visible = false;
  };

  // ?debug: P キー
  P.togglePeek = function () {
    if (P.mode === '3d') {
      let best = null, bd = 1e9;
      for (const s of spots) { const d = hdist(s, walker.pos.x, walker.pos.z); if (d < bd) { bd = d; best = s; } }
      if (best && bd < 3) { P.peek = true; P.goTo(best, { instant: true, opacity: 0.5 }); }
    } else if (P.mode === 'pano') {
      P.peek = !P.peek;
      cur.mat.opacity = P.peek ? 0.5 : 1;
    }
  };

  // ---- 毎フレーム ----
  function nearFactor(d) { return Math.max(0, Math.min(1, 1 - (d - 0.8) / 2.7)); }
  let preT = 0;
  P.update = function (dt) {
    // 近づいたら小さい写真を先読み。WP33: 「360度の写真」ボタンで印を出しているとき・写真を見ているときだけ（起動時・ふつうに歩く間は読まない）
    preT -= dt;
    if (preT <= 0 && (P.showMarks || P.mode !== '3d')) {
      preT = 0.4;
      const ax = P.mode === 'pano' || P.mode === 'move' ? P.current.x : walker.pos.x, az = P.mode === 'pano' || P.mode === 'move' ? P.current.z : walker.pos.z;
      for (const s of spots) if (!s.tex.s && hdist(s, ax, az) <= PRELOAD_M) getSmall(s).catch(() => {});
    }
    // 3D の目印: 近づくと少し明るく（v2: 印を出すのは showMarks のときだけ）
    marks3d.visible = P.showMarks && !P.opaque;
    const boost = marks3d.visible && P.mode === '3d' && postOn() ? LABEL_HDR / Math.max(0.05, renderer.toneMappingExposure) : 1;
    if (Math.abs(boost - boostNow) > 1e-3) { boostNow = boost; for (const m of boostMats) m.color.setScalar(boost); }
    LABEL_LIN.value = P.mode === '3d' && postOn() ? 1 : 0; // 360度の写真の画面は直接描く（sRGB で重なる）ので 0
    if (marks3d.visible) {
      const cx = walker.pos.x, cz = walker.pos.z;
      for (const s of spots) {
        const m = s.m3; if (!m) continue;
        if (m.ring) {
          const k = nearFactor(hdist(s, cx, cz));
          m.ring.material.opacity = 0.3 + 0.5 * k; m.ring.scale.setScalar(1 + 0.3 * k);
          m.name.material.opacity = k > 0.15 ? Math.min(0.9, k) : 0;
        }
      }
    }
    if (P.mode === 'move' && T) {
      T.t += dt;
      const t = sm(T.t / MOVE_T), f = sm((T.t - FADE_AT) / FADE_T), s = T.spot;
      walker.pos.x = T.x0 + (s.x - T.x0) * t; walker.pos.z = T.z0 + (s.z - T.z0) * t;
      const fy = walker.floorAt(walker.pos.x, walker.pos.z, walker.pos.y); if (fy !== null) walker.pos.y = fy;
      state.eye = T.eye0 + (s.camY - s.floorY - T.eye0) * t;
      nxt.mat.opacity = f * T.opacity;
      if (T.t >= MOVE_T + 1e-6 && T.t >= FADE_AT + FADE_T) {
        walker.pos.set(s.x, s.floorY, s.z); state.eye = s.cam_h_mm / 1000; state.dispY = s.floorY;
        // 入れ替え
        if (T.fromPano) releaseBig(cur);
        cur.mesh.visible = false; cur.mat.opacity = 0; cur.mat.map = null; cur.mat.needsUpdate = true;
        [cur, nxt] = [nxt, cur];
        cur.mat.opacity = T.opacity;
        panoMarks.visible = true; P.mode = 'pano'; T = null; setBack(true);
      }
    } else if (P.mode === 'back' && T) {
      T.t += dt;
      const t = sm(T.t / MOVE_T), f = sm(T.t / FADE_T), s = T.spot;
      state.eye = T.eye0 + (eyeHeight - T.eye0) * t;
      cur.mat.opacity = T.op0 * (1 - f);
      if (T.t >= MOVE_T) {
        state.eye = eyeHeight; releaseBig(cur);
        cur.mesh.visible = false; cur.mat.opacity = 0; cur.mat.map = null; cur.mat.needsUpdate = true;
        P.mode = '3d'; P.peek = false; P.current = null; T = null; setBack(false);
      }
    }
    if (panoMarks.visible) for (const c of panoMarks.children) if (c.material && c.userData.base !== undefined) c.material.opacity = c.userData.base * Math.max(cur.mat.opacity, 0.0) ;
  };

  // ---- 描画（3D → 写真の順。写真は深さを無視して上に重ねる）----
  P.render = function () {
    renderer.autoClear = false;
    renderer.clear();
    if (!P.opaque) renderer.render(scene, camera);
    if (P.mode !== '3d') { renderer.clearDepth(); renderer.render(panoScene, camera); }
  };

  // ---- 押した所の判定。当たったら true ----
  const rc = new THREE.Raycaster();
  P.pick = function (cx, cy) {
    if (P.mode === 'wait' || P.mode === 'move' || P.mode === 'back') return true; // 動いている間は何も受けない
    const ndc = new THREE.Vector2((cx / innerWidth) * 2 - 1, -(cy / innerHeight) * 2 + 1);
    camera.updateMatrixWorld(); rc.setFromCamera(ndc, camera); rc.far = 40;
    let list, wallD = Infinity;
    if (P.mode === 'pano') { list = panoPicks; }
    else if (!P.showMarks) return false; // v2: 印を出していない歩く画面では地点を選ばない
    else {
      list = spots.flatMap((s) => (s.m3 ? s.m3.picks : []));
      const w = rc.intersectObjects(floorsAndWalls, false);
      // 床の円盤は床の上なので、壁より手前のものだけ。床自体は円盤より手前に来ないよう少し余裕を見る
      const wl = w.filter((h) => !walker.floors.includes(h.object));
      if (wl.length) wallD = wl[0].distance;
    }
    const hits = rc.intersectObjects(list, false);
    for (const h of hits) {
      if (h.distance > wallD) continue;
      const spot = h.object.userData.spot; if (!spot) continue;
      if (P.mode === 'pano' && spot === P.current) continue;
      P.goTo(spot);
      return true;
    }
    return false;
  };

  // 写真の中: 地点の位置へ 3D の体を合わせ続ける（写真表示中に 3D へ戻るとそこから歩き出す）
  P.dispose = () => { clearPanoMarks(); };
  setBack(false);
  P.nearest = (x, z) => spots.reduce((a, s) => (!a || hdist(s, x, z) < hdist(a, x, z) ? s : a), null);
  if (qs.has('debug')) console.log('地点', spots.map((s) => `${s.id}:${s.name}`).join(' '));
  return P;
}
