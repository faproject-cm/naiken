// v2 の材の差し替え（2026-12-06 WP13）。
// glb の材は名前 `<材>@<頁>` だけを持つ（絵は埋め込まない）。それを materials.json の表から MeshBasicMaterial に作り直す:
//   色 = 繰り返しの絵（UV0 = TEXCOORD_0。channel 0）× 掛け色（color × tint を sRGB 0-255 で掛けて線形に直した物 = MeshBasicMaterial の color）
//   光 = その頁のライトマップ（UV1 = TEXCOORD_1。channel 1）。jpg は L / _lm_scale を sRGB の曲線で 8bit にした物なので、
//        colorSpace=SRGB で読むと線形の L / _lm_scale に戻る。
//   three r170 の MeshBasicMaterial は  indirectDiffuse = lightMap.rgb * lightMapIntensity * RECIPROCAL_PI  とπで割っている
//   （CDN の three@0.170.0/build/three.module.js の meshbasic の断片で確認）。Cycles の「拡散の光（色なし）」は
//   「色 × 光 = 見た目」の単位なので、lightMapIntensity = _lm_scale × π にして 1/π を打ち消す。→ 見た目 = 色 × L
//   発光（emit）の材はライトマップを掛けず emit の色で塗る。emit で tex もある材（窓の外の景色の板 deco_outside_* など）は、
//   絵をそのまま発光で貼る（ライトマップなし、color × tint を掛ける。emit が数ならその倍率で明るさを変える）。
//   磨りガラス glass_frost（と frost: true の材）は glass でも透明にせず、白く光る不透明の発光にする。
//   掛け色は 1 を超えてよい（tint に 255 を超える値が入っても切らない。three の Color は値を切らない）。
//   glass の材は半透明・両面・深さを書かない（光も掛けない）。窓の面（名前に _pane）は既定で不透明度 0.12（景色がはっきり見えるように）。
// DOM に依存しない buildMaterialsV2（node の試験からも呼ぶ）と、ブラウザで絵を読む applyMaterialsV2 に分けてある。
//
// WP22（2026-12-06）: ツヤのある材を MeshStandardMaterial で描く（浴槽・石調の壁・タイル・御影石・床のツヤ・映り込み・凹凸）。
//   ツヤのある材 = materials.json で normal か rough_tex がある、または rough < 0.7、または metal > 0（光る材・ガラス・磨りガラスは除く）。
//   拡散は今の MeshBasic と同じ「絵 × 掛け色 × ライトマップ」を emissive に入れ（明るさは今と同じ）、color は黒（金属は掛け色＝映り込みの色）。
//   そこへ部屋ごとの映り込み（envMap。reflect.js が箱に合わせて投影した PMREM を後から入れる）・normalMap・roughnessMap・roughness・metalness を掛ける。
//   それ以外の材は今の MeshBasic のまま（軽くするため）。basic: true（?basic・?lite）なら全部 MeshBasic（今までの描き方）。
//   ツヤの材ごとに同じ絵の MeshBasic（映り込みを切るときに差し替える物）も作り、info.basicOf(材) で引ける。
import * as THREE from 'three';

const WHITE = [255, 255, 255];
const GLASS_OPACITY = 0.2;      // materials.json に opacity が無いときのガラスの不透明度（扉・吊り戸棚のガラス。指示: 0.15〜0.25）
const PANE_OPACITY = 0.12;      // 窓の面（メッシュの名前に _pane）のガラス。空の色を少し映す程度（指示: 0.1〜0.15）
const PANE_COLOR = [200, 212, 224]; // 窓のガラスで materials.json に color が無いときの色（わずかに青灰）
// WP48c（2026-12-09）: 窓の面のガラスの「白い膜」を、正面から見る所で薄く・斜めほど今のままにする（フレネルのまね）。
//   窓の面は MeshBasic の一様な色を不透明度 0.12（仕上げのとき × 0.2）で重ねていて、向きに関係なく外の景色に同じ量の白っぽい色が足されていた。
//   tools/window_probe.mjs で測ると、LD の大窓の前で外の所の明るさの SD がガラスを隠した時の 0.93（斜め 0.92・洋室1 の北の窓 0.895）、彩度は 0.93〜0.78 倍。
//   外の CG を暗くする（viewer.js の WP48c）と、この膜の割合が増えて 0.87〜0.89 まで落ちる。
//   → 不透明度に  front + (1 − front) × (1 − |cosθ|)^p  を掛ける（θ = 面の向きと見る向きの角度。正面 = front 倍、真横から見ると今と同じ 1 倍）。
//   法線が無い面（長さ 0）は 1 倍（今のまま）。窓の面（kind 'glass'・pane）だけ。扉・戸棚のガラス（glass_refl）・磨りガラス・鏡は変えない
//   PANE_FILM.front・p は読み込みの前に変えられる（viewer.js の ?panefront=1 で今までどおり一様な膜。見比べ用）
export const PANE_FILM = { front: 0.3, p: 2.0 };
function paneFresnel(m) {
  const front = Math.min(1, Math.max(0, Number(PANE_FILM.front))), P = Math.max(0.5, Number(PANE_FILM.p) || 2);
  if (!(front < 1)) return m;
  const u = { value: front }; // viewer.js の自動露出の測りでは 1（今までと同じ膜）にして測る（WP48c の outsideRaw）
  m.userData.v2.paneU = u;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.v2PaneFront = u;
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying float vPaneCos;')
      .replace('#include <project_vertex>', `#include <project_vertex>
	{ vec3 pn = normalMatrix * normal; float pl = length( pn ); vPaneCos = pl > 1e-6 ? abs( dot( pn / pl, normalize( -mvPosition.xyz ) ) ) : 0.0; }`);
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vPaneCos;\nuniform float v2PaneFront;')
      .replace('#include <alphamap_fragment>', `#include <alphamap_fragment>
	diffuseColor.a *= v2PaneFront + ( 1.0 - v2PaneFront ) * pow( 1.0 - clamp( vPaneCos, 0.0, 1.0 ), ${P.toFixed(2)} );`);
  };
  m.customProgramCacheKey = () => `v2pane_wp48c_${front}_${P}`;
  m.userData.v2.paneFront = front;
  return m;
}
// WP33（12/07）: 扉・戸棚のガラス（glass の材で窓の面でない物。LD の扉・子扉、キッチンの吊り戸棚）は、映り込みのあるガラスとして描く（kind 'glass_refl'）。
//   今までは MeshBasic の不透明度 0.2（仕上げのとき × 0.2 = 0.04）でほぼ素通しになり、子扉の細いガラスの向こうの床の太陽の照り返しが白く光る棒に見えた。
//   実写（IMG_8773 の LD の扉）のガラスは暗めの灰色で、まわりが映り込んでいる程度。→ MeshStandard（color 黒・粗さ 0.05・金属 0。映り込みはフレネルで
//   斜めほど強い）にし、重ね方を「映り込み + 後ろ × (1 − 不透明度)」にする（blendSrc = One・blendDst = OneMinusSrcAlpha。映り込みは不透明度で薄めない）。
//   後ろの透け方は DOOR_GLASS_OPACITY（materials.json の opacity があればそれ）。太陽は受けない。映り込み（envMap）は reflect.js が部屋ごとに入れる。
//   仕上げのときの × glass（post.js）は掛けない（窓の面のための値。kind が違う）。?basic・?lite（映り込みを切る段）は同じ重ね方の暗いガラス（映り込みなし）。
//   0.4 はキッチンの吊り戸棚の実写（IMG_8629）に合わせた値: ガラス越しの棚の中の明るさ ÷ 下のタイル が 実写 0.50〜0.57、0.5 で 0.42・0.4 で 0.52・0.3 で 0.61（今まで 1.10）。
//   LD の扉の実写（IMG_8773）が暗いのは、閉じた扉の向こうが暗い廊下だから（ガラスそのものは素通しに近い）。
const DOOR_GLASS_OPACITY = 0.4;
const DOOR_GLASS_ROUGH = 0.05;
// 磨りガラス（浴室の窓など）: 透けない白く光る面として描く（発光の扱い。透明にしない）。materials.json で frost: true を付けた材も同じ
const FROST_KEYS = ['glass_frost'];
// 窓の面か: 自分か親の名前に「_pane」（後ろに英字が続かない。deco_hall_panel などは除く）
const isPane = (o) => { for (let x = o; x; x = x.parent) if (/_pane(?![a-z])/i.test((x.userData && x.userData.name) || x.name || '')) return true; return false; };

// sRGB 0-255 の [r,g,b] → 線形の THREE.Color
function srgb(c, fb = WHITE) {
  const a = Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every((v) => Number.isFinite(Number(v))) ? c : fb;
  return new THREE.Color().setRGB(Number(a[0]) / 255, Number(a[1]) / 255, Number(a[2]) / 255, THREE.SRGBColorSpace);
}

// 掛け色: color × tint を sRGB 0-255 のまま掛けてから線形に直す（Blender 側の materials.json の _formula
// 「srgb_to_linear(color×tint/255)」と同じ。tint が白なら color をそのまま線形にしたのと同じ）
function srgbMul(color, tint) {
  const c = Array.isArray(color) && color.length >= 3 ? color : WHITE, t = Array.isArray(tint) && tint.length >= 3 ? tint : WHITE;
  return srgb([0, 1, 2].map((i) => (Number(c[i]) * Number(t[i])) / 255));
}

