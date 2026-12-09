// WP26（2026-12-06）: 画の仕上げ（まぶしさ・ギザギザ消し・色味・周辺の落ち）。どれも「足したと気づかない程度」。
// 順番: 部屋を HDR（線形・HalfFloat）に描く → まぶしさ（UnrealBloomPass。トーンマップの前の HDR のまま）
//       → 色味と周辺の落ち（線形のまま）・トーンマップ（AgX）・sRGB を1回で（OutputPass の中に色味を差し込む。露出は renderer.toneMappingExposure ＝ 自動露出）→ 画面
//   ・まぶしさ: 露出を掛けた後の明るさが threshold（既定 1.8）を超える所だけ（日だまり・照明・太陽の照り返し。窓の外は今の景色の板の明るさでは超えない）。
//     描いた絵は露出を掛ける前なので、毎コマ threshold ÷ 露出 にする。strength 0.18・radius 0.25（強さ 0.22・半径 0.45 だと窓の辺りが白く霞んだ）。
//     解像度は bloom.scale（既定 1 ＝ three の既定どおり画面の半分から。速さが足りないときの①段で半分ずつ下げる）。
//   ・ガラス: HDR の描画先では透けるガラスの重ね方が線形になり、同じ不透明度だと窓の外が白く霞む（画面に直接描くときは表示の明るさで重ねていた）。
//     そのため仕上げを使うときはガラスの不透明度を × glass（既定 0.2）にする（viewer.js。今の見え方とほぼ同じ明るさ・コントラストになる値を測って決めた）。
//   ・色味: 実写は少し暖かいので、赤 ×1.03・緑 ×1.00・青 ×0.95（明るさはほぼ変わらない）。
//   ・周辺の落ち: 四隅で 10% 暗く（中心からの距離の2乗で）。
//   ・ギザギザ消し（aa）: 'fxaa'（既定。トーンマップ後の画に1回）／'smaa'／'msaa'（HDR の描画先を msaa 倍の MSAA に）／'none'。
//     仕上げを使うときは canvas 自体の MSAA は要らない（viewer.js で antialias: false）。
//     このMac・Chrome・2400×1800 の洗面で1コマを描く時間（GPU が描き終わるまで）: 仕上げなし 10.2ms、仕上げ＋なし 11.0、＋FXAA 12.2、
//     ＋SMAA 22〜23（全画面3回）、＋MSAA 4倍 21.0（HalfFloat の MSAA が重い）。今（f10・canvas の MSAA）は 11.8〜12.3ms なので FXAA にした。
//   ・トーンマップ（WP29）: tone.mode = 'agx'（既定。three の AgX のまま）／'agx_chroma'／'neutral'（three の NeutralToneMapping）。
//     agx_chroma: 明るさ（輝度）は AgX のまま、色の比（RGB ÷ 輝度）を AgX の色から元の色（トーンマップ前）へ tone.chroma だけ戻す。1 を超えた色は
//     各色ごとに tone.knee からやわらかく頭打ち（白へは寄せない。カメラのように明るい橙は黄みへ寄る）。AgX は明るい所を白へ寄せる（日だまりの床が
//     白っぽくなる）ので、その色抜けだけを止める。暖かい色は足さない（元の色の比へ戻すだけ）。tone.contrast（既定 1）は輝度を tone.pivot を中心に冪で強める。
// config.json の post: { bloom: { strength, radius, threshold, scale, on }, warm: [r, g, b], vignette, aa, msaa, glass,
//   tone: { mode, chroma, knee, contrast, pivot, lo, hi, sat_lo, sat_hi } }（smaa: false は aa: 'none' と同じ）。
//   WP31: hi ≦ 0 なら明るさの絞り（lo〜hi）を使わない。sat_hi > 0 なら色の濃い所（彩度 sat_lo〜sat_hi）だけに絞る。
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';

const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

// 色味と周辺の落ち（線形の HDR に、トーンマップの直前に掛ける）。OutputPass の最初の1行を差し替える
const GRADE_AT = 'gl_FragColor = texture2D( tDiffuse, vUv );';
const GRADE_CODE = `gl_FragColor = texture2D( tDiffuse, vUv );
			{ vec2 v2d = ( vUv - 0.5 ) * vec2( v2Aspect, 1.0 );
			  float v2r2 = dot( v2d, v2d ) / ( 0.25 * ( v2Aspect * v2Aspect + 1.0 ) ); // 四隅 = 1
			  gl_FragColor.rgb *= v2Warm * ( 1.0 - v2Vignette * v2r2 ); }`;
