// WP34（2026-12-07）: 窓の外を奥行きのある景色にする（新しい部品）。
// いまの窓の外は、景色の絵（outside_west / outside_north）を家を囲む箱（glb の deco_outside_W/N/S/E）に平らに貼っているだけなので、
// 歩いても奥と手前が同じように動き、1枚の写真に見えた（依頼者「外写真が静止画で二次元みたいになってしまってるわ」）。
// 置き換え: 方向（西・北）ごとに、絵を写した点 C から見た層に分ける（作り方と距離の根拠は outside3d/README.md・work/outside3d/build.py）。
//   ・奥の絵（空と遠くのビル。手前の物を消した絵）: 今の箱の西・北の面に描くが、色は「C から far.dist_m 先の面に貼った絵」を
//     目から見た向きで引く（シェーダーで計算）。面の位置は今と同じなので、映り込みの撮影（30m 先まで）・床の映り込み（15m 先まで）にも今と同じく写る。
//     深さは書かない（その奥にある中ほどの網を隠さないため）。
//   ・中ほど・手前（建物・木・電柱・電線・街灯・信号）: C から奥行きの格子どおりに押し出した網（8 画素ごと）。切り抜きは不透明度の絵（alphaMap）。
//     層の間で奥行きが急に変わる所は層を分けてあり、切り口は不透明度の絵でぼかしてある。層の中で奥行きが cut 倍より大きく変わる三角形は捨てる。
//   ・光の計算はしない（今と同じく絵の色をそのまま出す）。明るさは gain 倍、遠いほど haze の色に寄せる（少しかすむ）。
// 有効なときは glb の古い窓の外のノード（既定 deco_outside_W・deco_outside_N）を隠す。?outside=flat で今の見え方（何もしない）。
// WP36（2026-12-07）: 歪みの直し（依頼者「外の風景の映像も歪んでしまってるところがある」）。斜めから見ると、奥の絵の外を鏡のように折り返して引く・
//   中ほどの網が絵の端で縦に切れる・奥の絵のかすみが斜めほど強くなる、が出ていた（work/outside3d/coverage.py で洗い出し）。
//   ・奥の絵を「家のまわりの円柱（中心 C0・半径 R）に貼った 1 枚のパノラマ」に（manifest version 2 の far.type = 'pano'）。
//     yaw の範囲の外は端の色（ClampToEdge）。折り返しはしない。古い箱の 4 面とも隠し、同じ 4 面に描く。かすみは R で一定（斜めでも強くならない）。
//   ・中ほどの層は円柱の絵（proj = 'cyl'。横は角度に比例）にして横と下に広げた（広げた所は Codex で補った絵）。奥行きは C からの水平の距離 ρ。
//
// WP41（2026-12-08）: ?outside=real で別の組（既定 './outside3d_real/'。config.json の outside3d.real_dir で変えられる）を読む。
//   西の景色を実写から作った試作の組（work/outside_real/）。北・奥のパノラマは今の組の写し。既定（?outside なし）は今の組のまま。
// WP43（2026-12-08）: ?outside=plate で別の組（既定 './outside3d_plate/'。config.json の outside3d.plate_dir で変えられる）を読む。
//   西は層をやめ、1 枚の実写（IMG_8776）を C から 17m の円柱の板に写した 1 層だけ（work/outside_plate/）。北・奥のパノラマは今の組の写し。
//   組の形（manifest）は今と同じ（板は ρ が一定の円柱の層）。足したのは層ごとの明るさの倍率 L.gain だけ（板だけが持つ。無い層は 1 で今と同じ）。
//   写真の明るさは絵に焼かず L.gain（シェーダーで掛ける＝AgX の前）で合わせる。絵に焼くと 8 ビットで白く飛んで白っぽくなるため。
// WP45（2026-12-08）: ?outside=photo で別の組（既定 './outside3d_photo/'。config.json の outside3d.photo_dir で変えられる）を読む。
//   西は「奥の実写 1 枚（plate と同じ写真。切り抜いた物の後ろを周りの画素で埋めた物・17m）＋同じ写真から切り抜いた板 2 枚
//   （電柱・電線 11.2m、右手前の建物 14.4m）」（work/outside_photo/）。組の形は今と同じ（板も ρ を持つ円柱の層）。このファイルで足したのは組の選び方だけ。
// WP49（2026-12-08）: ?outside=cg で別の組（既定 './outside_cg/'。config.json の outside3d.cg_dir で変えられる。outside3d.dir に置けば既定にできる）を読む。
//   窓の外を Blender で組んで焼いた街（work/outside_cg/）。manifest に cg がある組は下の loadCg で読む（今の組の読み方は変えない）。
//   奥は WP36 と同じパノラマ（遠くの街と空）、手前（〜120m）は焼いた絵を貼った形。カメラの far より遠い物があるので st.camFar を viewer.js がカメラに入れる。
//
// 使い方（viewer.js）: 材を作り直した後（applyMaterialsV2 の後）・映り込みの準備（setupReflections）の前に
//   const o3 = await loadOutside3d({ scene, room, config: cfg, qs });
//   景色の網は room の子に入れるので、映り込みの撮影・床の映り込み（部屋ごとの層）・env_emit（映り込みの中だけ明るく）・
//   太陽の影（落とさない）は今の景色の板と同じ扱いになる。
// config.json の outside3d: { on, dir, real_dir, plate_dir, photo_dir, manifest, hide[], gain, haze: [r,g,b](sRGB 0-255), haze_m, haze_max, haze_start（WP49 c5: この距離 m より近い所はかすませない。既定 0）, cut, env_emit }（どれも任意）。
import * as THREE from 'three';