// 材の名前 `<材>@<頁>` を分ける。@ が無ければ頁なし
export function splitName(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('@');
  return i < 0 ? { key: s, page: null } : { key: s.slice(0, i), page: s.slice(i + 1) || null };
}

// 繰り返しの絵の設定（ミップマップ＋異方性で、斜めに見てもちらつかないように）
function setupRepeat(t, maxAniso) {
  t.channel = 0;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = false;               // glTF の UV は左上が原点（GLTFLoader と同じ扱い）
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.anisotropy = maxAniso;
  return t;
}
// 法線・粗さの絵の設定（色ではないので NoColorSpace。ほかは繰り返しの絵と同じ）
function setupData(t, maxAniso) {
  setupRepeat(t, maxAniso);
  t.colorSpace = THREE.NoColorSpace;
  return t;
}
// ライトマップの設定（島の境のにじみ・黒い線を出さないよう、ミップマップは作らず LinearFilter）
function setupLightmap(t) {
  t.channel = 1;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.colorSpace = THREE.SRGBColorSpace; // WP35: KTX2 も同じ（L / lm_scale を sRGB の曲線で符号化した物。「光だから NoColorSpace」にはしない）
  t.flipY = false;               // lm.py は Blender の行順を上下反転して保存している＝glTF の UV（左上原点）にそのまま合う
  t.generateMipmaps = false;
  // WP35: ミップの入った KTX2（work/lm_size で島の外を埋めてから作った物）はミップを使う。それ以外は今までどおりミップなし
  t.minFilter = t.isCompressedTexture && t.mipmaps && t.mipmaps.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  return t;
}
// WP35: GPU の形式の名前（確かめ用。KTX2 を端末がどの形式に変えたか）
const GPU_FMT = new Map([[THREE.RGBA_ASTC_4x4_Format, 'ASTC 4x4'], [THREE.RGBA_BPTC_Format, 'BC7'], [THREE.RGB_ETC2_Format, 'ETC2'], [THREE.RGBA_ETC2_EAC_Format, 'ETC2 EAC'],
  [THREE.RGB_ETC1_Format, 'ETC1'], [THREE.RGBA_S3TC_DXT1_Format, 'BC1'], [THREE.RGBA_S3TC_DXT5_Format, 'BC3'], [THREE.RGB_PVRTC_4BPPV1_Format, 'PVRTC'], [THREE.RGBAFormat, 'RGBA8（圧縮なし）']]);
// GPU に載る大きさ（バイト）: 圧縮の絵はミップを全部足す。JPG などの絵は RGBA8 × 幅 × 高さ（ライトマップはミップなし）
export function lmBytes(t) {
  if (!t) return 0;
  if (t.isCompressedTexture && t.mipmaps) return t.mipmaps.reduce((s, m) => s + (m.data ? m.data.byteLength : 0), 0);
  const im = t.image; return im && im.width ? im.width * im.height * 4 * (t.generateMipmaps ? 4 / 3 : 1) : 0;
}

// 絵の繰り返し（WP22 の追加）: materials.json の uv_repeat（= size_m_glb / size_m。WP21 の apply_tex_v3.py が書く）。
// glb の UV0 が古い size_m（size_m_glb）で作られているとき、色・法線・粗さの3枚を UV0 × uv_repeat で貼る（ライトマップには掛けない）。
// f8 からは UV0 が新しい size_m で作られて uv_repeat は 1 の予定。無い・数でない・0 以下なら 1。数1つなら縦横同じ
export function uvRepeat(spec) {
  const r = spec ? spec.uv_repeat : null;
  const a = Array.isArray(r) ? r : r !== null && r !== undefined && r !== '' && Number.isFinite(Number(r)) ? [r, r] : null;
  return a && a.length >= 2 && [a[0], a[1]].every((v) => Number.isFinite(Number(v)) && Number(v) > 0) ? [Number(a[0]), Number(a[1])] : [1, 1];
}

// ---- ツヤのある材（WP22）----
export const GLOSS_ROUGH = 0.7; // rough がこれ未満ならツヤのある材
const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v));
// ツヤのある材か（normal・rough_tex がある／rough < 0.7／metal > 0）
export function isGloss(spec) {
  if (!spec) return false;
  const r = num(spec.rough), m = num(spec.metal);
  return !!(spec.normal || spec.rough_tex || (Number.isFinite(r) && r < GLOSS_ROUGH) || (Number.isFinite(m) && m > 0));
}
// WP33: ライトマップを滑らかに読む（3次の B スプライン。双線形の読み 4 回で 4×4 の画素を混ぜる）。
//   ライトマップは画素が粗い（1 画素 1〜2cm）ので、双線形のままだと影の縁・角に段々（画素の四角）が出て「境目が汚い」に見えた。
//   読むのは前後 2 画素までなので、島のすき間（焼きの余白）が 2 画素以上あればとなりの島の色は混ざらない。
export const LM_BICUBIC = `
vec4 v2LmTex( sampler2D t, vec2 uv ) {
	vec2 sz = vec2( textureSize( t, 0 ) );
	vec2 p = uv * sz - 0.5, i = floor( p ), f = p - i, f2 = f * f, f3 = f2 * f;
	vec2 w0 = ( 1.0 - 3.0 * f + 3.0 * f2 - f3 ) / 6.0, w1 = ( 4.0 - 6.0 * f2 + 3.0 * f3 ) / 6.0;
	vec2 w2 = ( 1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3 ) / 6.0, w3 = f3 / 6.0;
	vec2 g0 = w0 + w1, g1 = w2 + w3;
	vec2 h0 = ( i - 0.5 + w1 / g0 ) / sz, h1 = ( i + 1.5 + w3 / g1 ) / sz;
	return g0.y * ( g0.x * texture2D( t, h0 ) + g1.x * texture2D( t, vec2( h1.x, h0.y ) ) )
	     + g1.y * ( g0.x * texture2D( t, vec2( h0.x, h1.y ) ) + g1.x * texture2D( t, h1 ) );
}
`;
export const LM_SMOOTH = { on: true }; // false で今までどおり双線形（確かめ用。読み込みの前に決める）
// MeshBasicMaterial（ライトマップのある材）のライトマップの読みを v2LmTex に替える
export function patchLmBasic(m) {
  if (!LM_SMOOTH.on || !m || !m.isMeshBasicMaterial || !m.lightMap) return m;
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = LM_BICUBIC + sh.fragmentShader.replace('vec4 lightMapTexel = texture2D( lightMap, vLightMapUv );', 'vec4 lightMapTexel = v2LmTex( lightMap, vLightMapUv );');
  };
  m.customProgramCacheKey = () => 'v2lmb';
  m.userData.v2lmSmooth = true;
  return m;
}
// ライトマップを emissive に掛ける（MeshBasicMaterial と同じ式。強さは _lm_scale×π にしてある）。WP33: 滑らかに読む（v2LmTex）
const LM_EMIT = `
#ifdef USE_LIGHTMAP
	totalEmissiveRadiance *= v2LmTex( lightMap, vLightMapUv ).rgb * lightMapIntensity * RECIPROCAL_PI;
#endif`;
const LM_EMIT_PLAIN = LM_EMIT.replace('v2LmTex( lightMap, vLightMapUv )', 'texture2D( lightMap, vLightMapUv )');
// 視差補正つきの映り込み（箱に合わせた投影）。世界座標は頂点の段で渡す（画素ごとに inverse(viewMatrix) を計算しない）。
// 点が箱の外のときは補正しない。
const BOX_FN = `
uniform vec3 probePos;
uniform vec3 boxMin;
uniform vec3 boxMax;
varying vec3 vBoxWorld;
vec3 boxCorrect( vec3 rd ) {
	vec3 wp = vBoxWorld;
	if ( any( lessThan( wp, boxMin - 0.1 ) ) || any( greaterThan( wp, boxMax + 0.1 ) ) ) return rd;
	vec3 d = vec3( abs( rd.x ) < 1e-4 ? 1e-4 : rd.x, abs( rd.y ) < 1e-4 ? 1e-4 : rd.y, abs( rd.z ) < 1e-4 ? 1e-4 : rd.z );
	vec3 t1 = ( boxMax - wp ) / d;
	vec3 t2 = ( boxMin - wp ) / d;
	vec3 tf = max( t1, t2 );
	float t = max( min( min( tf.x, tf.y ), tf.z ), 0.0 );
	return normalize( wp + d * t - probePos );
}
`;
const ENV_CHUNK = (THREE.ShaderChunk.envmap_physical_pars_fragment || '').replace('#ifdef USE_ENVMAP', '#ifdef USE_ENVMAP\n' + BOX_FN).replace(
  'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );',
  'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );\n\t\t\treflectVec = boxCorrect( reflectVec );');
// three のバージョンで文字列が変わったら箱の補正なしで動く
export const BOX_OK = ENV_CHUNK.includes('boxCorrect( reflectVec )') && ENV_CHUNK.includes('uniform vec3 probePos');
const WORLD_V = '#include <worldpos_vertex>\n#ifdef USE_ENVMAP\n\tvBoxWorld = worldPosition.xyz;\n#endif';

