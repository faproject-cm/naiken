// WP26（2026-12-06）: 太陽の照り返し（見る位置で動く光）。
// 光は全部ライトマップに焼いてあるので、拡散（日だまりの明るさ）はそのまま。ここでは焼きと同じ向き・強さの太陽を DirectionalLight で足し、
// ツヤのある材（materials_v2.js の MeshStandard。color は黒）にだけ照り返し（鏡面）を出す。歩くと床・台の照り返しの位置が動く。
//   ・向き: house/scene_extra.json の sun → materials.json の _sun → plan_v2.json の sun の順（WP29: f11 から Blender 側が scene_extra.json と
//     materials.json に dir_three＝three の座標で太陽へ向かう向き・color_linear・strength・angle_deg を書く）。向きは dir_three / dir_viewer / dir / direction、
//     無ければ azimuth_deg・altitude_deg と north.plan_up_azimuth_deg（図面の上の方位）から:
//       θ = 方位 − 図面の上の方位（時計回り）、太陽へ向かう向き = (cos高さ·sinθ, sin高さ, −cos高さ·cosθ)（X = 図面の右、Z = 図面の下）。
//     f7・f10 の床で、この向きで太陽に向けて線を引いて当たらない点（日なた）は焼いたライトマップが明るく（0.92 対 日陰 0.28）、±20° ずらすと分かれ方が悪くなる＝焼きと合う。
//   ・強さ: Blender の sun の strength（W/m²。f10 は 40、f11 は 65）をそのまま DirectionalLight の intensity に（three の物理的な光は Cycles と同じ単位。
//     床の日なたと日陰のライトマップの差 ≒ strength×sin32°/π で一致）。色は color_linear（線形）、無ければ srgb。config.json の sun.scale で倍率。
//     焼きと同じ強さ・色にしておけば、照り返しと焼いた日だまりの明るさの比は焼きの強さが変わっても WP26（f10・40）で合わせたときと同じになる。
//   ・影: 家の形で影の地図を読み込み後に1回だけ作る（renderer.shadowMap.autoUpdate = false）。日の当たる床・壁にだけ照り返しが出て、窓の無い部屋には出ない。
//     影を落とすのは不透明の物（窓ガラス・外の景色の板は落とさない）。受けるのはツヤの材の面だけ。扉や収納を動かしても作り直さない。
//   ・部屋の外の物（どの部屋の箱＝config.json の reflect.probes を 0.5m 広げた箱にも中心が入らない物。バルコニーの手すり・床など）は太陽を受けない。
//     0.5m 広げるのは、壁の厚みの中にある窓の枠・窓台・扉の下枠（箱から 0.04〜0.18m）は受けるようにするため（f10 のバルコニーの物は 0.8m 以上外）。
//     西の窓越しに見えるステンレスの手すり（steel、金属 1・粗さ 0.3）に太陽が当たると、まぶしさで窓ガラス全体が白く霞んで見えたため。影は落とす。
//   ・広がり: 太陽の照り返しだけ粗さの下限を上げる（config.json の sun.spread、既定 0.2。materials_v2.js の sunUniforms）。床の粗さ 0.1 のままだと
//     小さな点が真っ白に飛ぶので、実写の床の照り返しくらいの帯に広げる。映り込み（envMap）の粗さは変えない。
//   ・明るさの上限（WP33、12/07）: 照り返しの芯は日だまりの約 100 倍（線形 131）になり、まぶしさ（ブルーム）で白く光る棒・にじみになった
//     （LD の子扉の細いガラス越しに見える床の照り返し）。照り返しの明るさを config.json の sun.max（既定 3。トーンマップで白になる明るさ）で頭打ちにする。
//     扉・戸棚のガラス（materials_v2.js の glass_refl）は太陽を受けない。
import * as THREE from 'three';
import { sunUniforms, patchGloss } from './materials_v2.js';

const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v));
const D2R = Math.PI / 180;
const ROOM_MARGIN = 0.5; // 部屋の外の物を見分けるとき、部屋の箱を広げる幅（m）
const SUN_MAX = 3;       // WP33: 照り返しの明るさの上限（線形・露出の前。config.json の sun.max。materials_v2.js の v2SunMax の説明）

// 方位（北=0・東=90・時計回り）と高さ（度）、図面の上の方位 → ビューアの座標で太陽へ向かう向き
export function sunDirFromAzimuth(azimuthDeg, altitudeDeg, planUpAzimuthDeg) {
  const t = (azimuthDeg - planUpAzimuthDeg) * D2R, a = altitudeDeg * D2R;
  return new THREE.Vector3(Math.cos(a) * Math.sin(t), Math.sin(a), -Math.cos(a) * Math.cos(t)).normalize();
}

