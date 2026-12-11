// WP33（2026-12-07）: 画角と縦の線（建築写真のあおり補正）。
// 依頼者の Chrome（1512×697・横長 2.17）で縦 70° だと横が約 113° になり、扉のそば（部屋の境目）で枠が端で引き伸ばされ、
// 少し下を向くと縦の線が八の字に傾いて「歪んでる」と言われた。
//   ・画角: 横長の画面は横を 88° 前後に固定し、縦はそこから計算して 52°〜70° に収める（16:9 で縦 約57°、2.17 で縦 52°・横 約93°）。
//     縦長（スマホ）は今までどおり縦の上限 95°（横 88° から計算した縦が 95° を超えるとき）。正方形の近くで上限が跳ばないよう、
//     縦横比 1 → 0.75 の間で上限を 70° → 95° へなめらかに上げる。ピンチの拡大縮小は tan(縦の半画角) への倍率（zoom）で掛ける。
//   ・縦の線: 見上げ・見下ろし（pitch）が ±25° 以内のときは、カメラは水平のまま、投影行列の上下のずらし（レンズシフト）で見る向きを上下させる。
//     elements[9] = tan(ずらす角) × elements[5]（= tan(ずらす角) / tan(縦の半画角)）。25° を超えた分だけカメラを傾ける。
//     画面の真ん中の向きは、いつでも pitch の向き（今までの「カメラを pitch だけ傾ける」と同じ所を見る）。
//   ・three の Raycaster.setFromCamera・Vector3.project/unproject は projectionMatrix / projectionMatrixInverse を使うので、
//     ずらした行列から逆行列も作り直す（applyLens）。updateProjectionMatrix() を呼ぶとずらしが消えるので、画角を変えたら applyLens を呼ぶ。
//   ・?vcorr=0 で今までの傾け方（カメラを pitch だけ傾ける＝iPhone の写真と同じ）。実写との照合の絵はこれで撮る。
import * as THREE from 'three';

// WP58（2026-12-10）: 先方「お風呂・一部屋ずつが狭く見える」。物件写真（iPhone 超広角・横 104°）に近づけて hFov 88→100・vMaxPortrait 95→105（vMax 70 はそのまま）
// WP64（2026-12-11）: 依頼者「縦に見ても大きくなるようにしてほしい、てか全体的に」。
//   横長: 横 107°（写真の 14mm を 16:9 にした画角）・縦の上限 75°（16:9 で 107° × 74.4°）。
//   縦長: 横 80° に固定（今までは縦の上限 105° のため横 約 62°）・縦の上限 125°（390×844 で縦 約 122°）。
//   正方形の近く: 縦長の横 80° のまま縦横比 1 まで来て、1〜4/3 で横長の縦の上限を 80° → 75° へなめらかに下げる（横の角は跳ばず、縦長から横長へ増える一方）。
//   vAbsMax 110 → 140（ピンチで引いたときの上限。ピンチの倍率は新しい既定の画角に掛かる）。
//   config.json の lens = { h_landscape, v_max_landscape, h_portrait, v_max_portrait } と ?hfov=・?phfov= で変えられる（setLensConfig）。?vfov= は今までどおり（viewer.js）。
export const LENS = { hFov: 107, vMin: 52, vMax: 75, hPortrait: 80, vMaxPortrait: 125, blendTo: 4 / 3, shiftMaxDeg: 25, zoomMin: 0.45, zoomMax: 1.4, vAbsMin: 20, vAbsMax: 140 };
const D2R = Math.PI / 180;
const vOfH = (h, a) => (2 * Math.atan(Math.tan((h * D2R) / 2) / a)) / D2R;
// WP64: config.json の lens と URL（?hfov=・?phfov=）で画角を変える。q = URLSearchParams
export function setLensConfig(c = {}, q = null) {
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  if (c && typeof c === 'object') {
    if (n(c.h_landscape)) LENS.hFov = n(c.h_landscape); if (n(c.v_max_landscape)) LENS.vMax = n(c.v_max_landscape);
    if (n(c.h_portrait)) LENS.hPortrait = n(c.h_portrait); if (n(c.v_max_portrait)) LENS.vMaxPortrait = n(c.v_max_portrait);
  }
  if (q && n(q.get('hfov'))) LENS.hFov = Math.min(170, n(q.get('hfov')));
  if (q && n(q.get('phfov'))) LENS.hPortrait = Math.min(170, n(q.get('phfov')));
  return LENS;
}