const GRADE_PARS = 'uniform vec3 v2Warm;\n\t\tuniform float v2Vignette;\n\t\tuniform float v2Aspect;\n\t\tuniform sampler2D tDiffuse;';
// WP29: AgX の明るさのまま色の比を戻すトーンマップ（tonemapping_pars の後＝AgXToneMapping・toneMappingExposure が使える所に入れる）
const TONE_AT = '#include <colorspace_pars_fragment>';
const TONE_FN = `#include <colorspace_pars_fragment>
		uniform float v2ChromaK; uniform float v2Knee; uniform float v2Contrast; uniform float v2Pivot; uniform float v2Lo; uniform float v2Hi; uniform float v2SatLo; uniform float v2SatHi;
		vec3 v2Tone( vec3 c ) {
			vec3 a = AgXToneMapping( c );                  // 露出は AgXToneMapping の中で掛かる
			vec3 s = max( c * toneMappingExposure, 0.0 );   // 元の色（露出を掛けた後・トーンマップ前）
			const vec3 LW = vec3( 0.2126, 0.7152, 0.0722 );
			float ya = max( dot( a, LW ), 1e-6 ), ys = max( dot( s, LW ), 1e-6 );
			float yo = v2Pivot * pow( ya / v2Pivot, v2Contrast );
			float g = v2ChromaK * ( v2Hi > 0.0 ? smoothstep( v2Lo, v2Hi, ys ) : 1.0 ); // 明るい所（露出後の輝度 lo〜hi）だけ色の比を戻す。壁・天井・日陰は AgX のまま（WP31: hi ≦ 0 なら明るさでは絞らない）
			// WP31: 色の濃い所（元の色の彩度 1 − 最小/最大 が sat_lo〜sat_hi）だけに絞る（sat_hi = 0 なら絞らない）。白い壁・天井・タイルは AgX のまま
			if ( v2SatHi > 0.0 ) g *= smoothstep( v2SatLo, v2SatHi, 1.0 - min( s.r, min( s.g, s.b ) ) / max( max( s.r, max( s.g, s.b ) ), 1e-6 ) );
			vec3 o = max( yo * mix( a / ya, s / ys, g ), 0.0 );
			vec3 k = vec3( v2Knee ), over = max( o - k, 0.0 ), room = vec3( max( 1.0 - v2Knee, 1e-4 ) );
			o = mix( o, k + room * ( 1.0 - exp( - over / room ) ), step( k, o ) ); // 各色ごとのやわらかい頭打ち
			return clamp( o, 0.0, 1.0 );
		}`;
const AGX_CALL = 'gl_FragColor.rgb = AgXToneMapping( gl_FragColor.rgb );';
// WP33: ごく弱い粒子感（grain。表示の明るさに足す輝度の揺らぎの大きさ。iPhone の写りくらい）と、グラデーションの段のつぶし（dither。8 ビットに丸める前に
//   ±1/255 の三角分布の揺らぎ）。最後の描画（FXAA、無ければ OutputPass）の終わりに足す。粒子はコマごとに変わる（止めると画面の汚れに見えるため）
const NOISE_PARS = 'uniform float v2Grain;\n\t\tuniform float v2Dither;\n\t\tuniform float v2Seed;\n\t\tfloat v2Hash( vec2 p ) { p = fract( p * vec2( 443.897, 441.423 ) ); p += dot( p, p.yx + 19.19 ); return fract( ( p.x + p.y ) * p.x ); }\n';
const NOISE_CODE = `
			{ vec2 v2q = gl_FragCoord.xy + vec2( v2Seed * 37.0, v2Seed * 17.0 );
			  float v2n1 = v2Hash( v2q ), v2n2 = v2Hash( v2q + 71.3 );
			  float v2y = dot( gl_FragColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
			  gl_FragColor.rgb += v2Grain * ( v2n1 + v2n2 - 1.0 ) * ( 0.6 + 1.6 * v2y * ( 1.0 - v2y ) );   // 粒子（中間の明るさで少し強い）
			  gl_FragColor.rgb += v2Dither * ( v2Hash( v2q + 13.7 ) + v2Hash( v2q + 29.1 ) - 1.0 ) / 255.0; }      // 段のつぶし
`;

