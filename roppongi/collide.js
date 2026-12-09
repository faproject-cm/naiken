// 当たり判定と床の高さ。DOM に依存しない（node でも動く）。
import * as THREE from 'three';

const COLLIDE_PREFIX = ['wall_', 'door_', 'furn_', 'fix_'];

// メッシュ自身か祖先の名前の接頭辞で種別を決める
export function classify(obj) {
  for (let o = obj; o; o = o.parent) {
    const n = (o.name || '').toLowerCase();
    if (n.startsWith('floor_')) return 'floor';
    // 2026-12-08: 上がり框（deco_kamachi_）も踏める床に数える。f15 から框の下の上の床を框の奥の面まで縮めたので、
    //   框の上（奥行 6cm）に床が無く、5cm 刻みで歩く Walker が玄関から廊下へ上がれなくなっていた
    if (n.startsWith('deco_kamachi_')) return 'floor';
    if (n.startsWith('ceil_')) return 'ceil';
    if (COLLIDE_PREFIX.some((p) => n.startsWith(p))) return 'collide';
  }
  return null;
}

// レイ判定用: 材質が片面でも裏からも当たるようにする（見た目は変えない）
const DS = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const meshRaycast = THREE.Mesh.prototype.raycast;
function makeDoubleSidedRaycast(mesh) {
  if (mesh.userData.__dsRay) return;
  mesh.userData.__dsRay = true;
  mesh.raycast = function (rc, hits) {
    const m = this.material;
    this.material = DS;
    meshRaycast.call(this, rc, hits);
    this.material = m;
  };
}

