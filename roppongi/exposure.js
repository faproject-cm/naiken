// v2（2026-12-06）: 自動露出（目が慣れる動き）。
// 日の当たる LD と窓の無い廊下・トイレ・収納の中で明るさが 4〜8 倍違うので、露出を1つに決めると片方が飛ぶか沈む。
//   ・0.25 秒ごとに、今の画面を小さな描画先（64×36・線形の HalfFloat）に描いて読み、明るさ（輝度）の対数平均を出す。
//     three r170 は描画先（XR でない render target）にはトーンマップを掛けない＝露出も掛からない線形の値が読める。
//     明るい上位 5%（窓・照明）は除く。
//   ・目標の露出 = base（materials.json の _exposure）× key / 今の対数平均。min〜max に収める。
//   ・露出は目標へ対数でなめらかに近づける（上げる＝明るくなる方は約 2 秒、下げる方は約 0.4 秒で追いつく。÷ speed。WP26 で 1 秒・0.5 秒から変更）。
//   ・写真（360度）を見ている間は測らない（露出はそのまま）。
// 設定は config.json の auto_exposure: { key, min, max, speed }。key は LD の地点 404 で測った対数平均（README に測り方）。
// WP22（2026-12-06）: 測るたびに描いた画素を同期で読むと、GPU が描き終わるまで止まる（鏡も描き直して 1 回 19ms、0.25 秒ごと）。
//   ・async: true（実時間の画面）なら、2回目からは画素を非同期で読む（readRenderTargetPixelsAsync。読めたら目標を更新）。
//     最初の1回と calibrate・measure() は今までどおり同期。コマ撮り（?capture）は結果が毎回同じになるよう同期のまま。
//   ・wrap(fn): 測りの描画を包む（viewer.js が「鏡を描かない」で包む。小さい描画先に鏡まで描き直さない）。
import * as THREE from 'three';

const W = 64, H = 36, EVERY = 0.25, TOP_CUT = 0.05, EPS = 1e-3;
// 目標に約 95% 追いつくまでの秒数（speed=1 のとき）。WP26: 目の慣れをカメラの動画のように、明るい所へ出るときは速く（0.5 → 0.4）、
// 暗い所へ入るときはゆっくり（1.0 → 2.0。明るい LD から廊下へ入ると少し暗く見えてから慣れる）。config.json の up_s・down_s で変えられる
const UP_S = 2.0, DOWN_S = 0.4;
const STUCK_MS = 2000;          // 非同期の読みがこれ以上返らなければ捨てて測り直す

