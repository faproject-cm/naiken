// WP46（2026-12-08）: glb の形のデータの圧縮（KHR_draco_mesh_compression）を解く。
// three の DRACOLoader の代わりに、Worker を使わず同じスレッドで解く（共有ページ〈claude.ai の Artifact〉で Blob の Worker・別のホストへの fetch が
// 使えるか分からないため）。解く道具は three 0.170 の examples/jsm/libs/draco/gltf/ の写し（./libs/draco/）。.wasm は置けないので base64 の文字にしてある。
//   1. draco_wasm_wrapper.js（script で読む）＋ draco_decoder.wasm.b64.txt（文字を戻して wasmBinary に渡す）
//   2. 1 が使えない（WebAssembly が無い・止められている）ときは draco_decoder.js（wasm を使わない版。遅い）
// GLTFLoader.setDRACOLoader に渡す物（preload・decodeDracoFile）を返す。解く道具は glb が圧縮を使っているときだけ（最初の decodeDracoFile で）読む。
// node（tools/test_v2.mjs・tools/draco_glb.mjs）でも同じ解き方を使う（load に node 用の読み方を渡す）。
// three は import しない（tools/draco_glb.mjs が three の無い所でも使うため）。createDracoDecoder に THREE を渡す。

export const DRACO_EXT = 'KHR_draco_mesh_compression';

// glb（ArrayBuffer）の JSON の extensionsUsed（glb でなければ []）
export function glbExtensions(buf) {
  try {
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x46546c67) return []; // 'glTF'
    const len = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, len)));
    return json.extensionsUsed || [];
  } catch (e) { return []; }
}

// WP47: gzip で縮めた中身を戻す（ブラウザの DecompressionStream。Chrome 80・Safari 16.4・Firefox 113 から）。使えなければ null を返す
export const canGunzip = () => typeof DecompressionStream === 'function' && typeof Response === 'function' && typeof Blob === 'function';
export async function gunzipBuf(buf) {
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

// ブラウザで解く道具を読む（path = './libs/draco/'）。{ draco, kind: 'wasm'|'js' } を返す
// WP47: スマホ用の組（index.html の window.__boot）のときは、
//   ・draco_wasm_wrapper.js をページを開いた直後に読み始めている（window.__boot.scripts）ので、同じ物をもう一度読まない
//   ・window.__boot.draco.wasm_gz（gzip で縮めた wasm の base64。192KB → 文字 84KB）があり gzip を戻せるならそれを使う（だめなら今までの b64）
export function loadDracoBrowser(path = './libs/draco/', { timeoutMs = 20000 } = {}) {
  const BOOT = typeof window !== 'undefined' ? window.__boot : null;
  const script = (src) => {
    const pre = BOOT && BOOT.scripts && BOOT.scripts[new URL(src, location.href).href];
    if (pre) return pre;
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => res(); s.onerror = () => rej(new Error('読めない: ' + src));
      document.head.appendChild(s);
    });
  };
  const start = (cfg) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('解く道具の準備が ' + timeoutMs + 'ms で終わらない')), timeoutMs);
    cfg.onModuleLoaded = (d) => { clearTimeout(t); res({ draco: d }); }; // モジュールは then を持つので、包んで返す（DRACOLoader と同じ）
    cfg.onAbort = (w) => { clearTimeout(t); rej(new Error('解く道具が止まった: ' + w)); };
    try { window.DracoDecoderModule(cfg); } catch (e) { clearTimeout(t); rej(e); }
  });
  const b64ToBuf = (text) => {
    const bin = atob(text.replace(/\s+/g, '')), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8.buffer;
  };
  const b64Wasm = () => fetch(path + 'draco_decoder.wasm.b64.txt').then((r) => { if (!r.ok) throw new Error('wasm の文字 HTTP ' + r.status); return r.text(); }).then(b64ToBuf);
  const gzUrl = BOOT && BOOT.draco && BOOT.draco.wasm_gz;
  const wasmBin = () => (gzUrl && canGunzip()
    ? fetch(gzUrl).then((r) => { if (!r.ok) throw new Error('wasm（gzip）の文字 HTTP ' + r.status); return r.text(); }).then((t) => gunzipBuf(b64ToBuf(t)))
      .catch((e) => { console.warn('gzip の wasm を使えない。今までの b64 で読む', e); return b64Wasm(); })
    : b64Wasm());
  const wasm = async () => {
    if (typeof WebAssembly !== 'object') throw new Error('WebAssembly が無い');
    const [, buf] = await Promise.all([script(path + 'draco_wasm_wrapper.js'), wasmBin()]);
    const m = await start({ wasmBinary: buf });
    return { draco: m.draco, kind: 'wasm' };
  };
  const js = async () => { await script(path + 'draco_decoder.js'); const m = await start({}); return { draco: m.draco, kind: 'js' }; };
  return wasm().catch((e) => { console.warn('形を解く道具（wasm）を使えない。wasm を使わない版で解く', e); return js(); });
}