// MeshStandardMaterial に「ライトマップを emissive に掛ける」と（probe があれば）「箱に合わせた映り込み」を入れる。
//   probe: { pos:[x,y,z], min:[…], max:[…] }（m）。material.clone() では受け継がれないので、写した材にも呼ぶ。
// WP26: 太陽の照り返し（DirectionalLight の鏡面）だけ粗さの下限を上げる（sun.js が値を入れる。全部のツヤの材で共通の uniform）。
//   映り込み（envMap）の計算の前に元の粗さへ戻すので、映り込みの鋭さは変わらない。0 なら何もしない
// WP33（12/07）: 太陽の照り返しの明るさの上限（v2SunMax。線形の明るさ・露出を掛ける前。0 なら上限なし。sun.js が config.json の sun.max を入れる）。
//   床の粗さだと照り返しの芯が日だまりの約 100 倍（131）になり、まぶしさ（ブルーム。しきい値 1.8）で白く光る棒・にじみになっていた
//   （LD の子扉の細いガラス越し）。上限を掛けても芯は白く飛ぶ（トーンマップで白になる 3 前後）ので、照り返しの形・位置は変わらない。色は保つ（いちばん強い色で割る）
export const sunUniforms = { v2SunRough: { value: 0 }, v2SunMax: { value: 0 } };
const SUN_ROUGH = '#include <lights_fragment_begin>';
const SUN_ROUGH_PATCH = 'float v2RoughKeep = material.roughness;\n\tmaterial.roughness = max( material.roughness, v2SunRough );\n#include <lights_fragment_begin>\n\tmaterial.roughness = v2RoughKeep;';
const SUN_CAP = '#include <lights_fragment_end>';
const SUN_CAP_PATCH = '#include <lights_fragment_end>\n\t{ float v2sm = max( max( reflectedLight.directSpecular.r, reflectedLight.directSpecular.g ), reflectedLight.directSpecular.b );\n\t  if ( v2SunMax > 0.0 && v2sm > v2SunMax ) reflectedLight.directSpecular *= v2SunMax / v2sm; }';
// 太陽を受けない材: 直接光（ツヤの材に入る直接光は太陽だけ）を 0 にする。映り込み（envMap）・焼いた光（emissive）はそのまま
const NO_SUN = '#include <lights_fragment_end>';
const NO_SUN_PATCH = '#include <lights_fragment_end>\n\treflectedLight.directDiffuse = vec3( 0.0 );\n\treflectedLight.directSpecular = vec3( 0.0 );';