// WP48（2026-12-08）: 当たり判定のレイを速くする（結果は three の Mesh.raycast〈裏からも当たる〉と同じ: いちばん近い当たりの距離・その面の向き・物）。
//   家具の網（台所の棚 600〜900・便器 3500・浴槽 6000 三角形など）に 1 コマ 96 本以上のレイを当てると、three は網ごとに全部の三角形を調べるので、
//   台所で押し戻し 1 回 5.7ms（この Mac・CPU を遅くしないとき）、スマホの真似（CPU 4 倍遅い）で Walker だけで 1 コマ 20〜130ms かかり、歩くとカクついた（tools/walk_probe.mjs）。
//   網ごとに、網の中の座標で三角形を CELL_M 四方の升（XYZ）に分けておき（最初に当てるときに作る。扉を回しても網の中の座標は変わらない）、
//   レイの線分（長さ far まで）が網の箱に入るときだけ、線分の範囲の升の三角形を調べる。線分に当たり得る三角形は必ずどれかの升に入っているので、当たりは今までと同じ。
const CELL_M = 0.2;
const _inv = new THREE.Matrix4(), _lo = new THREE.Vector3(), _le = new THREE.Vector3(), _lr = new THREE.Ray();
const _va = new THREE.Vector3(), _vb = new THREE.Vector3(), _vc = new THREE.Vector3(), _hp = new THREE.Vector3(), _hw = new THREE.Vector3();
function gridOf(mesh) {
  const geo = mesh.geometry;
  if (geo.userData.__wkGrid) return geo.userData.__wkGrid;
  const pos = geo.attributes.position, idx = geo.index, n = Math.floor((idx ? idx.count : pos.count) / 3);
  if (!geo.boundingBox) geo.computeBoundingBox();
  const bb = geo.boundingBox, o = bb.min;
  // 升は網の中の座標で CELL_M 四方（world と同じ大きさ。網の拡大縮小は 1 のはず。違っても当たりは同じで速さだけ変わる）。1 辺 64 升まで
  const nx = Math.min(64, Math.max(1, Math.ceil((bb.max.x - o.x) / CELL_M))), ny = Math.min(64, Math.max(1, Math.ceil((bb.max.y - o.y) / CELL_M))), nz = Math.min(64, Math.max(1, Math.ceil((bb.max.z - o.z) / CELL_M)));
  const sx = Math.max(1e-9, (bb.max.x - o.x) / nx), sy = Math.max(1e-9, (bb.max.y - o.y) / ny), sz = Math.max(1e-9, (bb.max.z - o.z) / nz);
  const ci = (v, o0, s0, n0) => Math.min(n0 - 1, Math.max(0, Math.floor((v - o0) / s0)));
  const cx = (x) => ci(x, o.x, sx, nx), cy = (y) => ci(y, o.y, sy, ny), cz = (z) => ci(z, o.z, sz, nz);
  const lists = new Array(nx * ny * nz);
  const vi = (k) => (idx ? idx.getX(k) : k);
  for (let t = 0; t < n; t++) {
    const a = vi(3 * t), b = vi(3 * t + 1), c = vi(3 * t + 2);
    const xs = [pos.getX(a), pos.getX(b), pos.getX(c)], ys = [pos.getY(a), pos.getY(b), pos.getY(c)], zs = [pos.getZ(a), pos.getZ(b), pos.getZ(c)];
    const i0 = cx(Math.min(...xs)), i1 = cx(Math.max(...xs)), j0 = cy(Math.min(...ys)), j1 = cy(Math.max(...ys)), k0 = cz(Math.min(...zs)), k1 = cz(Math.max(...zs));
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const q = (k * ny + j) * nx + i; (lists[q] || (lists[q] = [])).push(t); }
  }
  const cells = lists.map((l) => (l ? Int32Array.from(l) : null));
  const g = { bb, nx, ny, nz, cells, n, stamp: new Uint32Array(n), mark: 0, cx, cy, cz, vi, pos };
  geo.userData.__wkGrid = g;
  return g;
}
// mesh のレイ（world の o・向き d〈長さ 1〉・長さ far）のいちばん近い当たり。inv = mesh.matrixWorld の逆。
// out（{ distance, normal（網の中の向き）, object, tri }）より近ければ入れ替える（three と同じく、同じ距離なら先の網・番号の小さい三角形）
function castMesh(mesh, inv, o, d, far, out) {
  const g = gridOf(mesh);
  _lo.copy(o).applyMatrix4(inv); _le.copy(d).multiplyScalar(far).add(o).applyMatrix4(inv);
  _lr.origin.copy(_lo); _lr.direction.copy(d).transformDirection(inv);
  // 網の箱に far までに入らなければ当たらない（three の箱の確かめと同じ考え。線分で見る）。
  //   始まりが箱の中なら必ず調べる（Ray.intersectBox は始まりが箱の中だと出口を返すので、距離では決めない）
  if (!g.bb.containsPoint(_lo)) {
    if (!_lr.intersectBox(g.bb, _hp)) return false;
    if (_hw.copy(_hp).applyMatrix4(mesh.matrixWorld).distanceTo(o) > far) return false;
  }
  const e = 1e-6;
  const i0 = g.cx(Math.min(_lo.x, _le.x) - e), i1 = g.cx(Math.max(_lo.x, _le.x) + e);
  const j0 = g.cy(Math.min(_lo.y, _le.y) - e), j1 = g.cy(Math.max(_lo.y, _le.y) + e);
  const k0 = g.cz(Math.min(_lo.z, _le.z) - e), k1 = g.cz(Math.max(_lo.z, _le.z) + e);
  if (++g.mark > 0xfffffff0) { g.stamp.fill(0); g.mark = 1; }
  let found = false;
  for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const L = g.cells[(k * g.ny + j) * g.nx + i]; if (!L) continue;
    for (let q = 0; q < L.length; q++) {
      const t = L[q]; if (g.stamp[t] === g.mark) continue; g.stamp[t] = g.mark;
      const a = g.vi(3 * t), b = g.vi(3 * t + 1), c = g.vi(3 * t + 2);
      _va.fromBufferAttribute(g.pos, a); _vb.fromBufferAttribute(g.pos, b); _vc.fromBufferAttribute(g.pos, c);
      if (!_lr.intersectTriangle(_va, _vb, _vc, false, _hp)) continue;
      const dist = _hw.copy(_hp).applyMatrix4(mesh.matrixWorld).distanceTo(o);
      if (dist > far) continue;
      if (dist < out.distance || (dist === out.distance && out.object === mesh && t < out.tri)) {
        out.distance = dist; out.object = mesh; out.tri = t; THREE.Triangle.getNormal(_va, _vb, _vc, out.normal); found = true;
      }
    }
  }
  return found;
}