const DEF = {
  dir: './outside3d/', manifest: 'outside3d.json', hide: null, // 既定: manifest version 1 は deco_outside_W・N、version 2（パノラマ）は W・N・S・E
  gain: 1.6, haze: [205, 216, 228], haze_m: 80, haze_max: 0.15, cut: 1.25, env_emit: null,
};
const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
// WP58（2026-12-10）: 窓の外をぼかす（部屋にピントが合って外がぼけた写真のように）。絵を mip の粗い段に寄せて読む（texture2D の bias = 段の数）＋少し白っぽく（wash）。
//   config.json の outside3d.blur（段の数。既定 4.5。false・0 でぼかさない）・outside3d.blur_wash（白へ寄せる割合。既定 0.1）。?outblur=0 で今までの見え方、?outblur=3 などで段を変える
const BLUR_DEF = 4.5, WASH_DEF = 0.1;
// WP61: 近い物・遠い物の分けの uniform。house_rect の既定は外の網の家の外形（x 0〜18.5・z 0〜12.2 m）
function splitUniforms(c) {
  const sb = (c._blur && c._blur.sb) || c.screen_blur || {}, r = Array.isArray(sb.house_rect) ? sb.house_rect.map(Number) : [0, 18.5, 0, 12.2];
  return { uO3Split: { value: 0 }, uO3NearM: { value: num(sb.near_m, 3) }, uO3Rect: { value: new THREE.Vector4(r[0], r[2], r[1], r[3]) },
    // WP62: 本番以外（床の映り込み・撮影点・鏡）でも遠い外を青い空の色にする（outblur.js が setSky・setSkyScale で入れる）。uO3Tint 0 = 自動露出の測り（色を変えない）
    uO3Sky: { value: 0 }, uO3Tint: { value: 1 }, uO3SkyScale: { value: 1 }, uO3Zen: { value: new THREE.Vector3() }, uO3Hor: { value: new THREE.Vector3() }, uO3Gnd: { value: new THREE.Vector3() } };
}
// WP61: 描く場面ごとの切り替え。'all' = 全部（床の映り込み・撮影点など。mip の段のぼかし bias あり）、'far' = 遠い物だけ（画面の上でぼかす元。bias なし）、'near' = 近い物だけ（本番の画面。bias なし）
function passSetter(shared, c) {
  return (mode) => { // WP62: 'ae' = 自動露出の測り（'all' と同じで、空の色にしない）
    shared.uO3Split.value = mode === 'far' ? 1 : mode === 'near' ? 2 : 0;
    shared.uO3Blur.value = mode === 'all' || mode === 'ae' ? c._blur.bias : 0;
    shared.uO3Tint.value = mode === 'ae' ? 0 : 1;
  };
}
// WP62: 空の色（線形の RGB。天頂・地平・地平の下）と、その明るさの倍率（outblur.js が毎コマ 倍率 ÷ 露出 を入れる）
function skySetter(shared) {
  return { setSky: (on, zen, hor, gnd) => { shared.uO3Sky.value = on ? 1 : 0; if (zen) shared.uO3Zen.value.fromArray(zen); if (hor) shared.uO3Hor.value.fromArray(hor); if (gnd) shared.uO3Gnd.value.fromArray(gnd); },
           setSkyScale: (v) => { shared.uO3SkyScale.value = v; } };
}
function blurOf(c, q) {
  let b = c.blur === false ? 0 : c.blur === true || c.blur === undefined ? BLUR_DEF : num(c.blur, BLUR_DEF);
  const sb = c.screen_blur || null, off = q && q.get('outblur') === '0';
  if (q && q.has('outblur') && !sb) b = num(q.get('outblur'), b);
  if (off) b = 0;
  b = Math.max(0, b);
  // WP61（2026-12-10）: 画面の上のぼかし（outblur.js）。config.json の outside3d.screen_blur = { on, res, coarse_px, near_m, house_rect: [x0, x1, z0, z1] }。
  //   これが有効な間は、外を「遠い物（画面の上でぼかして家の後ろの背景に）」と「近い物（家の窓のすぐ外。今までどおりくっきり）」に分けて描く（setPass）。
  //   mip の段のぼかし（bias）は、床の映り込みなど別の描き方の時だけに使う（WP58 の blur の値）。?outblur=0 で両方なし（ぼかし無し）、?outblur=<px> で coarse_px を変える
  const screen = !!(sb && sb.on !== false && !off);
  return { bias: b, wash: b > 0 ? num(c.blur_wash, WASH_DEF) : 0, screen, sb: screen ? sb : null, qpx: q && q.has('outblur') && !off ? num(q.get('outblur'), null) : null };
}
const v3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);