// WP30: 床の平面の映り込み（floorrefl.js が毎コマ、床で折り返したカメラで描いた絵）。ツヤの床の材の映り込み（envMap の分）をこの絵に置き換える。
//   全部の床の材で共通の uniform。v2PlanarOn = 0 のときは今までどおり（箱に合わせた映り込み）。
//   WP42: 絵の alpha（何も描いていない所 0）で、平面の映り込みと今までの映り込みを混ぜる（ぼかしは premultiplied で読んでから割る）。
export const planarUniforms = {
  tPlanar: { value: null }, v2PlanarOn: { value: 0 }, v2PlanarY: { value: 0 }, v2PlanarMat: { value: new THREE.Matrix4() },
  v2PlanarMix: { value: 1 }, v2PlanarBlur: { value: 0.08 }, v2PlanarWarp: { value: 0.04 }, v2PlanarR0: { value: 0.15 }, v2PlanarR1: { value: 0.4 },
  // 暗い物の映り込みを消す（明るい物＝窓・日だまり・照明だけ映す）。露出を掛けた後の映り込みの輝度が lo 以下は 0、hi 以上はそのまま（hi = 0 で切らない）
  v2PlanarExp: { value: 1 }, v2PlanarLo: { value: 0 }, v2PlanarHi: { value: 0 },
  // WP35 D: v2PlanarStretch = ぼかしの縦（画面の上下＝見る向き）の倍率（1 = 縦横同じ）。実写のニス塗りの床は、映り込みが見る向きに長く流れる。
  //   板ごとのずれは warp（geometryNormal は three r170 では法線の絵を掛けた後の向き＝板ごとのわずかな傾き。絵の傾きは 0.01〜0.02 と小さいので warp は大きめ）
  v2PlanarStretch: { value: 1 },
  // WP35 D: v2PlanarDist = 1 なら、ぼけを「床の点から映る物までの距離 t ÷（目から床の点まで ＋ t）」に比例させる（映る物が遠いほどぼける。実物の艶のある床と同じ）。
  //   t は反射の向きを部屋の箱（撮影点の箱＝boxMin・boxMax）の壁まで伸ばした長さ。0 なら今までどおり（距離によらない）
  v2PlanarDist: { value: 0 },
  // WP33: 平面の映り込みを使う床の範囲（今いる部屋の箱を少し広げた xz の箱: minX, minZ, maxX, maxZ）。外の床は今までの映り込み
  //   （floorrefl.js は部屋のまわりの物しか描かないので、その外の床に映すと壁が無く窓の外の景色の板だけが白く映った）
  v2PlanarBox: { value: new THREE.Vector4(-1e5, -1e5, 1e5, 1e5) },
  // WP42: 平面の映り込みの穴（何も描いていない所）の戻し先。≥ 0 = 今までの映り込みをこの粗さ以上で読む（強くぼかす）、< 0 = 映り込みなし。
  //   既定 −1（映り込みなし）: 88 か所で、穴の中の白い点 956px（今までの映り込みそのまま）→ 28px、境目の段差の平均 0.047 → 0.045。
  //   ぼかす案（粗さ 0.6〜1.0）は白い点 55〜88px・段差 0.048 で、LD から廊下を見ると穴の形の明るい四角がうっすら出た（work/match/wp42/）
  v2PlanarHole: { value: -1 },
  // WP42c: 平面の映り込みの範囲（v2PlanarBox）の外の床。0 = 今までの映り込み、0〜1 = 今までの映り込みをこの粗さ以上で読む（案B）、2 = 平面の映り込み（案A）。
  //   既定 0.8（案B）: 88 か所で範囲の外の白い形 1820px → 98px（案A 498・0.5 で 305・0.65 で 157）。開口の手前 2.5m → 部屋の中 1m を 10cm 刻みで歩いた
  //   1 歩ごとの明るさの差の最大（21 の道の平均）0.177 → 0.166（案A 0.180）。範囲の中（窓・日だまりの前の床）は変えない
  v2PlanarOut: { value: 0.8 },
  // WP42e: 穴を埋めるミップの段（ぼけの段 v2lod からの上乗せ）。0 以下 = 埋めない（v2PlanarHole どおり）。
  //   既定 5: 88 か所で穴の境の差（外が明るい・上位 5%）の平均 0.097 → 0.054、白い形 範囲の中 1032 → 940px・外 498 → 411px。
  //   段 2〜4 は境の差 0.042〜0.050 だが範囲の外の白い形が増えた（4 で +4px・2 で +56px。収納廊下の奥に白いにじみ）。弱め方は × alpha ÷ 0.5（× alpha ÷ 0.25 では白いにじみ、× alpha では境の差 0.066）
  v2PlanarFill: { value: 5 },
};
const PLANAR_AT = '#include <lights_fragment_maps>';
const PLANAR_PARS = 'vec4 v2PlanarFillTex( sampler2D t, vec2 uv, float l ) { return textureLod( t, uv, l ); }\nuniform float v2PlanarFill;\nuniform float v2PlanarOut;\nuniform float v2PlanarHole;\nuniform float v2PlanarStretch;\nuniform float v2PlanarDist;\nuniform sampler2D tPlanar;\nuniform vec4 v2PlanarBox;\nuniform float v2PlanarOn;\nuniform float v2PlanarY;\nuniform mat4 v2PlanarMat;\nuniform float v2PlanarMix;\nuniform float v2PlanarBlur;\nuniform float v2PlanarWarp;\nuniform float v2PlanarR0;\nuniform float v2PlanarR1;\nuniform float v2PlanarExp;\nuniform float v2PlanarLo;\nuniform float v2PlanarHi;\n';
const PLANAR_CODE = `#include <lights_fragment_maps>
#if defined( RE_IndirectSpecular ) && defined( USE_ENVMAP )
	float v2in = min( min( vBoxWorld.x - v2PlanarBox.x, v2PlanarBox.z - vBoxWorld.x ), min( vBoxWorld.z - v2PlanarBox.y, v2PlanarBox.w - vBoxWorld.z ) ); // 部屋のまわりの箱の内側への距離
	if ( v2PlanarOn > 0.5 && v2PlanarOut > 1.5 ) v2in = max( v2in, 1.0 ); // WP42c 案A: 範囲の外の床も平面の映り込み（穴は v2PlanarHole）
	#ifdef ENVMAP_TYPE_CUBE_UV
	if ( v2PlanarOn > 0.5 && v2PlanarOut > 0.0 && v2PlanarOut <= 1.0 ) { // WP42c 案B: 範囲の外の床は今までの映り込みを粗さ max( 粗さ, v2PlanarOut ) で読む（範囲の中は今までどおり。縁 0.4m でなめらかに）
		float v2ow = abs( vBoxWorld.y - v2PlanarY ) < 0.04 ? 1.0 - smoothstep( 0.0, 0.4, v2in ) : 1.0;
		if ( v2ow > 0.0 ) radiance = mix( radiance, textureCubeUV( envMap, envMapRotation * boxCorrect( inverseTransformDirection( reflect( - geometryViewDir, geometryNormal ), viewMatrix ) ), max( material.roughness, v2PlanarOut ) ).rgb * envMapIntensity, v2ow );
	}
	#endif
	if ( v2PlanarOn > 0.5 && abs( vBoxWorld.y - v2PlanarY ) < 0.04 && v2in > 0.0 ) { // WP33: 高さ 0.03 → 0.04（玄関の土間 −0.03m に立つと廊下の床 0m に映らなかった）・部屋のまわりの床だけ
		vec4 v2pc = v2PlanarMat * vec4( vBoxWorld, 1.0 );
		vec2 v2uv = v2pc.xy / max( v2pc.w, 1e-5 );
		vec3 v2fn = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz ); // 平らな床の法線（目の座標）
		v2uv += ( geometryNormal.xy - v2fn.xy ) * v2PlanarWarp;                  // 板の凹凸で少しゆがめる（法線の絵を掛けた向き＝板ごとの傾きで、板ごとにずれる）
		// 粗さでぼかす（粗さの絵は板ごとに違う＝板ごとにぼけ方が違う）。WP35: 映り込みの絵のミップを、ぼけの大きさ（横）に合った段で読み、
		//   縦（見る向き）には v2PlanarStretch 倍の長さに 4 点並べる（実写のニス塗りの床は映り込みが見る向きに流れる）。blur 0 なら今までどおり（段 0・1 点と同じ）
		float v2r = material.roughness * v2PlanarBlur;
		{ // WP35 D: 映る物までの距離でぼけを変える（v2PlanarDist）。反射の向き（世界）を部屋の箱の壁まで伸ばした長さ t
			vec3 v2V = normalize( vBoxWorld - cameraPosition ), v2Rd = vec3( v2V.x, - v2V.y, v2V.z );
			vec3 v2dd = vec3( abs( v2Rd.x ) < 1e-4 ? 1e-4 : v2Rd.x, abs( v2Rd.y ) < 1e-4 ? 1e-4 : v2Rd.y, abs( v2Rd.z ) < 1e-4 ? 1e-4 : v2Rd.z );
			vec3 v2tf = max( ( boxMax - vBoxWorld ) / v2dd, ( boxMin - vBoxWorld ) / v2dd );
			float v2t = max( min( min( v2tf.x, v2tf.y ), v2tf.z ), 0.0 ), v2dc = length( vBoxWorld - cameraPosition );
			v2r *= mix( 1.0, 2.0 * v2t / max( v2dc + v2t, 1e-3 ), v2PlanarDist ); // 2 倍: 目と映る物が同じくらいの距離のとき 1 倍
		}
		float v2lod = log2( max( v2r * float( textureSize( tPlanar, 0 ).x ), 1.0 ) );
		vec2 v2ry = vec2( 0.0, v2r * v2PlanarStretch );
		// WP42: 色と alpha（描いた所 1・何も描いていない所 0。floorrefl.js が透明で消してから描く）を一緒に読み・ぼかしてから割る（premultiplied。
		//   描いた色は alpha を掛けた形で入っているので、ミップ・4 点の平均で穴の 0 が混ざっても縁が暗く・明るくにじまない）
		vec4 v2pa = ( textureLod( tPlanar, v2uv - 0.75 * v2ry, v2lod ) + textureLod( tPlanar, v2uv - 0.25 * v2ry, v2lod )
			+ textureLod( tPlanar, v2uv + 0.25 * v2ry, v2lod ) + textureLod( tPlanar, v2uv + 0.75 * v2ry, v2lod ) ) * 0.25;
		vec3 v2pr = v2pa.rgb / max( v2pa.a, 1e-3 );
		vec2 v2e = smoothstep( vec2( 0.0 ), vec2( 0.03 ), v2uv ) * smoothstep( vec2( 0.0 ), vec2( 0.03 ), 1.0 - v2uv ); // 絵の外は今までの映り込み
		float v2w = v2PlanarMix * v2e.x * v2e.y * ( 1.0 - smoothstep( v2PlanarR0, v2PlanarR1, material.roughness ) ) * smoothstep( 0.0, 0.4, v2in ); // WP33: 箱の縁 0.4m でなめらかに今までの映り込みへ（境の線を出さない）
		// WP42: 何も描いていない所（開口の先の描いていない天井など）は戻し先 v2hb にする。描けている所（alpha 1）は平面の映り込みのまま。
		//   v2PlanarHole ≥ 0 = 今までの映り込み（箱に合わせた envMap）を粗さ max( 粗さ, v2PlanarHole ) で読んだ物（強くぼかす。2 つ先の部屋の窓のような
		//   小さく明るい物が点にならない）。< 0 = 映り込みなし
		vec3 v2hb = vec3( 0.0 );
		if ( v2PlanarFill > 0.0 ) { // WP42e: 穴は映り込みの絵の v2PlanarFill 段上のミップ（色 ÷ alpha = まわりの描けている所の平均）で埋める。
			//   明るさの上限はその平均（まわりの描けている所が半分より少ないと、その割合で弱める）。穴の縁で映り込みがまっすぐ切れて暗い形が浮くのを消す
			vec4 v2pf = v2PlanarFillTex( tPlanar, v2uv, v2lod + v2PlanarFill );
			v2hb = v2pf.rgb / max( v2pf.a, 1e-3 ) * clamp( v2pf.a / 0.5, 0.0, 1.0 );
		}
		#ifdef ENVMAP_TYPE_CUBE_UV
		if ( v2PlanarHole >= 0.0 ) v2hb = textureCubeUV( envMap, envMapRotation * boxCorrect( inverseTransformDirection( reflect( - geometryViewDir, geometryNormal ), viewMatrix ) ), max( material.roughness, v2PlanarHole ) ).rgb;
		#endif
		v2pr = mix( v2hb, v2pr, clamp( v2pa.a, 0.0, 1.0 ) );
		radiance = mix( radiance, v2pr * envMapIntensity, v2w );
	}
	if ( v2PlanarHi > 0.0 ) radiance *= smoothstep( v2PlanarLo, v2PlanarHi, dot( radiance, vec3( 0.2126, 0.7152, 0.0722 ) ) * v2PlanarExp );
#endif`;
// WP35（12/07）: 部屋ごとの映り込みの強さ（0〜1。撮影点の名前ごとに1つの uniform）。映り込み（envMap と床の平面の映り込み）に掛ける。
//   起動後に撮影点を少しずつ撮るとき（reflect.js の prepareReflections）、まだ撮っていない部屋は 0、撮ったら 0.6 秒で 1 へ上げる。
//   値だけを変えるのでシェーダーは作り直さない。撮影点の無い材・今までの撮り方（?probes=sync 等）は 1 のまま（見え方は今までと同じ）
const ENV_FADE_ONE = { value: 1 };
export const envFade = new Map();
export function envFadeOf(id) {
  if (id === undefined || id === null) return ENV_FADE_ONE;
  let u = envFade.get(id); if (!u) envFade.set(id, (u = { value: 1 }));
  return u;
}
const FADE_AT = '#include <lights_fragment_end>';
const FADE_PATCH = '#if defined( RE_IndirectSpecular )\n\tradiance *= v2EnvFade;\n#endif\n#include <lights_fragment_end>';
// WP52（2026-12-09）: 金属の材（metalness ≥ 0.5 で diffuse の目印が無い物。手すり・窓の框・取っ手）は、映り込みが入るまで（v2EnvFade が 0→1 に上がる間・envMap がまだ無い間）
//   「同じ色 × ライトマップ」の仮の見え方（WP47 の metalHold の MeshBasic と同じ）を、映り込みが上がる分だけ減らして足す（v2StandIn）。
//   金属は映り込みが全部なので、今までは 映り込み 0 の間が真っ黒だった（開いた直後、窓の外の手前の手すりが 白 → 黒 → 茶 と変わった）。→ 白 → 茶 へ 0.6 秒でなめらかに
const STANDIN_PATCH = (lm) => `#ifdef V2_STANDIN
	{
	#ifdef USE_ENVMAP
		float v2si = 1.0 - v2EnvFade;
	#else
		float v2si = 1.0;
	#endif
	#ifdef USE_LIGHTMAP
		if ( v2si > 0.0 ) totalEmissiveRadiance += v2StandIn * ${lm}( lightMap, vLightMapUv ).rgb * lightMapIntensity * RECIPROCAL_PI * v2si;
	#endif
	}
#endif
`;
const isStandInMetal = (m) => m && m.isMeshStandardMaterial && m.metalness >= 0.5 && !(m.userData && m.userData.v2 && Number(m.userData.v2.diffuse) >= 0.5);
// sun: false = 太陽（DirectionalLight）の光を受けない（WP26: 部屋の外の物＝バルコニーの手すりなど。sun.js）
// planar: true = 床の平面の映り込みを使う（WP30。箱に合わせた映り込みのある材だけ）
export function patchGloss(mat, probe = null, { sun = true, planar = false } = {}) {
  if (mat.userData && mat.userData.v2 && mat.userData.v2.noSun) sun = false; // WP33: 扉・戸棚のガラスは太陽を受けない（写した材も）
  const box = probe && BOX_OK ? probe : null;
  const pl = planar && !!box;
  const fade = envFadeOf(box && box.id); // WP35: 部屋ごとの映り込みの強さ（撮影点の名前。写した材でも v2box.id から同じ物を引く）
  const si = isStandInMetal(mat); // WP52: 金属の仮の見え方（STANDIN_PATCH）
  if (si) mat.defines = { ...(mat.defines || {}), V2_STANDIN: '' };
  mat.customProgramCacheKey = () => (box ? 'v2gloss3|box2' : 'v2gloss3') + (sun ? '' : '|nosun') + (pl ? '|planar' : ''); // WP52: 金属の仮の見え方は define（V2_STANDIN）で分かれる（three はシェーダーの区別に define も使う）
  mat.userData.v2sun = sun; mat.userData.v2planar = pl;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = (LM_SMOOTH.on ? LM_BICUBIC : '') + shader.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>' + (LM_SMOOTH.on ? LM_EMIT : LM_EMIT_PLAIN));
    shader.uniforms.v2SunRough = sunUniforms.v2SunRough;
    shader.uniforms.v2SunMax = sunUniforms.v2SunMax;
    shader.uniforms.v2EnvFade = fade; // WP35
    shader.fragmentShader = 'uniform float v2SunRough;\nuniform float v2SunMax;\nuniform float v2EnvFade;\n' + shader.fragmentShader.replace(SUN_ROUGH, SUN_ROUGH_PATCH).replace(FADE_AT, FADE_PATCH);
    if (si) { // WP52: 映り込みが上がる前の金属の仮の見え方（色 × ライトマップ）
      shader.uniforms.v2StandIn = { value: mat.color };
      shader.fragmentShader = 'uniform vec3 v2StandIn;\n' + shader.fragmentShader.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + STANDIN_PATCH(LM_SMOOTH.on ? 'v2LmTex' : 'texture2D'));
    }
    if (!sun) shader.fragmentShader = shader.fragmentShader.replace(NO_SUN, NO_SUN_PATCH);
    else shader.fragmentShader = shader.fragmentShader.replace(SUN_CAP, SUN_CAP_PATCH); // WP33: 照り返しの明るさの上限
    if (pl) {
      Object.assign(shader.uniforms, planarUniforms);
      shader.fragmentShader = PLANAR_PARS + shader.fragmentShader.replace(PLANAR_AT, PLANAR_CODE);
    }
    if (!box) return;
    shader.uniforms.probePos = { value: new THREE.Vector3(...box.pos) };
    shader.uniforms.boxMin = { value: new THREE.Vector3(...box.min) };
    shader.uniforms.boxMax = { value: new THREE.Vector3(...box.max) };
    shader.vertexShader = 'varying vec3 vBoxWorld;\n' + shader.vertexShader.replace('#include <worldpos_vertex>', WORLD_V);
    shader.fragmentShader = shader.fragmentShader.replace('#include <envmap_physical_pars_fragment>', ENV_CHUNK);
  };
  mat.userData.v2box = box ? { pos: [...box.pos], min: [...box.min], max: [...box.max], id: box.id } : null; // WP35: id（撮影点の名前）
  mat.needsUpdate = true;
  return mat;
}