export function collectParts(root) {
  root.updateMatrixWorld(true);
  const floors = [], colliders = [], ceils = [];
  root.traverse((o) => {
    if (!o.isMesh) return;
    const k = classify(o);
    if (k === 'floor') floors.push(o);
    else if (k === 'ceil') ceils.push(o);
    else if (k === 'collide') { makeDoubleSidedRaycast(o); colliders.push(o); }
  });
  return { floors, colliders, ceils };
}

export class Walker {
  // radius は体の半径。尖った角で取りこぼす分の余裕 margin(3cm) を足して判定する
  // fast: WP48 の速いレイ（castMesh）。false で今までの three の intersectObjects（比べ・確かめ用）
  // planeCos: WP48。この cos より斜めのレイで面が近いときは、面が体の真横まで続いているかを確かめ、続いていなければ当たった点から離す（_planeAt）。0.2 で今まで（確かめない）
  constructor({ floors, colliders, radius = 0.25, margin = 0.03, maxStep = 0.08, fast = true, planeCos = 0.966 }) {
    radius += margin;
    this.fast = fast;
    this.planeCos = planeCos;
    this._hit = { distance: Infinity, normal: new THREE.Vector3(), object: null, tri: -1 }; this._hit.face = this._hit;
    this._invs = [];
    this.floors = floors;
    this.colliders = colliders;
    this.R = radius;
    // 静的な箱を前計算し、近い物だけレイの相手にする（軽さのため）
    this.boxes = colliders.map((m) => new THREE.Box3().setFromObject(m));
    this._near = [];
    this.maxStep = maxStep;
    this.rc = new THREE.Raycaster();
    this.pos = new THREE.Vector3(); // y は床の高さ（目の高さは含まない）
    this.dirs = [];
    const N = 24; // 15度ごと。レイ長を R/cos7.5° にして取りこぼしを防ぐ
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      this.dirs.push(new THREE.Vector3(Math.sin(a), 0, Math.cos(a)));
    }
    this.heights = [0.15, 0.5, 0.9, 1.4];
    this.rayLen = radius / Math.cos(Math.PI / 24) + 0.005;
    this._o = new THREE.Vector3();
    this._n = new THREE.Vector3();
    this._down = new THREE.Vector3(0, -1, 0);
  }

  // v2（2026-12-06）: 扉の開け閉めで当たり判定の物を足す・外す。on=true で足す（無ければ）、false で外す（あれば）
  setCollider(mesh, on) {
    const i = this.colliders.indexOf(mesh);
    if (on && i < 0) {
      makeDoubleSidedRaycast(mesh);
      mesh.updateWorldMatrix(true, false);
      this.colliders.push(mesh);
      this.boxes.push(new THREE.Box3().setFromObject(mesh));
    } else if (!on && i >= 0) {
      this.colliders.splice(i, 1);
      this.boxes.splice(i, 1);
    }
  }

  // v2: 物が動いた（扉を回した）あとに、前計算の箱を作り直す
  refreshBoxes() {
    this.boxes = this.colliders.map((m) => { m.updateWorldMatrix(true, false); return new THREE.Box3().setFromObject(m); });
  }

  // (x,z) の床の高さ。無ければ null。fromY の 0.5m 上から 1m 下まで見る
  // 床どうしの継ぎ目で取りこぼさないよう、外れたら 1cm ずらして見直す
  floorAt(x, z, fromY) {
    const off = [[0, 0], [0.01, 0], [-0.01, 0], [0, 0.01], [0, -0.01]];
    for (const [ox, oz] of off) {
      this._o.set(x + ox, fromY + 0.5, z + oz);
      this.rc.set(this._o, this._down);
      this.rc.near = 0; this.rc.far = 1.0;
      const h = this.rc.intersectObjects(this.floors, false);
      if (h.length) return h[0].point.y;
    }
    return null;
  }

  // 初期配置。床が見つからなければ false
  place(x, z) {
    this._o.set(x, 1.0, z);
    this.rc.set(this._o, this._down);
    this.rc.near = 0; this.rc.far = 3;
    const h = this.rc.intersectObjects(this.floors, false);
    if (!h.length) return false;
    this.pos.set(x, h[0].point.y, z);
    return true;
  }

  // 壁にめり込んだ分だけ法線方向へ押し戻す（これで壁に沿って滑る）
  _pushOut() {
    const R = this.R, p = this.pos, m = R + 0.1;
    const near = this._near; near.length = 0;
    for (let i = 0; i < this.boxes.length; i++) {
      const b = this.boxes[i];
      if (p.x > b.min.x - m && p.x < b.max.x + m && p.z > b.min.z - m && p.z < b.max.z + m) near.push(this.colliders[i]);
    }
    if (!near.length) return;
    if (this.fast) { // WP48: 近い物の逆行列はこの押し戻しの間は変わらない
      for (let i = 0; i < near.length; i++) { if (!this._invs[i]) this._invs[i] = new THREE.Matrix4(); this._invs[i].copy(near[i].matrixWorld).invert(); }
    }
    const H = this._hit;
    for (let it = 0; it < 3; it++) {
      let moved = false;
      for (const h of this.heights) {
        for (const d of this.dirs) {
          this._o.set(p.x, p.y + h, p.z);
          let hit;
          if (this.fast) {
            H.distance = Infinity; H.object = null; H.tri = -1;
            for (let i = 0; i < near.length; i++) castMesh(near[i], this._invs[i], this._o, d, this.rayLen, H);
            if (!H.object) continue;
            hit = H; // hit.face.normal・hit.object は three の当たりと同じ形（face = 自分。constructor）
          } else {
            this.rc.set(this._o, d);
            this.rc.near = 0; this.rc.far = this.rayLen;
            const hits = this.rc.intersectObjects(near, false);
            if (!hits.length) continue;
            hit = hits[0];
          }
          const n = this._n;
          if (hit.face) n.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
          else n.set(0, 0, 0);
          n.y = 0;
          let dist;
          if (n.lengthSq() < 1e-6) { n.copy(d).negate(); dist = hit.distance; }
          else {
            n.normalize();
            if (n.dot(d) > 0) n.negate();
            const c = -d.dot(n);
            dist = c > 0.2 ? hit.distance * c : hit.distance;
            if (c <= 0.2) n.copy(d).negate();
            // WP48: 斜めのレイ（0.2 < c < planeCos）で「面を広げた距離」が体の半径より近いときは、その面が本当に体の真横まで続いているかを
            //   面の向きのレイ 1 本で確かめる。続いていれば今までどおり面の向きに押す（壁に沿って滑る）。続いていなければ（横で終わっている壁の角）
            //   当たった点からまっすぐ離す（点までの距離）。今までは角でも面を無限に広げて「7cm 先の壁」と数え、1 コマで最大 21cm 押し戻し、
            //   壁・棚に沿って押し付けると数コマおきにカメラが跳ねた（LD の腰の高さの棚の端の先の壁など。tools/walker_jitter.mjs）
            else if (c < this.planeCos && dist < R && !this._planeAt(near, this._o, n, dist)) { dist = hit.distance; n.copy(d).negate(); }
          }
          if (dist < R) {
            const push = Math.min(R - dist + 0.002, R);
            p.x += n.x * push; p.z += n.z * push;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
  }

  // WP48: o から面の向き（n の逆）へ dist ± 1cm の所に面があるか（斜めのレイで当たった面が体の真横まで続いているか）
  _planeAt(near, o, n, dist) {
    const dir = this._pd || (this._pd = new THREE.Vector3());
    dir.copy(n).negate();
    const far = dist + 0.01;
    if (this.fast) {
      const H2 = this._hit2 || (this._hit2 = { distance: Infinity, normal: new THREE.Vector3(), object: null, tri: -1 });
      H2.distance = Infinity; H2.object = null; H2.tri = -1;
      for (let i = 0; i < near.length; i++) castMesh(near[i], this._invs[i], o, dir, far, H2);
      return !!H2.object && Math.abs(H2.distance - dist) < 0.01;
    }
    this.rc.set(o, dir); this.rc.near = 0; this.rc.far = far;
    const hits = this.rc.intersectObjects(near, false);
    return hits.length > 0 && Math.abs(hits[0].distance - dist) < 0.01;
  }

  _commit(x0, z0, y0, nx, nz) {
    const p = this.pos;
    p.x = nx; p.z = nz;
    this._pushOut();
    const fy = this.floorAt(p.x, p.z, y0);
    if (fy === null || Math.abs(fy - y0) > this.maxStep) {
      p.x = x0; p.z = z0; p.y = y0;
      return false;
    }
    p.y = fy;
    return true;
  }

  _sub(sx, sz) {
    const p = this.pos, x0 = p.x, z0 = p.z, y0 = p.y;
    if (this._commit(x0, z0, y0, x0 + sx, z0 + sz)) return;
    if (sx !== 0 && this._commit(x0, z0, y0, x0 + sx, z0)) return;
    if (sz !== 0) this._commit(x0, z0, y0, x0, z0 + sz);
  }

  // dx,dz だけ動こうとする。実際に動いた距離を返す
  move(dx, dz) {
    const len = Math.hypot(dx, dz);
    if (len < 1e-9) return 0;
    const n = Math.ceil(len / 0.05); // 1回 5cm 以下に刻む（すり抜け防止）
    const sx = dx / n, sz = dz / n;
    const x0 = this.pos.x, z0 = this.pos.z;
    for (let i = 0; i < n; i++) this._sub(sx, sz);
    return Math.hypot(this.pos.x - x0, this.pos.z - z0);
  }
}

// 最初の立ち位置を floor_ から自動で決める。
// 一番低い床の中心から、他の（高い）床の重心の方へ進み、段差（上がり框）の 0.4m 手前に置く。
export function autoStart(walker) {
  const floors = walker.floors;
  const info = floors.map((m) => {
    const b = new THREE.Box3().setFromObject(m);
    return { b, top: b.max.y, area: (b.max.x - b.min.x) * (b.max.z - b.min.z) };
  });
  const low = info.reduce((a, c) => (c.top < a.top ? c : a));
  const lc = low.b.getCenter(new THREE.Vector3());
  let sx = 0, sz = 0, sa = 0;
  for (const f of info) {
    if (f.top > low.top + 0.02) {
      const c = f.b.getCenter(new THREE.Vector3());
      sx += c.x * f.area; sz += c.z * f.area; sa += f.area;
    }
  }
  let yaw = 0, x = lc.x, z = lc.z;
  if (sa > 0) {
    let dx = sx / sa - lc.x, dz = sz / sa - lc.z;
    const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
    yaw = Math.atan2(-dx, -dz);
    const y0 = walker.floorAt(lc.x, lc.z, low.top) ;
    if (y0 !== null) {
      for (let t = 0; t < 4; t += 0.05) {
        const yy = walker.floorAt(lc.x + dx * t, lc.z + dz * t, y0);
        if (yy !== null && yy > y0 + 0.02) {
          const back = Math.max(0, t - 0.4);
          x = lc.x + dx * back; z = lc.z + dz * back;
          break;
        }
      }
    }
  }
  return { x, z, yaw };
}