// 縦の画角（度）。aspect = 横÷縦、zoom = tan(縦の半画角) への倍率（ピンチ。1 = 既定）
export function fovFor(aspect, zoom = 1, o = LENS) {
  const a = aspect > 0 ? aspect : 1;
  let v;
  if (a < 1) v = Math.min(o.vMaxPortrait, vOfH(o.hPortrait, a)); // WP64: 縦長は横 hPortrait（縦の上限 vMaxPortrait）
  else {
    // WP64: 横長は横 hFov・縦の上限 vMax。縦横比 1 では縦長と同じ横 hPortrait（正方形なので縦も同じ）にして、1〜blendTo で上限を vMax へなめらかに下げる
    const top = Math.max(o.vMax, o.hPortrait), x = Math.min(1, Math.max(0, (a - 1) / Math.max(1e-6, o.blendTo - 1))), t = x * x * (3 - 2 * x);
    v = Math.max(o.vMin, Math.min(top + (o.vMax - top) * t, vOfH(o.hFov, a)));
  }
  const z = Math.max(o.zoomMin, Math.min(o.zoomMax, zoom));
  if (z !== 1) v = (2 * Math.atan(Math.tan((v * D2R) / 2) * z)) / D2R;
  return Math.max(o.vAbsMin, Math.min(o.vAbsMax, v));
}

// 見る向きの上下 pitch（rad）を「カメラの傾き tilt」と「レンズのずらし shift（rad）」に分ける。vcorr=false なら全部カメラの傾き
export function splitPitch(pitch, vcorr = true, o = LENS) {
  if (!vcorr) return { tilt: pitch, shift: 0 };
  const m = o.shiftMaxDeg * D2R, shift = Math.max(-m, Math.min(m, pitch));
  return { tilt: pitch - shift, shift };
}

// 投影行列にレンズのずらしを入れる（camera.updateProjectionMatrix() の後に呼ぶ）。shift は rad（上が +）
export function applyLens(camera, shift) {
  const e = camera.projectionMatrix.elements;
  e[9] = Math.tan(shift || 0) * e[5];
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  camera.userData.lensShift = shift || 0;
}

// カメラを yaw（rad）・pitch（rad、見る向き）に向ける。vcorr のときは ±25° までレンズのずらし、超えた分だけ傾ける。
// 行列（matrixWorld・projectionMatrix・逆行列）まで作り直す
export function setView(camera, yaw, pitch, vcorr = true, o = LENS) {
  const { tilt, shift } = splitPitch(pitch, vcorr, o);
  camera.rotation.set(tilt, yaw, 0);
  if (Math.abs((camera.userData.lensShift || 0) - shift) > 1e-12 || Math.abs(camera.projectionMatrix.elements[9] - Math.tan(shift) * camera.projectionMatrix.elements[5]) > 1e-9) {
    applyLens(camera, shift);
  }
  camera.updateMatrixWorld();
  return { tilt, shift };
}

// 画面の真ん中の向き（世界座標・単位ベクトル）。確かめ用
export function centerDir(camera, out = new THREE.Vector3()) {
  camera.updateMatrixWorld();
  out.set(0, 0, 0.5).applyMatrix4(camera.projectionMatrixInverse).applyMatrix4(camera.matrixWorld);
  return out.sub(new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)).normalize();
}