// 景色の材: MeshBasic（絵の色をそのまま。color = 明るさの倍率）に、かすみと（奥の絵なら）向きから引く色を足す。
//   かすみの uniform（shared）は全部の材で同じ物を使う（setHaze で一度に変えられる）
function makeMaterial({ map, alphaMap = null, far = null, gain, shared, transparent }) {
  const m = new THREE.MeshBasicMaterial({ map, alphaMap, transparent, depthWrite: !far, side: THREE.DoubleSide, fog: false, alphaTest: alphaMap ? 0.004 : 0 }); // 切り抜きの外（不透明度 0）の画素は捨てる（深さも書かない）
  m.forceSinglePass = true; // 透明で両面の材を three は裏と表の 2 回に分けて描くので、1 回にする（三角形が倍にならない）
  m.color.setScalar(gain);
  m.name = far ? 'outside3d_far' : 'outside3d_layer';
  const uni = Object.assign({}, shared);
  const pano = far && far.type === 'pano';
  if (pano) Object.assign(uni, {
    uO3C0: { value: far.C0 }, uO3R: { value: far.R }, uO3F: { value: far.f }, uO3Cy: { value: far.cy }, uO3YawMax: { value: far.yawMax },
    uO3PxDeg: { value: far.pxDeg }, uO3Img: { value: new THREE.Vector2(far.w, far.h) },
  });
  else if (far) Object.assign(uni, {
    uO3C: { value: far.C }, uO3Axis: { value: far.axis }, uO3Right: { value: far.right }, uO3Up: { value: far.up },
    uO3F: { value: far.f }, uO3Ctr: { value: new THREE.Vector2(far.cx, far.cy) }, uO3Img: { value: new THREE.Vector2(far.w, far.h) }, uO3Dist: { value: far.dist },
  });
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uni);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vO3World;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvO3World = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    const head = `varying vec3 vO3World;\nuniform vec3 uO3Haze;\nuniform float uO3HazeM, uO3HazeMax, uO3HazeStart, uO3Blur, uO3Wash, uO3Split, uO3NearM, uO3Sky, uO3Tint, uO3SkyScale;\nuniform vec4 uO3Rect;\nuniform vec3 uO3Zen, uO3Hor, uO3Gnd;\n` + (pano
      ? 'uniform vec3 uO3C0;\nuniform float uO3R, uO3F, uO3Cy, uO3YawMax, uO3PxDeg;\nuniform vec2 uO3Img;\n'
      : far ? 'uniform vec3 uO3C, uO3Axis, uO3Right, uO3Up;\nuniform float uO3F, uO3Dist;\nuniform vec2 uO3Ctr, uO3Img;\n' : '');
    // パノラマ: 目からの向きを円柱（C0・R）と交わらせ、その点の yaw（0 = 北(−Z)、+ = 西へ）と高さから絵の位置を出す。範囲の外は近い方の端
    const bodyPano = `
      vec3 o3dir = normalize(vO3World - cameraPosition);
      vec2 o3e = cameraPosition.xz - uO3C0.xz, o3d = o3dir.xz;
      float o3a = max(dot(o3d, o3d), 1e-6), o3b = 2.0 * dot(o3e, o3d), o3c = dot(o3e, o3e) - uO3R * uO3R;
      float o3t = (-o3b + sqrt(max(o3b * o3b - 4.0 * o3a * o3c, 0.0))) / (2.0 * o3a);
      vec3 o3Q = cameraPosition + o3dir * o3t;
      vec2 o3q = o3Q.xz - uO3C0.xz;
      float o3yaw = degrees(atan(-o3q.x, -o3q.y));
      float o3span = uO3Img.x / uO3PxDeg;
      float o3rel = mod(uO3YawMax - o3yaw + 720.0, 360.0);
      if (o3rel > o3span) o3rel = (o3rel < o3span + (360.0 - o3span) * 0.5) ? o3span : 0.0;
      vec2 o3uv = vec2(clamp(o3rel * uO3PxDeg / uO3Img.x, 0.5 / uO3Img.x, 1.0 - 0.5 / uO3Img.x),
                       clamp(1.0 - (uO3Cy - uO3F * (o3Q.y - uO3C0.y) / uO3R) / uO3Img.y, 0.5 / uO3Img.y, 1.0 - 0.5 / uO3Img.y));
      float o3dist = uO3R;`;
    const body = pano ? bodyPano : far ? `
      vec3 o3dir = normalize(vO3World - cameraPosition);
      float o3t = (uO3Dist - dot(cameraPosition - uO3C, uO3Axis)) / max(dot(o3dir, uO3Axis), 0.05);
      vec3 o3R = cameraPosition + o3dir * o3t - uO3C;
      float o3z = max(dot(o3R, uO3Axis), 1.0);
      vec2 o3px = vec2(uO3Ctr.x + uO3F * dot(o3R, uO3Right) / o3z, uO3Ctr.y - uO3F * dot(o3R, uO3Up) / o3z);
      vec2 o3uv = vec2(o3px.x / uO3Img.x, clamp(1.0 - o3px.y / uO3Img.y, 0.5 / uO3Img.y, 1.0 - 0.5 / uO3Img.y));
      float o3dist = o3t;` : `
      vec2 o3uv = vMapUv;
      float o3dist = length(vO3World - cameraPosition);`;
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + head)
      .replace('#include <map_fragment>', `
      if (uO3Split > 0.5) { // WP61: 家の外形（uO3Rect = x0, z0, x1, z1）から水平に uO3NearM より近い所＝近い物
        vec2 o3hp = vO3World.xz, o3hq = max(max(uO3Rect.xy - o3hp, o3hp - uO3Rect.zw), 0.0);
        bool o3near = length(o3hq) < uO3NearM;
        if (uO3Split < 1.5 ? o3near : !o3near) discard;
      }
      ${body}
      vec4 o3tx = texture2D(map, o3uv, uO3Blur); // WP58: uO3Blur 段だけ粗い mip を読む（外をぼかす）
      o3tx.rgb = mix(o3tx.rgb, uO3Haze, uO3HazeMax * (1.0 - exp(-max(o3dist - uO3HazeStart, 0.0) / uO3HazeM)));
      o3tx.rgb = mix(o3tx.rgb, vec3(1.0), uO3Wash); // WP58: 少し白っぽく（物件写真の明るく飛んだ外に寄せる）
      diffuseColor *= o3tx;
      if (uO3Sky > 0.5 && uO3Tint > 0.5 && uO3Split < 0.5) { // WP62: 本番以外では、遠い外を空の色に（本番は outblur.js の背景）
        vec2 o3sp = vO3World.xz, o3sq = max(max(uO3Rect.xy - o3sp, o3sp - uO3Rect.zw), 0.0);
        if (length(o3sq) >= uO3NearM) {
          float o3el = normalize(vO3World - cameraPosition).y;
          vec3 o3sky = o3el >= 0.0 ? mix(uO3Hor, uO3Zen, pow(clamp(o3el, 0.0, 1.0), 0.7)) : mix(uO3Hor, uO3Gnd, smoothstep(0.0, 0.3, -o3el));
          diffuseColor.rgb = o3sky * uO3SkyScale;
        }
      }`)
      .replace('#include <alphamap_fragment>', `#ifdef USE_ALPHAMAP
      diffuseColor.a *= texture2D(alphaMap, vAlphaMapUv, uO3Blur * 0.6).g; // WP58: 木の板の切り抜きもぼかす
      #endif`);
  };
  m.customProgramCacheKey = () => (pano ? 'outside3d_pano' : far ? 'outside3d_far' : 'outside3d_layer');
  return m;
}