// root（glb の scene）の全メッシュの材を作り直す。
//   table: materials.json の中身 { _lm_scale, _exposure, mats: { <材>: { tex, size_m, color, tint, rough, metal, emit, glass, opacity?, normal?, rough_tex?, rough_scale? } } }
//     emit: 色の配列（見た目の色）か数（明るさの倍率）。tex もあれば「絵を発光で貼る」。opacity: ガラスの不透明度（全部の面に効く）
//     normal: 法線の絵（OpenGL 向き）、rough_tex: 粗さの絵（緑の値を使う。three の roughnessMap と同じ）。rough_scale: 粗さの絵に掛ける数（既定 1）
//   loadTex(rel): materials.json からの相対パスの絵 → THREE.Texture（読み込みは後からでよい）
//   loadLightmap(page): 頁の名前 → THREE.Texture
//   basic: true なら全部 MeshBasicMaterial（今までの描き方。?basic・?lite）
// 戻り値: { lmScale, exposure, lmIntensity, list:[材], all:[同じ絵の MeshBasic も含む全部の材], basicOf(材), stat }
export function buildMaterialsV2(root, table, { loadTex, loadLightmap, loadData = null, maxAniso = 1, basic = false } = {}) {
  const mats = (table && table.mats) || {};
  const lmScale = Number(table && table._lm_scale) > 0 ? Number(table._lm_scale) : 1;
  const exposure = Number(table && table._exposure) > 0 ? Number(table._exposure) : 1;
  const lmIntensity = lmScale * Math.PI; // RECIPROCAL_PI の打ち消し
  const texCache = new Map(), lmCache = new Map(), cache = new Map(), basicMap = new Map();
  const stat = { meshes: 0, materials: 0, noSpec: new Set(), noUv0: 0, noUv1: 0, emit: 0, glass: 0, lit: 0, gloss: 0, glossKeys: new Set(), glossMeshes: 0, pages: new Set(), textures: new Set() };
  // rp: 絵の繰り返し（uv_repeat）。違う繰り返しで同じ絵を使う材があれば別の Texture にする（three の Texture は repeat を1つしか持てない）
  const rpKey = (rp) => (rp[0] === 1 && rp[1] === 1 ? '' : `|${rp[0]},${rp[1]}`);
  const tex = (rel, rp = [1, 1]) => {
    const k = rel + rpKey(rp);
    if (!texCache.has(k)) { const t = loadTex ? loadTex(rel) : null; if (t) { setupRepeat(t, maxAniso); t.repeat.set(rp[0], rp[1]); } texCache.set(k, t); stat.textures.add(rel); }
    return texCache.get(k);
  };
  // 法線・粗さの絵（色の絵と同じ絵を指しても別の Texture にする。色空間が違うため）
  const dtex = (rel, rp = [1, 1]) => {
    const k = 'data:' + rel + rpKey(rp);
    if (!texCache.has(k)) { const t = (loadData || loadTex) ? (loadData || loadTex)(rel) : null; if (t) { setupData(t, maxAniso); t.repeat.set(rp[0], rp[1]); } texCache.set(k, t); stat.textures.add(rel); }
    return texCache.get(k);
  };
  // ツヤのある材: MeshBasic（b）と同じ絵・色・ライトマップで MeshStandardMaterial を作る。
  //   mark: glb の目印 { refl, metal }（メッシュ・材・親の extras。今まで reflect.js が映り込みを付けていた物）
  function toGloss(b, spec, hasUv0, mark) {
    const s = new THREE.MeshStandardMaterial({ name: b.name });
    s.side = b.side;
    s.userData = { ...b.userData, v2: { ...b.userData.v2, gloss: true } };
    const metal = mark.metal ? 1 : Math.min(1, Math.max(0, Number.isFinite(num(spec.metal)) ? num(spec.metal) : 0));
    // 拡散は emissive（絵 × 掛け色 × ライトマップ。今の MeshBasic と同じ明るさ）。color は黒。
    // 金属は color を掛け色にする（three の金属は映り込みに color の色が付く。黒だと映り込みが消えるため）
    // WP24: 金属は焼いた拡散の光を残さない（emissive × (1 − metal)。残すと白いプラスチックに見える＝浴室の手すり・水栓）。
    //   materials.json の diffuse（0〜1。焼いた拡散の光を残す割合）があればそれ（金属でも少し残したいとき）
    const dk = num(spec.diffuse), keep = Number.isFinite(dk) ? Math.min(1, Math.max(0, dk)) : 1 - metal;
    s.color.copy(b.color).multiplyScalar(metal);
    s.emissive.copy(b.color).multiplyScalar(keep);
    s.emissiveMap = b.map;
    if (b.lightMap) { s.lightMap = b.lightMap; s.lightMapIntensity = b.lightMapIntensity; }
    // 粗さ: 粗さの絵が無ければ 今の映り込みの粗さ（glb の目印 refl → materials.json の refl）→ rough → 0.5 の順（今の床・台の映り込みの見え方を変えないため）。
    //   粗さの絵があるときは 絵の値 × rough_scale（既定 1）。ただし refl もある材は × refl / rough（WP21 の絵は平均が rough に合わせてあるので、
    //   平均を refl に寄せて今の映り込みの鋭さを保つ。例: 床は 0.35 前後の絵 × 0.1/0.35 → 0.1 前後。2026-12-06 WP22 の追加）
    const rs = num(spec.rough_scale), rf = [mark.refl, num(spec.refl)].find((v) => Number.isFinite(v) && v > 0), r0 = num(spec.rough);
    const rr = [rf, r0].find((v) => Number.isFinite(v) && v > 0);
    s.roughness = spec.rough_tex && hasUv0 ? Math.min(1, (rs > 0 ? rs : 1) * (rf !== undefined && r0 > 0 ? rf / r0 : 1)) : rr !== undefined ? Math.min(1, rr) : 0.5;
    s.metalness = metal;
    const rp = uvRepeat(spec);
    if (spec.normal && hasUv0) {
      s.normalMap = dtex(spec.normal, rp);
      // OpenGL 向きの法線の絵 × glTF の UV（左上が原点）: GLTFLoader と同じく y を反転（接線は UV の微分から作る）
      // WP37: 凹凸の強さ（materials.json の normal_scale。既定 1。viewer_values.json から apply_viewer_values.py が書く）。壁・天井を弱める
      const nsc = num(spec.normal_scale), nk = Number.isFinite(nsc) && nsc >= 0 ? nsc : 1;
      s.normalScale.set(nk, -nk);
    }
    if (spec.rough_tex && hasUv0) s.roughnessMap = dtex(spec.rough_tex, rp);
    // WP24: 映り込みの強さ（materials.json の env_intensity。既定 1＝物理どおり）。浴室の壁・浴槽のように実写で映り込みが強い材で上げる
    const ei = num(spec.env_intensity);
    s.envMapIntensity = Number.isFinite(ei) && ei >= 0 ? ei : 1;
    s.userData.v2.diffuse = keep; s.userData.v2.env = s.envMapIntensity;
    patchGloss(s, null); // 映り込み（envMap）は reflect.js が部屋ごとに写して入れる
    basicMap.set(s, b);
    stat.gloss++; stat.glossKeys.add(b.userData.v2.key);
    return s;
  }
  // WP33: 扉・戸棚のガラス（窓の面でない glass）→ 映り込みのあるガラス（DOOR_GLASS_OPACITY の説明）。b = そのガラスの MeshBasic（映り込みを切るときの材にする）
  const glassBlend = (m, op) => {
    m.transparent = true; m.depthWrite = false; m.side = THREE.DoubleSide; m.opacity = op;
    m.blending = THREE.CustomBlending; m.blendEquation = THREE.AddEquation; m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor;
  };
  function toGlass(b, spec) {
    const op = Number.isFinite(Number(spec.opacity)) && spec.opacity !== null ? Number(spec.opacity) : DOOR_GLASS_OPACITY;
    const s = new THREE.MeshStandardMaterial({ name: b.name, color: 0x000000, roughness: DOOR_GLASS_ROUGH, metalness: 0 });
    glassBlend(s, op);
    s.userData = { ...b.userData, v2: { ...b.userData.v2, kind: 'glass_refl', gloss: true, noSun: true } };
    const ei = num(spec.env_intensity);
    s.envMapIntensity = Number.isFinite(ei) && ei >= 0 ? ei : 1;
    s.userData.v2.env = s.envMapIntensity;
    patchGloss(s, null); // 映り込み（envMap）は reflect.js が部屋ごとに写して入れる
    b.color.setRGB(0, 0, 0); b.map = null; glassBlend(b, op); b.userData.v2.kind = 'glass_refl';
    basicMap.set(s, b);
    stat.gloss++; stat.glossKeys.add(b.userData.v2.key);
    return s;
  }
  const lm = (page) => {
    if (!lmCache.has(page)) { const t = loadLightmap ? loadLightmap(page) : null; lmCache.set(page, t ? setupLightmap(t) : null); stat.pages.add(page); }
    return lmCache.get(page);
  };

  function make(orig, hasUv0, hasUv1, pane, mark = {}) {
    const name = orig && orig.name ? orig.name : '';
    const ck = `${name}|${hasUv0 ? 1 : 0}${hasUv1 ? 1 : 0}${pane ? 'p' : ''}${basic ? '' : `|${mark.refl ?? ''}${mark.metal ? 'm' : ''}`}`;
    if (cache.has(ck)) return cache.get(ck);
    const { key, page } = splitName(name);
    let spec = mats[key];
    if (!spec) { stat.noSpec.add(key || '(名前なし)'); spec = { color: [200, 200, 200] }; }
    const m = new THREE.MeshBasicMaterial({ name });
    m.side = orig ? orig.side : THREE.FrontSide;
    m.userData = { ...(orig && orig.userData ? orig.userData : {}), v2: { key, page, rough: spec.rough, metal: spec.metal } };
    // WP24: 映り込みの中だけの明るさの倍率（materials.json の env_emit。撮影点で撮るときだけ掛ける。reflect.js）。磨りガラスの窓など、実写では壁よりずっと明るい物
    if (num(spec.env_emit) > 0) m.userData.v2.envEmit = num(spec.env_emit);
    if (FROST_KEYS.includes(key) || spec.frost === true) {
      // 磨りガラス: 不透明の発光。色は emit の配列があればそれ、無ければ color × tint。絵があれば貼る。ライトマップなし
      m.color.copy(Array.isArray(spec.emit) ? srgb(spec.emit) : srgbMul(spec.color, spec.tint));
      if (spec.tex && hasUv0) m.map = tex(spec.tex, uvRepeat(spec));
      m.userData.v2.kind = 'frost'; stat.emit++;
    } else if (spec.emit && spec.tex && hasUv0) {
      // 発光で絵を貼る（窓の外の景色の板など）: 絵 × color × tint（emit が数なら × その倍率）。ライトマップなし。toneMapped は true のまま
      m.map = tex(spec.tex, uvRepeat(spec));
      const k = Array.isArray(spec.emit) ? 1 : Number(spec.emit) > 0 ? Number(spec.emit) : 1;
      m.color.copy(srgbMul(spec.color, spec.tint)).multiplyScalar(k);
      m.userData.v2.kind = 'emit_tex'; stat.emit++;
    } else if (spec.emit) {
      // 発光（照明・窓の面）: emit の見た目の色で塗る。ライトマップは掛けない。toneMapped は true のまま
      m.color.copy(Array.isArray(spec.emit) ? srgb(spec.emit) : srgb(spec.color).multiplyScalar(Number(spec.emit) || 1));
      m.userData.v2.kind = 'emit'; stat.emit++;
    } else {
      m.color.copy(srgbMul(spec.glass && pane && !spec.color ? PANE_COLOR : spec.color, spec.tint));
      if (spec.tex && hasUv0) m.map = tex(spec.tex, uvRepeat(spec));
      if (spec.glass) {
        m.transparent = true;
        m.opacity = Number.isFinite(Number(spec.opacity)) && spec.opacity !== null ? Number(spec.opacity) : pane ? PANE_OPACITY : GLASS_OPACITY;
        m.userData.v2.pane = !!pane;
        m.side = THREE.DoubleSide; m.depthWrite = false;
        m.userData.v2.kind = 'glass'; stat.glass++;
        if (pane) paneFresnel(m); // WP48c: 窓の面の膜を正面で薄く（上の PANE_FILM の説明）
      } else if (page && hasUv1) {
        const t = lm(page);
        if (t) { m.lightMap = t; m.lightMapIntensity = lmIntensity; patchLmBasic(m); } // WP33: ライトマップを滑らかに読む
        m.userData.v2.kind = 'lit'; stat.lit++;
      } else m.userData.v2.kind = 'flat';
    }
    // ツヤのある材（materials.json）か、glb の目印 refl・metal の付いた面（今まで reflect.js が映り込みを付けていた物。黒い家電の面など）
    const glossy = isGloss(spec) || mark.refl > 0 || !!mark.metal;
    const out = !basic && m.userData.v2.kind === 'glass' && !pane ? toGlass(m, spec) // WP33: 扉・戸棚のガラス
      : !basic && !spec.glass && (m.userData.v2.kind === 'lit' || m.userData.v2.kind === 'flat') && glossy ? toGloss(m, spec, hasUv0, mark) : m;
    cache.set(ck, out); stat.materials++;
    return out;
  }
  // glb の目印（extras → userData）: メッシュ・材・親の順に最初に見つかった refl（数）と metal（1 なら金属）。鏡の目印は reflect.js
  const markOf = (o, mat) => {
    const srcs = [o.userData, mat && mat.userData, o.parent && o.parent.userData];
    const pick = (k) => { for (const u of srcs) { const v = u ? num(u[k]) : NaN; if (Number.isFinite(v)) return v; } return undefined; };
    return { refl: pick('refl'), metal: pick('metal') === 1 };
  };

  const olds = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    stat.meshes++;
    const g = o.geometry, hasUv0 = !!(g && g.attributes.uv), hasUv1 = !!(g && g.attributes.uv1);
    if (!hasUv0) stat.noUv0++;
    if (!hasUv1) stat.noUv1++;
    const arr = Array.isArray(o.material) ? o.material : [o.material];
    arr.forEach((m) => m && olds.add(m));
    const pane = isPane(o);
    const out = arr.map((m) => make(m, hasUv0, hasUv1, pane, markOf(o, m)));
    if (out.some((m) => m.userData.v2 && m.userData.v2.gloss)) stat.glossMeshes++;
    o.material = Array.isArray(o.material) ? out : out[0];
  });
  for (const m of olds) m.dispose(); // glb の仮の材（絵なし）は捨てる
  const list = [...cache.values()];
  return {
    lmScale, exposure, lmIntensity, list, all: [...list, ...basicMap.values()], stat, texCache, lmCache, basic,
    basicOf: (m) => basicMap.get(m) || m, // ツヤの材 → 同じ絵の MeshBasic（ツヤの材でなければそのまま）
  };
}

