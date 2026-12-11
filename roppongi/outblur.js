// WP61（2026-12-10）: 窓の外を画面の上でぼかす（写真の背景ボケのように、建物の輪郭ごと柔らかく）。
//   毎コマ、本番の画面を描く直前に:
//     1) 外の遠い物だけ（outside3d の setPass('far')。建物・木・地面・空のパノラマ）を、同じカメラで別の描画先（HalfFloat・画面の res 倍）に描く
//     2) dual Kawase（縮めながら 5 点・広げながら 8 点で読む）でぼかす。いちばん小さい段の縦が coarse_px 画素くらいになるまで縮める（画面の縦に対する割合でそろう）
//     3) ぼかした絵を scene.background に入れて本番を描く（外は setPass('near')＝家の窓のすぐ外の物だけくっきり描く）。家の窓ガラス・開口から後ろのぼけた外が見える
//   描いた後は scene.background と外の描き方を元に戻す（床の映り込み・撮影点・鏡は今までどおり 'all'）。
//   重みの和は 1 なので、外の平均の明るさはぼかし無しと同じ（白を混ぜない）。同じカメラ・同じコマで描くので、歩く・見回す間も窓の枠とずれない。
//   config.json の outside3d.screen_blur = { on, res（既定 0.5）, coarse_px（既定 60。小さいほど強くぼける。依頼者「周りの建物が見えないくらい」で 12）, near_m, house_rect }。?outblur=0 でしない、?outblur=<px> で coarse_px を変える。
import * as THREE from 'three';