// WP52（2026-12-09）: 異方性は loadOutside3d({ aniso }) の値（viewer.js が端末の最大 renderer.capabilities.getMaxAnisotropy() を渡す）。渡されなければ今までどおり 4。
//   mip は TextureLoader の既定（generateMipmaps・LinearMipmapLinearFilter）のまま
let TEX_ANISO = 4;
function loadTex(loader, url, srgb) {
  return new Promise((res, rej) => loader.load(url, (t) => {
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = TEX_ANISO; t.needsUpdate = true; res(t);
  }, undefined, rej));
}

// 層の網: 格子（rows × cols の点。z は cm、0 = 使わない点）を C から押し出す
function buildLayerGeometry(man, d, L, buf, cut) {
  const R = L.rows, Cn = L.cols;
  const rows = new Float32Array(buf, L.offset, R), cols = new Float32Array(buf, L.offset + R * 4, Cn);
  const zc = new Uint16Array(buf, L.offset + (R + Cn) * 4, R * Cn);
  // 絵の大きさと真ん中: 層ごと（version 2）か共通（version 1）
  const [W, H] = L.tex_size || man.image, cx = L.cx !== undefined ? L.cx : man.cx, cy = L.cy !== undefined ? L.cy : man.cy, f = d.f;
  const cyl = L.proj === 'cyl'; // 円柱: 列 = 角度（θ = (u − cx)/f）、格子の値 = C からの水平の距離 ρ。平ら: 格子の値 = 写す向きの距離 z
  const C = v3(d.C), ax = v3(d.axis), rt = v3(d.right), up = v3(d.up);
  const map = new Int32Array(R * Cn).fill(-1);
  const pos = [], uv = [];
  for (let i = 0; i < R; i++) for (let j = 0; j < Cn; j++) {
    const z = zc[i * Cn + j] / 100; if (!(z > 0)) continue;
    const u = cols[j], v = rows[i], yn = -(v - cy) / f;
    let a, b; // 写す向き・右向きの成分（z か ρ を掛ける前）
    if (cyl) { const t = (u - cx) / f; a = Math.cos(t); b = Math.sin(t); } else { a = 1; b = (u - cx) / f; }
    map[i * Cn + j] = pos.length / 3;
    pos.push(C.x + z * (a * ax.x + b * rt.x + yn * up.x), C.y + z * (a * ax.y + b * rt.y + yn * up.y), C.z + z * (a * ax.z + b * rt.z + yn * up.z));
    uv.push(Math.min(W - 0.5, Math.max(0.5, u)) / W, 1 - Math.min(H - 0.5, Math.max(0.5, v)) / H);
  }
  const idx = [];
  const ok = (a, b, c) => a >= 0 && b >= 0 && c >= 0;
  const zAt = (i, j) => zc[i * Cn + j];
  for (let i = 0; i + 1 < R; i++) for (let j = 0; j + 1 < Cn; j++) {
    const a = map[i * Cn + j], b = map[i * Cn + j + 1], c = map[(i + 1) * Cn + j], e = map[(i + 1) * Cn + j + 1];
    const za = zAt(i, j), zb = zAt(i, j + 1), zcc = zAt(i + 1, j), ze = zAt(i + 1, j + 1);
    if (ok(a, c, b) && Math.max(za, zcc, zb) <= cut * Math.min(za, zcc, zb)) idx.push(a, c, b);
    if (ok(b, c, e) && Math.max(zb, zcc, ze) <= cut * Math.min(zb, zcc, ze)) idx.push(b, c, e);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  g.computeBoundingSphere(); g.computeBoundingBox();
  return { g, verts: pos.length / 3, tris: idx.length / 3 };
}

// 奥の絵の面: 今の箱（box_m）の、その方向の面と同じ四角
function farPlane(box, axis) {
  const [x0, x1] = box.x, [y0, y1] = box.y, [z0, z1] = box.z;
  let p;
  if (axis[0] < -0.5) p = [[x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1]];
  else if (axis[0] > 0.5) p = [[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]];
  else if (axis[2] < -0.5) p = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]];
  else p = [[x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1]];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(p.flat(), 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.computeBoundingSphere();
  return g;
}