// scene_extra.json の sun・materials.json の _sun（matSun）・plan_v2.json の sun から太陽を決める。決められなければ null
export function sunFrom({ sceneExtra = null, matSun = null, plan = null } = {}) {
  const se = sceneExtra && sceneExtra.sun ? sceneExtra.sun : null, ms = matSun && typeof matSun === 'object' ? matSun : null, ps = plan && plan.sun ? plan.sun : null;
  const north = [sceneExtra && sceneExtra.north && sceneExtra.north.plan_up_azimuth_deg, se && se.plan_up_azimuth_deg, ms && ms.plan_up_azimuth_deg, plan && plan.north && plan.north.plan_up_azimuth_deg]
    .map(num).find(Number.isFinite);
  const vec = (s) => { const v = s && (s.dir_three || s.dir_viewer || s.dir || s.direction); return Array.isArray(v) && v.length === 3 && v.map(num).every(Number.isFinite) && Math.hypot(...v.map(num)) > 1e-6 ? v.map(num) : null; };
  const SRC = [[se, 'scene_extra.json'], [ms, 'materials.json の _sun'], [ps, 'plan_v2.json']];
  let dir = null, src = '', s = null;
  for (const [x, name] of SRC) { const v = vec(x); if (v) { dir = new THREE.Vector3(...v).normalize(); src = `${name} の向き`; s = x; break; } }
  if (!dir) {
    for (const [x, name] of SRC) {
      if (x && Number.isFinite(num(x.azimuth_deg)) && Number.isFinite(num(x.altitude_deg)) && Number.isFinite(north)) {
        dir = sunDirFromAzimuth(num(x.azimuth_deg), num(x.altitude_deg), north); src = `${name} の方位・高さ`; s = x; break;
      }
    }
  }
  if (!dir) return null;
  s = s || se || ms || ps || {};
  const cl = Array.isArray(s.color_linear) && s.color_linear.length >= 3 && s.color_linear.map(num).every(Number.isFinite) ? s.color_linear.map(num) : null;
  const rgb = Array.isArray(s.srgb) && s.srgb.length >= 3 ? s.srgb : [255, 255, 255];
  return {
    dir, src, strength: Number.isFinite(num(s.strength)) ? num(s.strength) : 40, angle: Number.isFinite(num(s.angle_deg)) ? num(s.angle_deg) : 1,
    color: cl ? new THREE.Color().setRGB(cl[0], cl[1], cl[2]) : new THREE.Color().setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace),
    colorSrc: cl ? 'color_linear' : 'srgb',
  };
}