// GLTFLoader.setDRACOLoader に渡す物。load() は { draco, kind } を返す Promise（最初に要るときに1回だけ呼ぶ）。THREE は three の名前空間
export function createDracoDecoder(load, THREE) {
  let pending = null;
  const stats = { kind: null, n: 0, ms: 0, initMs: 0 };
  // load() の { draco } は包んだまま持つ（draco のモジュールは then を持つので、Promise の値にすると終わらない）
  const init = () => pending || (pending = (async () => { const t0 = performance.now(); const m = await load(); stats.kind = m.kind; stats.initMs = Math.round(performance.now() - t0); return m; })());
  return {
    stats,
    preload() { return this; }, // GLTFLoader は形の圧縮を使う glb のときだけ呼ぶ。道具は decodeDracoFile で読む
    warm() { init().catch(() => {}); return this; }, // 道具を先に読み始める（glb のダウンロードと並べる。index.html の window.__glb.draco が true のとき）
    decodeDracoFile(buffer, onLoad, attributeIDs, attributeTypes, vertexColorSpace, onError = () => {}) {
      return init().then((m) => {
        const t0 = performance.now();
        const r = decodeRaw(m.draco, buffer, attributeIDs, attributeTypes);
        stats.n++; stats.ms += performance.now() - t0;
        const g = new THREE.BufferGeometry();
        for (const [name, a] of Object.entries(r.attributes)) g.setAttribute(name, new THREE.BufferAttribute(a.array, a.itemSize));
        g.setIndex(new THREE.BufferAttribute(r.index, 1));
        onLoad(g);
      }).catch(onError);
    },
    dispose() {},
  };
}

const TYPES = { Float32Array, Int8Array, Int16Array, Int32Array, Uint8Array, Uint16Array, Uint32Array };
// three の DRACOLoader（DRACOWorker の decodeGeometry）と同じ解き方。glTF なので属性は一意の ID で引く。
// 返り値 { attributes: { <three の属性名>: { array, itemSize } }, index }
export function decodeRaw(draco, buffer, attributeIDs, attributeTypes) {
  const array = new Int8Array(buffer);
  const decoder = new draco.Decoder();
  let mesh = null;
  try {
    if (decoder.GetEncodedGeometryType(array) !== draco.TRIANGULAR_MESH) throw new Error('形の圧縮: 三角形の網ではない');
    mesh = new draco.Mesh();
    const st = decoder.DecodeArrayToMesh(array, array.byteLength, mesh);
    if (!st.ok() || mesh.ptr === 0) throw new Error('形の圧縮を解けない: ' + st.error_msg());
    const out = { attributes: {}, index: null };
    const numPoints = mesh.num_points();
    for (const name in attributeIDs) {
      const T = TYPES[attributeTypes[name]] || Float32Array;
      const attr = decoder.GetAttributeByUniqueId(mesh, attributeIDs[name]);
      const nc = attr.num_components(), nv = numPoints * nc, bytes = nv * T.BYTES_PER_ELEMENT;
      const ptr = draco._malloc(bytes);
      decoder.GetAttributeDataArrayForAllPoints(mesh, attr, dataType(draco, T), bytes, ptr);
      const arr = new T(draco.HEAPF32.buffer, ptr, nv).slice();
      draco._free(ptr);
      out.attributes[name] = { array: arr, itemSize: nc };
    }
    const ni = mesh.num_faces() * 3, ib = ni * 4, ip = draco._malloc(ib);
    decoder.GetTrianglesUInt32Array(mesh, ib, ip);
    const i32 = new Uint32Array(draco.HEAPF32.buffer, ip, ni);
    const index = numPoints <= 65535 ? Uint16Array.from(i32) : i32.slice(); // 元の glb と同じく、点が 65535 以下なら 16 bit
    draco._free(ip);
    out.index = index;
    return out;
  } finally {
    if (mesh) draco.destroy(mesh);
    draco.destroy(decoder);
  }
}

function dataType(draco, T) {
  switch (T) {
    case Float32Array: return draco.DT_FLOAT32;
    case Int8Array: return draco.DT_INT8;
    case Int16Array: return draco.DT_INT16;
    case Int32Array: return draco.DT_INT32;
    case Uint8Array: return draco.DT_UINT8;
    case Uint16Array: return draco.DT_UINT16;
    case Uint32Array: return draco.DT_UINT32;
  }
  return draco.DT_FLOAT32;
}