const VS = `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
// 縮める: 真ん中 4 ＋ 斜め 4 点（半画素ずらし）
const DOWN = `uniform sampler2D tSrc; uniform vec2 uHalf; uniform float uEnc; varying vec2 vUv;
vec4 rd(vec2 u) { vec4 c = texture2D(tSrc, u); return uEnc > 0.5 ? sqrt(max(c, 0.0)) : c; }
void main() {
  vec4 s = rd(vUv) * 4.0;
  s += rd(vUv - uHalf); s += rd(vUv + uHalf);
  s += rd(vUv + vec2(uHalf.x, -uHalf.y)); s += rd(vUv - vec2(uHalf.x, -uHalf.y));
  gl_FragColor = s / 8.0;
}`;
// 広げる: 縦横 4 点（1 画素）＋ 斜め 4 点（半画素・重み 2）
const UP = `uniform sampler2D tSrc; uniform vec2 uHalf; uniform float uDec; varying vec2 vUv;
void main() {
  vec4 s = texture2D(tSrc, vUv + vec2(-uHalf.x * 2.0, 0.0));
  s += texture2D(tSrc, vUv + vec2(-uHalf.x, uHalf.y)) * 2.0;
  s += texture2D(tSrc, vUv + vec2(0.0, uHalf.y * 2.0));
  s += texture2D(tSrc, vUv + vec2(uHalf.x, uHalf.y)) * 2.0;
  s += texture2D(tSrc, vUv + vec2(uHalf.x * 2.0, 0.0));
  s += texture2D(tSrc, vUv + vec2(uHalf.x, -uHalf.y)) * 2.0;
  s += texture2D(tSrc, vUv + vec2(0.0, -uHalf.y * 2.0));
  s += texture2D(tSrc, vUv + vec2(-uHalf.x, -uHalf.y)) * 2.0;
  s /= 12.0;
  gl_FragColor = uDec > 0.5 ? s * s : s;
}`;

// WP62（2026-12-11）: 先方「外を青い風景に。グレーだと暗い雰囲気になって部屋がよく見えない」。ぼかした外（建物と空が混ざって灰色）に、画素ごとの見る向きの高さで空の色を付ける。
//   地平より上は 天頂 zenith → 地平 horizon、下は地平から淡い明るい青 ground へ（暗い地面にしない）。
//   色 = 空の色 × (1 + keep ×（ぼかした明るさ ÷ 全体の平均 − 1）)。keep 0.25 でうっすら明暗だけ残し、色合いは空の色。倍率は 0.6〜1.2 に収める（白く飛ばさない・沈ませない）。
//   明るさの比は、ぼかしと同じ平方根の空間で取る。空の色は線形にして gain ÷ 露出 を掛ける（露出が変わっても見える空の色は同じ）。
//   config.json の outside3d.screen_blur.sky = { on, zenith, horizon, ground（sRGB 0〜1）, keep, gain, sat }。?outsky=0 で WP61 の灰色。?outskysat=・?outskygain= で試せる。
const GRADE = `uniform sampler2D tSrc; uniform sampler2D tMean; uniform mat4 uInvProj; uniform mat3 uCamRot;
uniform vec3 uZen, uHor, uGnd; uniform float uKeep, uScale; varying vec2 vUv;
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec4 p = uInvProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 d = normalize(uCamRot * normalize(p.xyz / p.w));
  float e = d.y;
  vec3 sky = e >= 0.0 ? mix(uHor, uZen, pow(clamp(e, 0.0, 1.0), 0.7)) : mix(uHor, uGnd, smoothstep(0.0, 0.3, -e));
  float m = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) m += lum(texture2D(tMean, vec2((float(i) + 0.5) / 4.0, (float(j) + 0.5) / 4.0)).rgb);
  m = max(m / 16.0, 1e-4);
  float b = lum(sqrt(max(texture2D(tSrc, vUv).rgb, 0.0)));
  float f = 1.0 + uKeep * (b / m - 1.0);
  gl_FragColor = vec4(sky * clamp(f * f, 0.6, 1.2) * uScale, 1.0);
}`;
const s2l = (a, d) => (Array.isArray(a) && a.length >= 3 ? a : d).slice(0, 3).map((c) => { c = Math.min(1, Math.max(0, Number(c) || 0)); return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
const SKY_DEF = { zenith: [0.36, 0.60, 0.86], horizon: [0.74, 0.86, 0.96], ground: [0.70, 0.82, 0.92], keep: 0.25, gain: 1, sat: 1 };
// sat: 線形にした空の色の彩度を上げる倍率（トーンマップ〈AgX〉と仕上げの暖色で青が薄く見えるので、表示が sRGB の色に近づくように先に濃くする）
const skyLin = (a, d, sat) => { const c = s2l(a, d), y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; return c.map((v) => Math.max(0, y + (v - y) * sat)); };

export function createOutBlur({ renderer, scene, camera, qs = null }) {
  const mk = () => { const t = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false });
    t.texture.minFilter = THREE.LinearFilter; t.texture.magFilter = THREE.LinearFilter; t.texture.wrapS = t.texture.wrapT = THREE.ClampToEdgeWrapping; return t; };
  const rtFar = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: true, generateMipmaps: false });
  rtFar.texture.minFilter = THREE.LinearFilter; rtFar.texture.wrapS = rtFar.texture.wrapT = THREE.ClampToEdgeWrapping;
  const downs = [], ups = [];
  const mat = (fs) => new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader: fs, uniforms: { tSrc: { value: null }, uHalf: { value: new THREE.Vector2() }, uEnc: { value: 0 }, uDec: { value: 0 } }, depthTest: false, depthWrite: false, toneMapped: false });
  const mDown = mat(DOWN), mUp = mat(UP);
  const mGrade = new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader: GRADE, depthTest: false, depthWrite: false, toneMapped: false,
    uniforms: { tSrc: { value: null }, tMean: { value: null }, uInvProj: { value: new THREE.Matrix4() }, uCamRot: { value: new THREE.Matrix3() },
      uZen: { value: new THREE.Vector3() }, uHor: { value: new THREE.Vector3() }, uGnd: { value: new THREE.Vector3() }, uKeep: { value: 0.25 }, uScale: { value: 1 } } });
  const rtGrade = mk();
  const SKY_OFF = qs && qs.get('outsky') === '0'; // WP62: ?outsky=0 で WP61 の灰色
  let skyKey = null;
  const SKY_Q = {}; if (qs && qs.has('outskysat')) SKY_Q.sat = Number(qs.get('outskysat')); if (qs && qs.has('outskygain')) SKY_Q.gain = Number(qs.get('outskygain'));
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mDown); quad.frustumCulled = false;
  const qScene = new THREE.Scene(), qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1); qScene.add(quad);
  const size = new THREE.Vector2(), clear = new THREE.Color();
  const st = { on: true, levels: 0, w: 0, h: 0, ms: 0, frames: 0, last: null };
  let keepBg = null, keepPass = null;

  function resize(res, coarse) {
    renderer.getDrawingBufferSize(size);
    const w = Math.max(16, Math.round(size.x * res)), h = Math.max(16, Math.round(size.y * res));
    const levels = Math.max(2, Math.min(8, Math.round(Math.log2(h / Math.max(2, coarse)))));
    if (w === st.w && h === st.h && levels === st.levels) return;
    st.w = w; st.h = h; st.levels = levels;
    rtFar.setSize(w, h);
    while (downs.length < levels) downs.push(mk());
    while (ups.length < levels) ups.push(mk());
    for (let i = 0; i < levels; i++) {
      const dw = Math.max(2, w >> (i + 1)), dh = Math.max(2, h >> (i + 1));
      downs[i].setSize(dw, dh);
      if (i < levels - 1) ups[i].setSize(Math.max(2, w >> (i + 1)), Math.max(2, h >> (i + 1)));
    }
  }
  function pass(m, src, dst) {
    quad.material = m; m.uniforms.tSrc.value = src.texture;
    m.uniforms.uHalf.value.set(0.5 / src.width, 0.5 / src.height);
    renderer.setRenderTarget(dst); renderer.render(qScene, qCam);
  }

  // 本番を描く直前に呼ぶ。o3 = loadOutside3d の返り値（setPass があること）。描いたら true（後で end() を呼ぶ）
  st.begin = (o3) => {
    if (!st.on || !o3 || !o3.group || !o3.group.visible || !o3.setPass || !o3.screenBlur) return false;
    const t0 = performance.now(), sb = o3.screenBlur;
    const res = Math.min(1, Math.max(0.125, Number(sb.res) || 0.5)), coarse = Number(o3.blurPx) > 0 ? Number(o3.blurPx) : Number(sb.coarse_px) > 0 ? Number(sb.coarse_px) : 60;
    resize(res, coarse * res);
    const prevT = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevA = renderer.getClearAlpha();
    renderer.getClearColor(clear);
    const bg = scene.background && scene.background.isColor ? scene.background : null;
    // 1) 遠い物だけを描く（家・近い物は描かない。空いた所は空の色）
    o3.setPass('far');
    renderer.setRenderTarget(rtFar); renderer.setClearColor(bg || clear, 1); renderer.autoClear = true;
    renderer.clear(true, true, false);
    renderer.render(o3.group, camera);
    // 2) dual Kawase: 縮めて広げる
    //   最初の縮めで平方根にし、最後の広げで 2 乗に戻す（明るい空の点が周りを持ち上げすぎない。線形のまま平均すると外の平均の明るさがぼかし無しより上がった）
    let src = rtFar;
    for (let i = 0; i < st.levels; i++) { mDown.uniforms.uEnc.value = i === 0 ? 1 : 0; pass(mDown, src, downs[i]); src = downs[i]; }
    for (let i = st.levels - 2; i >= 0; i--) { mUp.uniforms.uDec.value = i === 0 ? 1 : 0; pass(mUp, src, ups[i]); src = ups[i]; }
    // 3) WP62: 空の色を付ける（見る向きの高さで。明暗はうっすら残す）
    const sky = sb.sky && sb.sky.on !== false && !SKY_OFF ? Object.assign({}, SKY_DEF, sb.sky, SKY_Q) : null;
    const scale = sky ? (Number(sky.gain) > 0 ? Number(sky.gain) : 1) / Math.max(1e-3, renderer.toneMappingExposure) : 1;
    if (o3.setSky) {
      const key = sky ? JSON.stringify([sky.zenith, sky.horizon, sky.ground, sky.sat]) : 'off', sat = sky ? Number(sky.sat) || 1 : 1;
      if (key !== skyKey) { skyKey = key; o3.setSky(!!sky, sky && skyLin(sky.zenith, SKY_DEF.zenith, sat), sky && skyLin(sky.horizon, SKY_DEF.horizon, sat), sky && skyLin(sky.ground, SKY_DEF.ground, sat)); }
      if (sky) o3.setSkyScale(scale);
    }
    if (sky) {
      const u = mGrade.uniforms;
      if (!st.skyLin) st.skyLin = {};
      const sat = Number(sky.sat) || 1;
      u.uZen.value.fromArray(skyLin(sky.zenith, SKY_DEF.zenith, sat)); u.uHor.value.fromArray(skyLin(sky.horizon, SKY_DEF.horizon, sat)); u.uGnd.value.fromArray(skyLin(sky.ground, SKY_DEF.ground, sat));
      u.uKeep.value = Number.isFinite(Number(sky.keep)) ? Number(sky.keep) : 0.25; u.uScale.value = scale;
      u.uInvProj.value.copy(camera.projectionMatrixInverse); u.uCamRot.value.setFromMatrix4(camera.matrixWorld);
      u.tMean.value = downs[st.levels - 1].texture; u.tSrc.value = src.texture;
      if (rtGrade.width !== src.width || rtGrade.height !== src.height) rtGrade.setSize(src.width, src.height);
      quad.material = mGrade; renderer.setRenderTarget(rtGrade); renderer.render(qScene, qCam);
      src = rtGrade;
    }
    renderer.setRenderTarget(prevT); renderer.setClearColor(clear, prevA); renderer.autoClear = prevAuto;
    // 4) 本番: 背景をぼかした外に、外は近い物だけ
    keepBg = scene.background; keepPass = o3;
    scene.background = src.texture;
    o3.setPass('near');
    st.ms = performance.now() - t0; st.frames++; st.last = src;
    return true;
  };
  st.end = () => {
    if (!keepPass) return;
    scene.background = keepBg; keepPass.setPass('all'); keepPass = null; keepBg = null;
  };
  st.dispose = () => { rtFar.dispose(); rtGrade.dispose(); for (const t of downs.concat(ups)) t.dispose(); mDown.dispose(); mUp.dispose(); mGrade.dispose(); quad.geometry.dispose(); };
  return st;
}