// WP33: aim(yaw, pitch) = カメラをその向きに向ける関数（viewer.js のレンズのずらし。lens.js の setView）。calibrate が使う（無ければ rotation を回す）。
//   測るのは毎回「今のカメラ（ずらした投影行列のまま）」の見え方＝画面に見えている範囲と同じ。
export function createAutoExposure({ renderer, scene, camera, base = 1, cfg = {}, wrap = null, async: wantAsync = false, aim = null }) {
  const key = Number(cfg.key), min = Number(cfg.min) > 0 ? Number(cfg.min) : base * 0.5, max = Number(cfg.max) > 0 ? Number(cfg.max) : base * 4;
  const speed = Number(cfg.speed) > 0 ? Number(cfg.speed) : 1;
  // WP26: 目の慣れの速さと測り方を config.json で変えられる（無ければ今までどおり）。
  //   up_s: 露出を上げる（暗い所へ入って慣れる）までの秒数、down_s: 露出を下げる（明るい所へ出る）までの秒数、
  //   top_cut: 測るときに除く明るい上位の割合（小さくすると窓を正面に見たとき部屋が少し暗く写る＝カメラの写り）
  const upS = Number(cfg.up_s) > 0 ? Number(cfg.up_s) : UP_S, downS = Number(cfg.down_s) > 0 ? Number(cfg.down_s) : DOWN_S;
  const topCut = Number.isFinite(Number(cfg.top_cut)) && cfg.top_cut !== null && Number(cfg.top_cut) >= 0 && Number(cfg.top_cut) < 0.5 ? Number(cfg.top_cut) : TOP_CUT;
  if (!(key > 0)) throw new Error('auto_exposure.key が無い');
  const caps = renderer.capabilities;
  const type = !caps.textureTypeReadable || caps.textureTypeReadable(THREE.HalfFloatType) ? THREE.HalfFloatType
    : caps.textureTypeReadable(THREE.FloatType) ? THREE.FloatType : null;
  if (!type) throw new Error('この端末は浮動小数の描画先を読めない');
  const rt = new THREE.WebGLRenderTarget(W, H, { type, format: THREE.RGBAFormat, depthBuffer: true, generateMipmaps: false });
  const buf = type === THREE.HalfFloatType ? new Uint16Array(W * H * 4) : new Float32Array(W * H * 4);
  const toF = type === THREE.HalfFloatType ? THREE.DataUtils.fromHalfFloat : (v) => v;
  const lum = new Float32Array(W * H);
  const abuf = type === THREE.HalfFloatType ? new Uint16Array(W * H * 4) : new Float32Array(W * H * 4); // 非同期の読み先
  const canAsync = !!wantAsync && typeof renderer.readRenderTargetPixelsAsync === 'function';
  const wrapDraw = typeof wrap === 'function' ? wrap : (f) => f();

  // 小さい描画先に今のカメラの見え方を描く（描画先は元に戻す）
  function draw() {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(rt);
    wrapDraw(() => { renderer.clear(); renderer.render(scene, camera); });
    return prev;
  }
  // 読んだ画素の、輝度の対数平均（上位 5% を除く）
  function logAvg(b) {
    for (let i = 0, j = 0; i < W * H; i++, j += 4) lum[i] = 0.2126 * toF(b[j]) + 0.7152 * toF(b[j + 1]) + 0.0722 * toF(b[j + 2]);
    const s = Array.from(lum).sort((a, b2) => a - b2), n = Math.max(1, Math.floor(s.length * (1 - topCut)));
    let acc = 0;
    for (let i = 0; i < n; i++) acc += Math.log(Math.max(EPS, s[i]));
    return Math.exp(acc / n);
  }
  // 今のカメラの見え方の、輝度の対数平均（同期で読む）
  function measure() {
    const prev = draw();
    renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf);
    renderer.setRenderTarget(prev);
    return logAvg(buf);
  }
  const targetOf = (L) => Math.min(max, Math.max(min, (base * key) / Math.max(EPS, L)));

  const st = { on: true, exposure: base, target: base, lum: null, key, base, min, max, speed, upS, downS, topCut, first: true, async: canAsync };
  let t = 0, pending = 0; // pending: 非同期の読みを始めた時刻（0 = 読んでいない）
  function measureAsync() {
    const prev = draw();
    renderer.setRenderTarget(prev);
    const my = pending = performance.now();
    renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H, abuf).then(() => {
      if (pending !== my || !st.on) return; // 捨てた読み・切った後の読み
      pending = 0;
      st.lum = logAvg(abuf); st.target = targetOf(st.lum);
    }).catch((e) => { if (pending === my) pending = 0; console.warn('自動露出の非同期の読みに失敗（次は同期で測る）', e); st.async = false; });
  }
  // 毎フレーム。active=false（写真を見ている間など）のときは測らない
  function update(dt, active = true) {
    if (!st.on) return renderer.toneMappingExposure;
    t -= dt;
    if (pending && performance.now() - pending > STUCK_MS) pending = 0; // 返らない読みは捨てる
    if (active && t <= 0 && !pending) {
      t = EVERY;
      try {
        if (st.async && !st.first) measureAsync();
        else { st.lum = measure(); st.target = targetOf(st.lum); }
      } catch (e) { console.warn('自動露出の測りに失敗。切る', e); st.on = false; return renderer.toneMappingExposure; }
      if (st.first) { st.exposure = st.target; st.first = false; } // 開いた直後は待たずに合わせる
    }
    const le = Math.log(st.exposure), lt = Math.log(st.target);
    const tau = ((lt > le ? upS : downS) / 3) / speed;
    st.exposure = Math.exp(le + (lt - le) * (1 - Math.exp(-dt / tau)));
    renderer.toneMappingExposure = st.exposure;
    return st.exposure;
  }

  // key を決めるための測り方: 今の位置で向きを n 方向に回して測り、対数平均（相乗平均）を返す（カメラの向きは戻す）
  function calibrate(n = 8, pitch = 0) {
    // WP33: 向きを変える間はレンズのずらしも変わるので、投影行列とその逆も控えて戻す
    const r0 = camera.rotation.clone(), p0 = camera.projectionMatrix.clone(), pi0 = camera.projectionMatrixInverse.clone(), s0 = camera.userData.lensShift, vals = [];
    for (let i = 0; i < n; i++) {
      if (typeof aim === 'function') aim((i / n) * Math.PI * 2, pitch);
      else { camera.rotation.set(pitch, (i / n) * Math.PI * 2, 0); camera.updateMatrixWorld(); }
      vals.push(measure());
    }
    camera.rotation.copy(r0); camera.projectionMatrix.copy(p0); camera.projectionMatrixInverse.copy(pi0); camera.userData.lensShift = s0; camera.updateMatrixWorld();
    const keyNow = Math.exp(vals.reduce((a, v) => a + Math.log(v), 0) / n);
    return { key: keyNow, each: vals.map((v) => +v.toFixed(5)), min: Math.min(...vals), max: Math.max(...vals) };
  }

  return {
    update, measure, calibrate, state: st,
    setOn(on) { st.on = !!on; pending = 0; if (!on) renderer.toneMappingExposure = base; else st.first = true; },
    dispose() { rt.dispose(); },
  };
}