export function createPost({ renderer, scene, camera, cfg = {}, touch = false }) {
  const bc = cfg.bloom || {};
  const aa0 = String(cfg.aa || (cfg.smaa === false ? 'none' : 'fxaa')).toLowerCase();
  const st = {
    strength: num(bc.strength, 0.18), radius: num(bc.radius, 0.25), threshold: num(bc.threshold, 1.8), bloomScale: num(bc.scale, 1),
    warm: Array.isArray(cfg.warm) && cfg.warm.length === 3 ? cfg.warm.map(Number) : [1.03, 1.0, 0.95], vignette: num(cfg.vignette, 0.1),
    aa: ['msaa', 'smaa', 'fxaa', 'none'].includes(aa0) ? aa0 : 'fxaa', msaa: Math.max(0, Math.round(num(cfg.msaa, 4))), glass: num(cfg.glass, 0.2), on: true,
    grain: Math.max(0, num(cfg.grain, 0)), dither: cfg.dither === true || num(cfg.dither, 0) > 0 ? 1 : 0, // WP33（既定はどちらもなし。config.json の post で入れる）
  };
  const tc = cfg.tone || {};
  st.tone = { mode: ['agx', 'agx_chroma', 'neutral'].includes(tc.mode) ? tc.mode : 'agx', chroma: num(tc.chroma, 0.75), knee: num(tc.knee, 0.9), contrast: num(tc.contrast, 1), pivot: num(tc.pivot, 0.18), lo: num(tc.lo, 0.7), hi: num(tc.hi, 1.5), sat_lo: num(tc.sat_lo, 0), sat_hi: num(tc.sat_hi, 0) };
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  // 描画先は HalfFloat（HDR のまま）。aa = msaa のときは MSAA の描画先にする
  const rt = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: st.aa === 'msaa' ? st.msaa : 0 });
  rt.texture.name = 'EffectComposer.rt1';
  const composer = new EffectComposer(renderer, rt);
  const renderPass = new RenderPass(scene, camera);
  const bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), st.strength, st.radius, st.threshold);
  // 色味・周辺の落ちは OutputPass に入れる（全画面の描画を1回減らす）
  const output = new OutputPass();
  Object.assign(output.uniforms, {
    v2Warm: { value: new THREE.Vector3(...st.warm) }, v2Vignette: { value: st.vignette }, v2Aspect: { value: 1 },
    v2ChromaK: { value: st.tone.chroma }, v2Knee: { value: st.tone.knee }, v2Contrast: { value: st.tone.contrast }, v2Pivot: { value: st.tone.pivot },
    v2Lo: { value: st.tone.lo }, v2Hi: { value: st.tone.hi }, v2SatLo: { value: st.tone.sat_lo }, v2SatHi: { value: st.tone.sat_hi },
  });
  let fs = output.material.fragmentShader;
  const graded = fs.includes(GRADE_AT) && fs.includes('uniform sampler2D tDiffuse;');
  if (graded) {
    fs = fs.replace('uniform sampler2D tDiffuse;', GRADE_PARS).replace(GRADE_AT, GRADE_CODE);
    output.material.fragmentShader = fs; output.material.needsUpdate = true;
  } else console.warn('仕上げ: OutputPass の形が違うので色味と周辺の落ちを掛けない');
  // WP29: トーンマップの差し替え（renderer.toneMapping が AgX のときだけ。OutputPass の AgX の呼び出しを置き換える）
  let toneMode = 'agx';
  if (st.tone.mode !== 'agx' && renderer.toneMapping === THREE.AgXToneMapping && fs.includes(AGX_CALL) && fs.includes(TONE_AT)) {
    fs = st.tone.mode === 'neutral' ? fs.replace(AGX_CALL, 'gl_FragColor.rgb = NeutralToneMapping( gl_FragColor.rgb );')
      : fs.replace(TONE_AT, TONE_FN).replace(AGX_CALL, 'gl_FragColor.rgb = v2Tone( gl_FragColor.rgb );');
    output.material.fragmentShader = fs; output.material.needsUpdate = true; toneMode = st.tone.mode;
  } else if (st.tone.mode !== 'agx') console.warn('仕上げ: トーンマップを差し替えられない（AgX でない・OutputPass の形が違う）。AgX のまま');
  st.toneMode = toneMode;
  bloom.enabled = bc.on !== false; st.bloomOn = bloom.enabled; // WP35 C: bloom.on: false で切る（スマホの既定で使える。EffectComposer は切った段を飛ばす）
  composer.addPass(renderPass); composer.addPass(bloom); composer.addPass(output);
  let smaa = null, fxaa = null;
  if (st.aa === 'smaa') { smaa = new SMAAPass(size.x, size.y); composer.addPass(smaa); }
  if (st.aa === 'fxaa') { fxaa = new ShaderPass(FXAAShader); composer.addPass(fxaa); }
  // WP33: 粒子と段のつぶしを最後の描画に足す（FXAA があればその終わり、無ければ OutputPass の終わり。SMAA のときは OutputPass の終わり＝SMAA で少しならされる）
  let noisePass = null;
  if (st.grain > 0 || st.dither) {
    const pass = fxaa || output, mat = pass.material;
    const f0 = mat.fragmentShader, at = f0.lastIndexOf('}');
    if (at > 0 && f0.includes('void main')) {
      // 宣言は tDiffuse の宣言の後ろに入れる（OutputPass は RawShaderMaterial で、先頭の precision より前に float を書けないため）
      const T = 'uniform sampler2D tDiffuse;', ti = f0.indexOf(T);
      const body = f0.slice(0, at) + NOISE_CODE + f0.slice(at);
      mat.fragmentShader = ti >= 0 ? body.slice(0, ti + T.length) + '\n\t\t' + NOISE_PARS + body.slice(ti + T.length) : NOISE_PARS + body;
      Object.assign(pass.uniforms, { v2Grain: { value: st.grain }, v2Dither: { value: st.dither }, v2Seed: { value: 0 } });
      mat.uniforms = pass.uniforms; mat.needsUpdate = true; noisePass = pass;
    } else console.warn('仕上げ: 最後の描画の形が違うので粒子・段のつぶしを足さない');
  }
  st.noise = noisePass ? (noisePass === fxaa ? 'fxaa' : 'output') : null;
  const W = () => renderer.getSize(new THREE.Vector2());
  function setSize() {
    const s = W(), pr = renderer.getPixelRatio();
    composer.setPixelRatio(pr); composer.setSize(s.x, s.y);
    output.uniforms.v2Aspect.value = s.x / Math.max(1, s.y);
    if (fxaa) fxaa.material.uniforms.resolution.value.set(1 / Math.max(1, s.x * pr), 1 / Math.max(1, s.y * pr));
    if (st.bloomScale !== 1) bloom.setSize(Math.max(64, Math.round(s.x * pr * st.bloomScale)), Math.max(64, Math.round(s.y * pr * st.bloomScale)));
  }
  setSize();
  return {
    state: st, composer, bloom, graded, output,
    // トーンマップの値を変える（agx_chroma のとき。確かめ用）
    // WP33: 粒子・段のつぶしの強さを変える（確かめ用。最初に入れていないときは効かない）
    setNoise(n = {}) { if (!noisePass) return false; if (Number.isFinite(Number(n.grain))) { st.grain = Math.max(0, Number(n.grain)); noisePass.uniforms.v2Grain.value = st.grain; } if (n.dither !== undefined) { st.dither = n.dither ? 1 : 0; noisePass.uniforms.v2Dither.value = st.dither; } return true; },
    setTone(t = {}) { const u = output.uniforms; for (const [k, n] of [['chroma', 'v2ChromaK'], ['knee', 'v2Knee'], ['contrast', 'v2Contrast'], ['pivot', 'v2Pivot'], ['lo', 'v2Lo'], ['hi', 'v2Hi'], ['sat_lo', 'v2SatLo'], ['sat_hi', 'v2SatHi']]) if (Number.isFinite(Number(t[k]))) { st.tone[k] = Number(t[k]); u[n].value = st.tone[k]; } },
    // 毎コマ: まぶしさの閾値を今の露出に合わせてから描く
    render(dt) {
      bloom.threshold = st.threshold / Math.max(1e-3, renderer.toneMappingExposure);
      if (noisePass) noisePass.uniforms.v2Seed.value = (noisePass.uniforms.v2Seed.value + 1) % 251; // 粒子はコマごとに変える
      composer.render(dt);
    },
    setSize,
    // まぶしさの解像度（速さが足りないときの①段で今の半分に）
    setBloomScale(s) { st.bloomScale = s; setSize(); },
    dispose() { composer.dispose(); },
  };
}