// ブラウザ: materials.json と絵・ライトマップを読み、全部そろうまで待つ（映り込みの撮影より前に呼ぶ）。
//   materialsUrl: materials.json の URL（index.html からの相対で可）
//   lightmapUrl(page): 頁 → ライトマップの URL
//   onProgress(done, total): 読み込みの進み
// 読めなかった絵は外して単色に、読めなかったライトマップは外して光なし（色そのまま）で続ける。
// WP33: deferData = true なら法線・粗さの絵は待たない（最初の画面を早く出す）。読み終わるまで材から外しておき（読めていない法線の絵は黒＝向きが壊れるため）、
//   全部読めたら付け直す（info.dataReady。付け直すとシェーダーを作り直すので、viewer.js は映り込みの準備の前に待つ）。
//   絵は createImageBitmap で読む（ImageBitmapLoader。画素に戻す処理を描く流れの外で行い、読み込み中の引っかかりを減らす。使えないブラウザは今までどおり）。
const canBitmap = (() => {
  if (typeof createImageBitmap === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '', saf = /^((?!chrome|android).)*safari/i.test(ua), sv = saf ? Number((ua.match(/Version\/(\d+)/) || [])[1] || 0) : 0;
  const ff = ua.indexOf('Firefox') > -1, fv = ff ? Number((ua.match(/Firefox\/([0-9]+)\./) || [])[1] || 0) : 0;
  return !(saf && sv < 17) && !(ff && fv < 98);
})();
// WP35: lightmapUrl(page) は URL の文字列（今までどおり JPG）か、試す順の候補 [{ url, kind: 'ktx2'|'jpg', size }]（前から順に、読めた物を使う。
//   KTX2 が使えない・読めない・変えられないときは次＝JPG へ戻る）。ktx2 = KTX2Loader（viewer.js が detectSupport 済みの物を渡す。無ければ KTX2 は飛ばす）
// WP47（12/08）: first = { tex(rel) → 最初に読む小さい絵の相対パス | null, lm(page) → 最初に読む小さいライトマップの URL | null } を渡すと、
//   最初の画面はその小さい絵で出し（読む量を減らす）、後で info.upgradeHQ() が本番の絵（tex・tex_dir・ライトマップの組）を読んで同じ Texture の中身を差し替える
//   （材・シェーダーは変えない。three の Texture は大きさが変わると作り直しが要るので dispose してから上げ直す）。無ければ今までどおり。
//   ライトマップの候補に KTX2 があるとき（PC の組）は小さい版を使わない（差し替えで別の Texture になるため。スマホの共有ページは JPG だけ）
export async function applyMaterialsV2(root, { renderer, materialsUrl, lightmapUrl, onProgress, basic = false, deferData = false, ktx2 = null, texRel = null, first = null } = {}) {
  // 2026-12-08: texRel(rel) で繰り返しの絵の置き場所を差し替える（スマホは config.json の mobile.tex_dir＝縦横半分の絵）。無ければ今までどおり
  const tr = (rel) => (texRel ? texRel(rel) : rel);
  const base = new URL(materialsUrl, location.href);
  const res = await fetch(base, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`materials.json HTTP ${res.status}`);
  const table = await res.json();
  const loader = canBitmap ? new THREE.ImageBitmapLoader().setOptions({ imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }) : new THREE.TextureLoader();
  const jobs = [], dataJobs = [], bad = new Set(), later = [];
  let done = 0;
  // 後回しの絵（法線・粗さ）は、最初の画面に要る絵を読み終わってから読み始める（回線を取り合って最初の画面が遅れないように）
  const load = (url, list = jobs) => {
    const t = new THREE.Texture();
    list.push(new Promise((resolve) => {
      const step = () => { done++; if (onProgress && list === jobs) onProgress(done, jobs.length); resolve(); };
      const fail = (e) => { console.warn('絵を読めなかった', url, e); bad.add(t); step(); };
      const go = () => {
        // 読めた絵はすぐ GPU に上げる（ほかの絵を読んでいる間に上げておき、最初のコマで全部を一度に上げて止まらないように）
        const up = () => { if (renderer && renderer.initTexture && list === jobs) { try { renderer.initTexture(t); } catch (e) { /* 描くときに上がる */ } } };
        if (canBitmap) loader.load(url, (bmp) => { t.image = bmp; t.needsUpdate = true; up(); step(); }, undefined, fail);
        else loader.load(url, (img) => { t.image = img.image; t.needsUpdate = true; img.image = null; step(); }, undefined, fail); // TextureLoader が返す Texture の画像を写す
      };
      if (list === jobs) go(); else later.push(go);
    }));
    return t; // 空の Texture をすぐ返し、読めたら image を入れて needsUpdate にする
  };
  // WP35: ライトマップの候補を前から順に試す。KTX2 は別の Texture（CompressedTexture）になるので、読めたら材の lightMap を差し替える（repl）
  const repl = new Map(), lmInfo = {};
  const loadLm = (page, list) => {
    const t = new THREE.Texture();
    jobs.push((async () => {
      for (const c of list) {
        const url = new URL(c.url, location.href).href;
        try {
          if (c.kind === 'ktx2') {
            if (!ktx2) throw new Error('KTX2Loader なし');
            const k = await ktx2.loadAsync(url);
            repl.set(t, k);
            lmInfo[page] = { kind: 'ktx2', url: c.url, size: k.image.width, gpu: GPU_FMT.get(k.format) || String(k.format), mips: k.mipmaps ? k.mipmaps.length : 1, bytes: lmBytes(k) };
          } else {
            await new Promise((res, rej) => {
              if (canBitmap) loader.load(url, (bmp) => { t.image = bmp; t.needsUpdate = true; res(); }, undefined, rej);
              else loader.load(url, (img) => { t.image = img.image; t.needsUpdate = true; img.image = null; res(); }, undefined, rej);
            });
            lmInfo[page] = { kind: 'jpg', url: c.url, size: t.image.width, gpu: 'RGBA8（圧縮なし）', mips: 1, bytes: t.image.width * t.image.height * 4 };
          }
          if (list.indexOf(c) > 0) lmInfo[page].fallback = list.slice(0, list.indexOf(c)).map((x) => x.url);
          break;
        } catch (e) { console.warn('ライトマップを読めなかった（次を試す）', c.url, e && e.message ? e.message : e); }
      }
      if (!lmInfo[page]) { bad.add(t); lmInfo[page] = { kind: 'なし', url: list.map((x) => x.url).join(' / ') }; }
      done++; if (onProgress) onProgress(done, jobs.length);
    })());
    return t;
  };
  // WP47: 後で本番に差し替える絵 { t, kind: 'tex'|'lm', urls: [本番の URL（前から試す）], key }
  const hq = [];
  // WP47: first.sheet = { url, map: { <キー>: [x, y, w, h] } }（キーは絵なら 'tex/…'、ライトマップなら 'lm:<頁>'）。最初の画面用の小さい絵を 1 枚に並べた JPG
  //   （読む本数を 39 → 1 に減らす。tools/make_phone.sh が作る）。1 回だけ読み、区画を切り出して使う。読めない・切り出せないときは小さい絵を 1 枚ずつ（first.tex・first.lm）
  const sheet = first && first.sheet && first.sheet.url && first.sheet.map ? first.sheet : null;
  let sheetP = null;
  const crop = async (img, r) => {
    const [x, y, w, h] = r;
    if (canBitmap) return createImageBitmap(img, x, y, w, h, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
    return c;
  };
  const fromSheet = (key, fallbackUrl) => {
    const r = sheet && sheet.map[key];
    if (!r) return null;
    sheetP ||= new Promise((res, rej) => {
      const u = new URL(sheet.url, location.href).href;
      if (canBitmap) loader.load(u, res, undefined, rej);
      else loader.load(u, (tx) => res(tx.image), undefined, rej);
    });
    const t = new THREE.Texture();
    jobs.push(sheetP.then((img) => crop(img, r)).then((im) => { t.image = im; t.needsUpdate = true; })
      .catch((e) => {
        console.warn('最初の絵の 1 枚（sheet）から切り出せない。1 枚ずつ読む', key, e && e.message ? e.message : e);
        if (!fallbackUrl) { bad.add(t); return null; }
        return new Promise((res) => {
          if (canBitmap) loader.load(fallbackUrl, (bmp) => { t.image = bmp; t.needsUpdate = true; res(); }, undefined, () => { bad.add(t); res(); });
          else loader.load(fallbackUrl, (tx) => { t.image = tx.image; t.needsUpdate = true; res(); }, undefined, () => { bad.add(t); res(); });
        });
      })
      .then(() => { if (t.image && renderer && renderer.initTexture) { try { renderer.initTexture(t); } catch (e) { /* 描くときに上がる */ } } done++; if (onProgress) onProgress(done, jobs.length); }));
    return t;
  };
  const info = buildMaterialsV2(root, table, {
    loadTex: (rel) => {
      const fr = first && first.tex ? first.tex(rel) : null;
      const st = fromSheet(rel, fr ? new URL(fr, base).href : null);
      if (st) { hq.push({ t: st, kind: 'tex', urls: [new URL(tr(rel), base).href], key: rel }); return st; }
      if (!fr) return load(new URL(tr(rel), base).href);
      const t = load(new URL(fr, base).href);
      hq.push({ t, kind: 'tex', urls: [new URL(tr(rel), base).href], key: rel });
      return t;
    },
    loadLightmap: (page) => {
      const L = lightmapUrl(page);
      const fu = first && first.lm ? first.lm(page) : null;
      const jpgOnly = typeof L === 'string' || L.every((c) => c.kind !== 'ktx2');
      const hqUrls = () => (typeof L === 'string' ? [L] : L.map((c) => c.url)).map((u) => new URL(u, location.href).href);
      const st = jpgOnly ? fromSheet('lm:' + page, fu ? new URL(fu, location.href).href : null) : null;
      if (st) { hq.push({ t: st, kind: 'lm', urls: hqUrls(), key: page }); return st; }
      if (fu && jpgOnly) {
        const t = load(new URL(fu, location.href).href);
        hq.push({ t, kind: 'lm', urls: hqUrls(), key: page });
        return t;
      }
      return typeof L === 'string' ? load(new URL(L, location.href).href) : loadLm(page, L);
    },
    loadData: deferData ? (rel) => load(new URL(tr(rel), base).href, dataJobs) : null,
    maxAniso: renderer ? renderer.capabilities.getMaxAnisotropy() : 1,
    basic,
  });
  const dropBad = () => {
    for (const m of info.all) {
      for (const k of ['map', 'emissiveMap', 'lightMap', 'normalMap', 'roughnessMap']) if (m[k] && bad.has(m[k])) { m[k] = null; m.needsUpdate = true; }
    }
    info.stat.failed = bad.size;
  };
  // 法線・粗さの絵を後回しにするときは、読めるまで材から外しておく
  const held = [];
  if (deferData) for (const m of info.all) {
    if (!m.normalMap && !m.roughnessMap) continue;
    held.push([m, m.normalMap, m.roughnessMap]); m.normalMap = null; m.roughnessMap = null; m.needsUpdate = true;
  }
  await Promise.all(jobs);
  if (sheetP) sheetP.then((img) => { if (img && img.close) img.close(); }, () => {}); // WP47: 切り出し終えた 1 枚は捨てる（スマホのメモリ。1536×1968 で約 12MB）
  // WP35: KTX2 で読めたライトマップを材に入れる（材はまだ描いていないので、シェーダーは作り直さない）。GPU には先に上げておく
  if (repl.size) {
    for (const m of info.all) if (m.lightMap && repl.has(m.lightMap)) m.lightMap = repl.get(m.lightMap);
    for (const [pg, t] of info.lmCache) if (t && repl.has(t)) { const k = setupLightmap(repl.get(t)); info.lmCache.set(pg, k); if (renderer && renderer.initTexture) { try { renderer.initTexture(k); } catch (e) { /* 描くときに上がる */ } } }
  }
  for (const [pg, t] of info.lmCache) { // 今の JPG（URL の文字列で渡されたライトマップ）も大きさを出す
    if (lmInfo[pg] || !t || !t.image || !t.image.width) continue;
    const h = hq.find((x) => x.kind === 'lm' && x.key === pg); // WP47: 最初の小さい版（本番は upgradeHQ で入れ替えて書き直す）
    lmInfo[pg] = { kind: 'jpg', url: h ? (sheet && sheet.map['lm:' + pg] ? `${sheet.url}#lm:${pg}` : first.lm ? first.lm(pg) || '' : '') : typeof lightmapUrl(pg) === 'string' ? lightmapUrl(pg) : '', size: t.image.width, gpu: 'RGBA8（圧縮なし）', mips: 1, bytes: t.image.width * t.image.height * 4, ...(h ? { first: true } : {}) };
  }
  info.lightmaps = lmInfo;
  // WP47: 最初の小さい絵・ライトマップを本番に差し替える（viewer.js が最初の画面の後で呼ぶ）。
  //   pos（THREE.Vector3。今の目の位置）に近い物から: その絵を使う面の囲む球までの距離が近い順。読むのは同時に conc 本まで（近い物から先に届くように）。
  //   届いた物から、同じ Texture の中身を本番の画像にして GPU に上げ直す（dispose → 上げる。材とシェーダーはそのまま＝止まらない）。
  //   上げる間に tick()（viewer.js の 1 コマの時間の上限）を挟む。読めなかった物は小さい版のまま（console に出す）。済んだら差し替えた数を返す
  info.hqPending = hq.length;
  //   onIssued(): 本番の絵を全部頼み終えた（残りは届くのを待つだけ）ときに 1 回呼ぶ（viewer.js が次の読み込み〈窓の外・法線と粗さの絵〉を始める合図）
  info.upgradeHQ = async ({ pos = null, tick = null, conc = 6, onEach = null, onIssued = null } = {}) => {
    if (!hq.length) { if (onIssued) onIssued(); return 0; }
    const dist = new Map();
    if (pos) {
      const sph = new THREE.Sphere();
      root.updateMatrixWorld();
      root.traverse((o) => {
        if (!o.isMesh || !o.geometry) return;
        if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
        sph.copy(o.geometry.boundingSphere).applyMatrix4(o.matrixWorld);
        const d = Math.max(0, sph.center.distanceTo(pos) - sph.radius);
        for (const m of [].concat(o.material)) {
          if (!m) continue;
          for (const mm of [m, info.basicOf(m)]) for (const t of [mm.map, mm.emissiveMap, mm.lightMap]) if (t && (!dist.has(t) || d < dist.get(t))) dist.set(t, d);
        }
      });
    }
    // 景色の板（tex/outside_*）は最後（スマホは窓の外の奥行き〈outside3d〉が後で板と入れ替わる。それまで遠くから見る物）
    const far = (x) => (/^tex\/outside_/.test(x.key) ? 1e6 : 0) + (dist.has(x.t) ? dist.get(x.t) : 1e5);
    const list = hq.slice().sort((a, b) => far(a) - far(b));
    info.hqOrder = list.map((x) => `${x.key}${dist.has(x.t) ? '@' + dist.get(x.t).toFixed(1) : ''}`);
    const getBmp = (url) => new Promise((res, rej) => {
      if (canBitmap) loader.load(url, res, undefined, rej);
      else loader.load(url, (tx) => { const im = tx.image; tx.image = null; res(im); }, undefined, rej);
    });
    const fetchOne = async (x) => { for (const u of x.urls) { try { return await getBmp(u); } catch (e) { console.warn('本番の絵を読めなかった（次を試す・無ければ小さいまま）', u, e && e.message ? e.message : e); } } return null; };
    // 近い順に頼む（同時に conc 本まで。1 本届くたびに次を頼む＝大きい物が遅くても止まらない）。届いた順に、1 コマに 1 枚ずつ入れ替える
    const arrived = []; let wake = null, next = 0;
    const startNext = () => {
      if (next >= list.length) return;
      const x = list[next++];
      if (next === list.length && onIssued) onIssued();
      fetchOne(x).then((bmp) => { arrived.push([x, bmp]); startNext(); if (wake) { const w = wake; wake = null; w(); } });
    };
    for (let i = 0; i < Math.min(conc, list.length); i++) startNext();
    let n = 0;
    for (let k = 0; k < list.length; k++) {
      if (!arrived.length) await new Promise((r) => { wake = r; });
      const [x, bmp] = arrived.shift();
      if (!bmp) continue;
      const t = x.t, old = t.image;
      t.image = bmp; t.dispose(); t.needsUpdate = true; // 大きさが変わるので GPU の絵を作り直す（材は同じ Texture を指したまま）
      if (renderer && renderer.initTexture) { try { renderer.initTexture(t); } catch (e) { /* 描くときに上がる */ } }
      if (old && old.close) { try { old.close(); } catch (e) { /* そのまま */ } }
      if (x.kind === 'lm' && lmInfo[x.key]) Object.assign(lmInfo[x.key], { url: x.urls[0], size: bmp.width, bytes: bmp.width * bmp.height * 4, first: false });
      n++; info.hqPending--;
      if (onEach) onEach(n, list.length, x);
      if (tick) await tick();
    }
    return n;
  };
  if (bad.size) dropBad();
  // loadDeferred(): 後回しの絵を読み始め、全部読めたら材に付け直す（viewer.js が最初の画面を出した後で呼ぶ。図面・収納の表などの小さい読み込みと回線を取り合わないように）
  // WP35: loadDeferred({ attach: false }) は読むだけで材には付けない（今画面に出ている材に付けると、次のコマでシェーダーを作り直して止まるため）。
  //   そのときは、映り込みの準備で写す材にだけ fillDeferred(写し, 元の材) で付け、元の材には attachDeferred() で最後に付ける。
  let started = null, attached = false;
  const okTex = (t) => (t && !bad.has(t) ? t : null);
  const attachAll = () => {
    if (attached) return held.length; attached = true;
    for (const [m, n, r] of held) { m.normalMap = okTex(n); m.roughnessMap = okTex(r); m.needsUpdate = true; }
    if (bad.size) dropBad();
    return held.length;
  };
  info.loadDeferred = ({ attach = true } = {}) => (started ||= (later.forEach((go) => go()), Promise.all(dataJobs))).then(() => (attach ? attachAll() : held.length));
  info.attachDeferred = attachAll;
  const heldOf = new Map(held.map(([m, n, r]) => [m, [n, r]]));
  info.fillDeferred = (c, orig) => { const h = heldOf.get(orig); if (!h || attached) return; c.normalMap = okTex(h[0]); c.roughnessMap = okTex(h[1]); c.needsUpdate = true; };
  info.deferred = deferData;
  info.table = table;
  return info;
}

// 確かめ用の要約（window.__v2.materials）
export function summarize(info) {
  if (!info) return null;
  const s = info.stat;
  return {
    lm_scale: info.lmScale, exposure: info.exposure, lightMapIntensity: info.lmIntensity,
    meshes: s.meshes, materials: s.materials, lit: s.lit, emit: s.emit, glass: s.glass,
    basic: !!info.basic, gloss: s.gloss, gloss_keys: [...s.glossKeys].sort(), gloss_meshes: s.glossMeshes, // WP22: ツヤのある材（MeshStandard）の数・名前・メッシュ数
    no_uv0: s.noUv0, no_uv1: s.noUv1, no_spec: [...s.noSpec], pages: [...s.pages], textures: [...s.textures], failed: s.failed || 0,
    list: info.list,
  };
}