// 太陽を置き、影の地図を1回だけ作る。cfg = config.json の sun（{ scale, spread, map_size }）
// rooms = config.json の reflect.probes（{ box_min_m, box_max_m }。部屋の外の物を見分ける。無ければ全部の物が太陽を受ける）
export function setupSun({ scene, renderer, room, sun, cfg = {}, touch = false, rooms = [] }) {
  const scale = Number.isFinite(num(cfg.scale)) ? num(cfg.scale) : 1;
  sunUniforms.v2SunRough.value = Number.isFinite(num(cfg.spread)) ? num(cfg.spread) : 0.2;
  sunUniforms.v2SunMax.value = Number.isFinite(num(cfg.max)) && num(cfg.max) >= 0 ? num(cfg.max) : SUN_MAX; // WP33: 照り返しの明るさの上限（0 で上限なし）
  const light = new THREE.DirectionalLight(sun.color, sun.strength * scale);
  light.name = 'v2_sun';
  // 家の箱（外の景色の板・ガラスは除く）。影を落とす物と受ける物を決める
  const box = new THREE.Box3(), mb = new THREE.Box3(), c = new THREE.Vector3();
  const roomBoxes = (rooms || []).filter((r) => r && r.box_min_m && r.box_max_m)
    .map((r) => new THREE.Box3(new THREE.Vector3(...r.box_min_m), new THREE.Vector3(...r.box_max_m)).expandByScalar(ROOM_MARGIN));
  const noSunOf = new Map(); // ツヤの材 → 同じ材で太陽を受けない写し
  const noSun = (m) => {
    if (!(m && m.isMeshStandardMaterial)) return m;
    if (!noSunOf.has(m)) { const n = m.clone(); patchGloss(n, m.userData.v2box || null, { sun: false }); n.envMap = m.envMap; noSunOf.set(m, n); }
    return noSunOf.get(m);
  };
  const matteRough = Number.isFinite(num(cfg.matte_rough)) ? num(cfg.matte_rough) : 0.7; // WP44（試し）: 0 で今までどおり
  const isMatte = (m) => !!(m && m.isMeshStandardMaterial && m.userData && m.userData.v2 && num(m.userData.v2.rough) >= matteRough && !(num(m.userData.v2.metal) > 0));
  let casters = 0, receivers = 0, unlit = 0, matte = 0;
  room.updateWorldMatrix(true, true);
  room.traverse((o) => {
    if (!o.isMesh) return;
    const mats = [].concat(o.material), v2 = (mats[0] && mats[0].userData && mats[0].userData.v2) || {};
    const outside = v2.kind === 'emit_tex' || /deco_outside/i.test(o.name || '');
    const clear = mats.every((m) => m && m.transparent);
    o.castShadow = !outside && !clear;
    o.receiveShadow = mats.some((m) => m && m.isMeshStandardMaterial);
    if (o.castShadow) { casters++; box.union(mb.setFromObject(o)); }
    if (o.receiveShadow && roomBoxes.length && !roomBoxes.some((b) => b.containsPoint(mb.setFromObject(o).getCenter(c)))) {
      // 部屋の外のツヤの面: 太陽を受けない写しに替える（映り込みを切るときに戻す材＝reflect.js の __glossMat も替える）
      const nm = mats.map(noSun);
      o.material = Array.isArray(o.material) ? nm : nm[0];
      if (o.userData.__glossMat) o.userData.__glossMat = o.material;
      o.receiveShadow = false; unlit++;
    }
    // WP44（試し）: ざらついた材（materials.json の rough ≧ matte_rough。壁紙・天井・カーペット・浴室の天井と床）は太陽を受けない。
    //   影の地図の bias で、日の向きの壁が天井・隣の壁と接する入隅の 5mm ほどが「日なた」になり、照り返しが白い縄のような線に出ていた。
    //   これらの材の日だまりは焼いたライトマップにあり、照り返し（鏡面）は rough 0.9 ではほぼ見えないので、受けないことにする
    if (o.receiveShadow && matteRough > 0) {
      const cur = [].concat(o.material);
      if (cur.some(isMatte)) {
        const nm = cur.map((m) => (isMatte(m) ? noSun(m) : m));
        o.material = Array.isArray(o.material) ? nm : nm[0];
        if (o.userData.__glossMat) o.userData.__glossMat = o.material;
        o.receiveShadow = cur.some((m) => m && m.isMeshStandardMaterial && !isMatte(m)); matte++;
      }
    }
    if (o.receiveShadow) receivers++;
  });
  const center = box.getCenter(new THREE.Vector3()), R = box.getSize(new THREE.Vector3()).length() / 2;
  light.position.copy(center).addScaledVector(sun.dir, R + 5);
  light.target.position.copy(center);
  light.castShadow = true;
  const ms = Number(cfg.map_size) > 0 ? Number(cfg.map_size) : touch ? 2048 : 4096;
  light.shadow.mapSize.set(ms, ms);
  light.shadow.bias = -0.0004;
  light.shadow.normalBias = 0.02;
  light.shadow.radius = 2;
  // 影のカメラを家の箱にぴったり合わせる（太陽から見た向きで、箱の 8 つの角を包む）
  const cam = light.shadow.camera;
  cam.position.copy(light.position); cam.lookAt(center); cam.updateMatrixWorld(true);
  const inv = cam.matrixWorldInverse, p = new THREE.Vector3();
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < 8; i++) {
    p.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).applyMatrix4(inv);
    x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z);
  }
  cam.left = x0 - 0.2; cam.right = x1 + 0.2; cam.bottom = y0 - 0.2; cam.top = y1 + 0.2; cam.near = Math.max(0.1, -z1 - 1); cam.far = -z0 + 1;
  cam.updateProjectionMatrix();
  scene.add(light, light.target);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; // 影の地図は読み込み後に1回だけ（次の描画で作る）
  renderer.shadowMap.needsUpdate = true;
  const texel = ((x1 - x0) / ms) * 1000;
  const out = {
    light, dir: sun.dir.clone(), src: sun.src, color: light.color.toArray().map((v) => +v.toFixed(3)), intensity: light.intensity, spread: sunUniforms.v2SunRough.value, max: sunUniforms.v2SunMax.value, mapSize: ms, texelMm: +texel.toFixed(1), casters, receivers, unlit, matte,
    enabled: true,
    // 太陽（照り返しと影）を切る／戻す（速さが足りないときの段。切るとツヤの材のシェーダーが1回だけ作り直しになる）
    setEnabled(on) { out.enabled = !!on; light.visible = !!on; },
  };
  return out;
}