// WP52（2026-12-09）: small: true なら、組 cg の絵を小さい物（manifest の cg.small_dir。既定 's/'。同じ名前で縦横 1/8）で読む（最初の画面と一緒に読むため）。
//   戻り値の st.upgrade({ renderer, tick }) で本番の絵を読み、1 コマに 1 枚ずつ GPU に上げてから差し替える（形・色の倍率・かすみは同じ＝細かくなるだけ）。
//   小さい絵が無い組（small_dir の絵が読めない）は、本番の絵で読む（今までどおり）。
export async function loadOutside3d({ scene, room, config = {}, qs = null, small = false, aniso = 0 } = {}) {
  if (Number(aniso) > 0) TEX_ANISO = Math.round(Number(aniso)); // WP52
  const q = qs || new URLSearchParams(typeof location !== 'undefined' ? location.search : '');
  const c = Object.assign({}, DEF, (config && config.outside3d) || {});
  c._blur = blurOf(c, q); // WP58
  const st = { enabled: false, reason: '', dirs: [], layers: [], verts: 0, tris: 0, hidden: [], ms: 0, cfg: c };
  if (!config || !config.outside3d || config.outside3d.on === false) { st.reason = 'config.json に outside3d が無い（今の景色の板のまま）'; return st; }
  if (q.get('outside') === 'flat') { st.reason = '?outside=flat（今の景色の板のまま）'; return st; }
  const t0 = performance.now();
  const real = q.get('outside') === 'real'; // WP41: 実写の西の組
  const plate = q.get('outside') === 'plate'; // WP43: 西を 1 枚の実写の板にした組
  const photo = q.get('outside') === 'photo'; // WP45: 奥の実写 1 枚＋切り抜いた板（電柱・電線・右手前の建物）
  const cgq = q.get('outside') === 'cg'; // WP49: Blender で組んで焼いた街
  const dir = String(cgq ? (c.cg_dir || './outside_cg/') : photo ? (c.photo_dir || './outside3d_photo/') : plate ? (c.plate_dir || './outside3d_plate/') : real ? (c.real_dir || './outside3d_real/') : c.dir).replace(/\/?$/, '/');
  st.set = cgq ? 'cg' : photo ? 'photo' : plate ? 'plate' : real ? 'real' : 'default'; st.dir = dir;
  const res = await fetch(dir + c.manifest, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${c.manifest} HTTP ${res.status}`);
  const man = await res.json();
  if (man.cg) return loadCg({ man, dir, c, st, room, scene, t0, small }); // WP49: 焼いた街の組（grid は無い）。WP52: small
  const gres = await fetch(dir + man.grid);
  if (!gres.ok) throw new Error(`${man.grid} HTTP ${gres.status}`);
  // スマホ用の共有ページ（Artifact）は .bin を置けないので base64 の文字で置く
  const buf = /\.b64\.txt$/.test(man.grid) ? await (async () => { const bin = atob((await gres.text()).replace(/\s+/g, '')); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8.buffer; })() : await gres.arrayBuffer();
  // 隠す古いノードと、その材の env_emit（映り込みの中だけ明るくする倍率）を引き継ぐ
  const v2 = man.version >= 2 && man.far && man.far.type === 'pano';
  const hideRe = new Set(c.hide || (v2 ? ['deco_outside_W', 'deco_outside_N', 'deco_outside_S', 'deco_outside_E'] : ['deco_outside_W', 'deco_outside_N']));
  const olds = [];
  if (room) room.traverse((o) => { if (hideRe.has(o.name) || hideRe.has(o.userData && o.userData.name)) olds.push(o); });
  let envEmit = num(c.env_emit, NaN);
  if (!Number.isFinite(envEmit)) {
    for (const o of olds) o.traverse((m) => { if (!Number.isFinite(envEmit) && m.isMesh) { const mt = [].concat(m.material)[0]; const k = mt && mt.userData && mt.userData.v2 && Number(mt.userData.v2.envEmit); if (k > 0) envEmit = k; } });
    if (!Number.isFinite(envEmit)) envEmit = 1;
  }
  const lin = new THREE.Color().setRGB(c.haze[0] / 255, c.haze[1] / 255, c.haze[2] / 255, THREE.SRGBColorSpace);
  const gain = num(c.gain, DEF.gain);
  const shared = { uO3Haze: { value: new THREE.Vector3(lin.r, lin.g, lin.b) }, uO3HazeM: { value: num(c.haze_m, DEF.haze_m) }, uO3HazeMax: { value: num(c.haze_max, DEF.haze_max) }, uO3HazeStart: { value: num(c.haze_start, 0) }, uO3Blur: { value: blurOf(c, q).bias }, uO3Wash: { value: blurOf(c, q).wash }, ...splitUniforms(c) };
  const loader = new THREE.TextureLoader();
  const texCache = new Map();
  const tex = (name, srgb = true, wrapS = THREE.ClampToEdgeWrapping) => {
    const key = name + '|' + wrapS;
    if (!texCache.has(key)) texCache.set(key, loadTex(loader, dir + name, srgb).then((t) => { t.wrapS = wrapS; t.wrapT = THREE.ClampToEdgeWrapping; return t; }));
    return texCache.get(key);
  };
  const group = new THREE.Group(); group.name = 'deco_outside3d'; group.userData.name = 'deco_outside3d';
  const mark = (mesh, mat) => {
    mat.userData.v2 = { kind: 'emit_tex', envEmit, outside3d: true }; // reflect.js・floorrefl.js の env_emit、sun.js の「影を落とさない」
    mesh.layers.enable(0); for (let k = 10; k < 32; k++) mesh.layers.enable(k); // 床の映り込み（部屋ごとの層 10〜）にも写す
    mesh.raycast = () => {}; // 扉・収納を押す判定・床を選ぶ判定に関わらせない（重くしない）
    mesh.castShadow = false; mesh.receiveShadow = false;
  };
  const cut = num(c.cut, 1.25);
  if (v2) { // WP36: 奥は 1 枚のパノラマ。古い箱の 4 面と同じ四角に描く（深さは書かない）
    const F = man.far, farTex = await tex(F.tex, true);
    const farMat = makeMaterial({ map: farTex, transparent: false, gain, shared, far: {
      type: 'pano', C0: v3(F.C0), R: F.R, f: F.f, cy: F.cy, yawMax: F.yaw_max, pxDeg: F.px_per_deg, w: F.size[0], h: F.size[1],
    } });
    for (const [nm, ax] of [['W', [-1, 0, 0]], ['N', [0, 0, -1]], ['S', [0, 0, 1]], ['E', [1, 0, 0]]]) {
      const fm = new THREE.Mesh(farPlane(man.box_m, ax), farMat);
      fm.name = `deco_outside3d_far_${nm}`; fm.userData.name = fm.name; mark(fm, farMat);
      group.add(fm);
    }
    st.far = { type: 'pano', C0: F.C0, R: F.R, yaw: [F.yaw_max, F.yaw_max - F.size[0] / F.px_per_deg] };
  }
  for (const d of man.dirs) {
    if (!v2) {
      const farTex = await tex(d.far.tex, true);
      const farMat = makeMaterial({ map: farTex, transparent: false, gain, shared, far: {
        C: v3(d.C), axis: v3(d.axis), right: v3(d.right), up: v3(d.up), f: d.f, cx: man.cx, cy: man.cy, w: man.image[0], h: man.image[1], dist: d.far.dist_m,
      } });
      const fm = new THREE.Mesh(farPlane(man.box_m, d.axis), farMat);
      fm.name = `deco_outside3d_${d.name}_far`; fm.userData.name = fm.name; mark(fm, farMat);
      group.add(fm);
    }
    st.dirs.push({ name: d.name, C: d.C, f: d.f });
    for (const L of [...d.layers].sort((a, b) => a.order - b.order)) {
      const [map, alpha] = await Promise.all([tex(L.tex, true), tex(L.alpha, false)]);
      const { g, verts, tris } = buildLayerGeometry(man, d, L, buf, cut);
      const mat = makeMaterial({ map, alphaMap: alpha, transparent: true, gain: gain * num(L.gain, 1), shared }); // WP43: 層ごとの明るさの倍率（manifest の L.gain。plate の板だけが持つ。無ければ 1）
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = `deco_outside3d_${L.id}`; mesh.userData.name = mesh.name;
      mesh.renderOrder = L.order; // ガラス（renderOrder 0）より先に描く（窓のガラスの色が景色に掛かるように）
      mark(mesh, mat);
      group.add(mesh);
      st.layers.push({ id: L.id, verts, tris, z: [L.zmin, L.zmax] }); st.verts += verts; st.tris += tris;
    }
  }
  for (const o of olds) { o.visible = false; st.hidden.push(o.name); }
  (room || scene).add(group);
  group.updateMatrixWorld(true);
  st.enabled = true; st.group = group; st.envEmit = envEmit; st.ms = Math.round(performance.now() - t0);
  // 確かめ用: 明るさの倍率・かすみ（最大の割合・何 m で 63% まで寄るか）をその場で変える
  st.setGain = (g) => { for (const o of group.children) o.material.color.setScalar(g); st.gain = g; };
  st.setHaze = (max, m) => { if (Number.isFinite(max)) shared.uO3HazeMax.value = max; if (Number.isFinite(m)) shared.uO3HazeM.value = m; };
  st.setPass = passSetter(shared, c); st.screenBlur = c._blur.sb; st.blurPx = c._blur.qpx; // WP61
  Object.assign(st, skySetter(shared)); // WP62
  st.gain = gain;
  return st;
}

// ---------------------------------------------------------------- WP49（2026-12-08）: 組 cg（Blender で組んで焼いた街）
// manifest version 3: { box_m, far（WP36 と同じパノラマ。enc = 絵の明るさの倍率）, cam_far_m, cg: { mesh, gain, render_order, groups: [{ id, verts, tris, pos_off, uv_off, idx_off, idx, center, half, tex, enc }] } }
//   形（cg.bin）: まとまりごとに 位置 Int16×3（−1〜1 に正規化。mesh.position = center・mesh.scale = half で戻す）・UV Uint16×2（0〜1）・三角形の番号（u16|u32）。
//   スマホ用の共有ページは .bin を置けないので mesh を 'cg.bin.b64.txt'（base64 の文字）にした manifest を使う（work/outside_cg/export_cg.py が phone/ に書く）。
//   材は今の層と同じ makeMaterial（MeshBasic・かすみ）。明るさ = 絵 × enc × cg.gain × config の gain（AgX の前）。光の計算はしない。
//   奥の面（深さを書かない・renderOrder 0）の後に描くため renderOrder は cg.render_order（1）。網は room の子・mark は今の層と同じ（映り込み・床の映り込み・影を落とさない・押す判定に関わらない）。
// WP52: gzUrl（manifest の cg.mesh_gz。gzip してから base64 にした物）があり、ブラウザが gzip を戻せるならそちらを読む（スマホの最初の画面の前に読むので小さく。1.0MB → 0.5MB）
const b64u8 = (txt) => { const bin = atob(txt.replace(/\s+/g, '')); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; };
async function fetchBin(url, gzUrl = null) {
  if (gzUrl && typeof DecompressionStream === 'function') {
    try {
      const g = await fetch(gzUrl);
      if (g.ok) return await new Response(new Blob([b64u8(await g.text())]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    } catch (e) { console.warn('窓の外の形（gzip）を戻せない。gzip なしで読む', e); }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  if (/\.b64\.txt$/.test(url)) { const bin = atob((await r.text()).replace(/\s+/g, '')); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8.buffer; }
  return r.arrayBuffer();
}

async function loadCg({ man, dir, c, st, room, scene, t0, small = false }) {
  st.set = 'cg';
  const hideRe = new Set(c.hide || ['deco_outside_W', 'deco_outside_N', 'deco_outside_S', 'deco_outside_E']);
  const olds = [];
  if (room) room.traverse((o) => { if (hideRe.has(o.name) || hideRe.has(o.userData && o.userData.name)) olds.push(o); });
  let envEmit = num(c.env_emit, NaN);
  if (!Number.isFinite(envEmit)) {
    for (const o of olds) o.traverse((m) => { if (!Number.isFinite(envEmit) && m.isMesh) { const mt = [].concat(m.material)[0]; const k = mt && mt.userData && mt.userData.v2 && Number(mt.userData.v2.envEmit); if (k > 0) envEmit = k; } });
    if (!Number.isFinite(envEmit)) envEmit = 1;
  }
  const lin = new THREE.Color().setRGB(c.haze[0] / 255, c.haze[1] / 255, c.haze[2] / 255, THREE.SRGBColorSpace);
  const gain = num(c.gain, DEF.gain);
  // WP49 c5: かすみは外の CG の物（outside3d.json の cg.haze: { max, m, start }）を優先。start（m）より近い所はかすませない
  const HZ = (man.cg && man.cg.haze) || {};
  const shared = { uO3Haze: { value: new THREE.Vector3(lin.r, lin.g, lin.b) }, uO3HazeM: { value: num(HZ.m, num(c.haze_m, DEF.haze_m)) }, uO3HazeMax: { value: num(HZ.max, num(c.haze_max, DEF.haze_max)) }, uO3HazeStart: { value: num(HZ.start, num(c.haze_start, 0)) }, uO3Blur: { value: c._blur.bias }, uO3Wash: { value: c._blur.wash }, ...splitUniforms(c) };
  const loader = new THREE.TextureLoader();
  const tex = (name) => loadTex(loader, dir + name, true).then((t) => { t.wrapS = THREE.ClampToEdgeWrapping; t.wrapT = THREE.ClampToEdgeWrapping; return t; });
  const group = new THREE.Group(); group.name = 'deco_outside3d'; group.userData.name = 'deco_outside3d';
  const mark = (mesh, mat) => {
    mat.userData.v2 = { kind: 'emit_tex', envEmit, outside3d: true };
    mesh.layers.enable(0); for (let k = 10; k < 32; k++) mesh.layers.enable(k);
    mesh.raycast = () => {};
    mesh.castShadow = false; mesh.receiveShadow = false;
  };
  const C = man.cg, F = man.far;
  // WP52: 小さい絵（small）の置き場。読めなければ本番の絵
  const sdir = small ? String(C.small_dir || 's/').replace(/\/?$/, '/') : '';
  const alphaTex = (name) => loadTex(loader, dir + name, false).then((t) => { t.wrapS = THREE.ClampToEdgeWrapping; t.wrapT = THREE.ClampToEdgeWrapping; return t; });
  const pick = (load, name) => (sdir ? load(sdir + name).catch(() => { st.smallMiss = (st.smallMiss || 0) + 1; return load(name); }) : load(name));
  // 形と絵を並べて読む
  const [buf, farTex, maps, alphas] = await Promise.all([
    fetchBin(dir + C.mesh, C.mesh_gz ? dir + C.mesh_gz : null), // WP52: mesh_gz
    F ? pick(tex, F.tex) : Promise.resolve(null),
    Promise.all(C.groups.map((g) => pick(tex, g.tex))),
    // WP49 c6: 透明の切り抜きのあるまとまり（trees の葉の板）は白黒の絵 g.alpha も読む（色の絵とは別。sRGB にしない）
    Promise.all(C.groups.map((g) => (g.alpha ? pick(alphaTex, g.alpha) : null))),
  ]);
  const mats = []; // WP52: まとまりごとの材（st.upgrade で絵を差し替える）
  let farMatRef = null;
  const k0 = num(C.gain, 1);
  if (F) {
    const farMat = makeMaterial({ map: farTex, transparent: false, gain: gain * k0 * num(F.enc, 1), shared, far: {
      type: 'pano', C0: v3(F.C0), R: F.R, f: F.f, cy: F.cy, yawMax: F.yaw_max, pxDeg: F.px_per_deg, w: F.size[0], h: F.size[1],
    } });
    farMat.userData.o3k = k0 * num(F.enc, 1);
    farMatRef = farMat;
    for (const [nm, ax] of [['W', [-1, 0, 0]], ['N', [0, 0, -1]], ['S', [0, 0, 1]], ['E', [1, 0, 0]]]) {
      const fm = new THREE.Mesh(farPlane(man.box_m, ax), farMat);
      fm.name = `deco_outside3d_far_${nm}`; fm.userData.name = fm.name; mark(fm, farMat);
      group.add(fm);
    }
    { // 上の面も描く（屋根の無い西のバルコニーから真上を見ると、4 面の外＝何も描かない所が見えるため。色はパノラマの上の端＝空）
      const [x0, x1] = man.box_m.x, [z0, z1] = man.box_m.z, y1 = man.box_m.y[1];
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1], 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      g.setIndex([0, 1, 2, 0, 2, 3]); g.computeBoundingSphere();
      const fm = new THREE.Mesh(g, farMat); fm.name = 'deco_outside3d_far_T'; fm.userData.name = fm.name; mark(fm, farMat);
      group.add(fm);
    }
    st.far = { type: 'pano', C0: F.C0, R: F.R, yaw: [F.yaw_max, F.yaw_max - F.size[0] / F.px_per_deg] };
  }
  const ro = num(C.render_order, 1);
  C.groups.forEach((g, i) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Int16Array(buf, g.pos_off, g.verts * 3), 3, true));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Uint16Array(buf, g.uv_off, g.verts * 2), 2, true));
    geo.setIndex(new THREE.BufferAttribute(g.idx === 'u32' ? new Uint32Array(buf, g.idx_off, g.tris * 3) : new Uint16Array(buf, g.idx_off, g.tris * 3), 1));
    geo.computeBoundingBox(); geo.computeBoundingSphere();
    const k = k0 * num(g.enc, 1);
    const mat = makeMaterial({ map: maps[i], alphaMap: alphas[i], transparent: false, gain: gain * k, shared });
    if (alphas[i]) mat.alphaTest = num(g.alpha_test, 0.5); // 葉の板: 切り抜き（0.5 で捨てる・両面は makeMaterial の DoubleSide のまま）
    if (alphas[i] && c._blur.bias > 0) { mat.alphaTest = Math.min(mat.alphaTest, 0.3); mat.alphaToCoverage = true; } // WP58: ぼかした切り抜きのふちを柔らかく（MSAA の覆い）
    mat.userData.o3k = k;
    mats[i] = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.fromArray(g.center); mesh.scale.fromArray(g.half);
    mesh.name = `deco_outside3d_cg_${g.id}`; mesh.userData.name = mesh.name;
    mesh.renderOrder = ro; // 奥のパノラマの面（深さを書かない）より後に描く
    mark(mesh, mat);
    group.add(mesh);
    st.layers.push({ id: 'cg_' + g.id, verts: g.verts, tris: g.tris }); st.verts += g.verts; st.tris += g.tris;
  });
  for (const o of olds) { o.visible = false; st.hidden.push(o.name); }
  (room || scene).add(group);
  group.updateMatrixWorld(true);
  st.enabled = true; st.group = group; st.envEmit = envEmit; st.ms = Math.round(performance.now() - t0);
  st.camFar = num(man.cam_far_m, 0); // viewer.js: カメラの far をこれ以上にする（遠い建物・地面が切れないように）
  st.setGain = (g2) => { for (const o of group.children) o.material.color.setScalar(g2 * num(o.material.userData.o3k, 1)); st.gain = g2; };
  st.setPass = passSetter(shared, c); st.screenBlur = c._blur.sb; st.blurPx = c._blur.qpx; // WP61
  Object.assign(st, skySetter(shared)); // WP62
  st.setHaze = (max, m, start) => { if (Number.isFinite(max)) shared.uO3HazeMax.value = max; if (Number.isFinite(m)) shared.uO3HazeM.value = m; if (Number.isFinite(start)) shared.uO3HazeStart.value = start; };
  st.gain = gain;
  // WP52: 小さい絵で読んだときは、本番の絵に差し替える道具（1 コマに 1 枚ずつ GPU に上げてから入れ替える。tick = 次のコマを待つ）
  st.small = !!sdir;
  st.upgrade = !sdir ? null : async ({ renderer = null, tick = null } = {}) => {
    const t1 = performance.now();
    const [farT, mapsT, alphasT] = await Promise.all([
      F ? tex(F.tex) : Promise.resolve(null),
      Promise.all(C.groups.map((g) => tex(g.tex))),
      Promise.all(C.groups.map((g) => (g.alpha ? alphaTex(g.alpha) : null))),
    ]);
    const jobs = [];
    if (farMatRef && farT) jobs.push([farMatRef, 'map', farT]);
    C.groups.forEach((g, i) => { if (mats[i] && mapsT[i]) jobs.push([mats[i], 'map', mapsT[i]]); if (mats[i] && alphasT[i]) jobs.push([mats[i], 'alphaMap', alphasT[i]]); });
    for (const [m, k, t] of jobs) {
      if (renderer) { try { renderer.initTexture(t); } catch (e) { /* 描くときに上げる */ } }
      const old = m[k]; m[k] = t; if (old && old !== t) old.dispose();
      if (tick) await tick();
    }
    st.small = false; st.upgradeMs = Math.round(performance.now() - t1);
    return jobs.length;
  };
  return st;
}
