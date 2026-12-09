// v2（2026-12-06 WP18）: 歩いて回る動画の道筋（tools/tour.json）を、時刻 t の姿勢にする。DOM に依存しない（node の試験からも呼ぶ）。
// tour.json: { points: [{ t, x, z, yaw, pitch }], events: [{ t, open|close: <収納id> } | { t, door: <扉のノード名> }] }
//   x, z は three.js の m（x = 図面の右、z = 図面の下）。yaw は度: 0 = 図面の上を見る、90 = 左、-90 = 右、180 = 下（ビューアの state.yaw と同じ向き）。
//   pitch は度（上が +）。
// 補間: 点の間を3次のエルミート曲線でつなぐ。接線は Catmull–Rom（前後の点の差 ÷ 時刻の差）。
//   位置が前か後ろの点と同じ点（＝立ち止まる点）、"stop": true の点、最初と最後の点は接線 0（なめらかに止まり、なめらかに歩き出す）。
//   （make_tour.py は、とどまる間もゆっくり向きを変え・少し前へ寄るので、とどまりの両端に stop を付ける。画面が止まりきらないように）
//   向き（yaw）は前の点から最短の回り方になるよう 360° をほどいてから同じように補間する（前後と同じ向きの点は接線 0）。
const D2R = Math.PI / 180;
const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

export function makeTour(tour) {
  const P = (tour && Array.isArray(tour.points) ? tour.points : []).map((p) => ({ t: +p.t, x: +p.x, z: +p.z, yaw: +p.yaw || 0, pitch: +p.pitch || 0, stop: !!p.stop }))
    .filter((p) => [p.t, p.x, p.z].every(Number.isFinite)).sort((a, b) => a.t - b.t);
  if (P.length < 2) throw new Error('tour.json の points が 2 つ以上いる');
  for (let i = 1; i < P.length; i++) P[i].yaw = P[i - 1].yaw + wrap180(P[i].yaw - P[i - 1].yaw); // 最短の回り方
  const n = P.length;
  const same = (a, b, k) => Math.abs(a[k] - b[k]) < 1e-4;
  const tangent = (i, keys) => {
    if (i === 0 || i === n - 1 || P[i].stop) return keys.map(() => 0);
    const a = P[i - 1], b = P[i], c = P[i + 1];
    if (keys.every((k) => same(a, b, k)) || keys.every((k) => same(b, c, k))) return keys.map(() => 0);
    return keys.map((k) => (c[k] - a[k]) / (c.t - a.t));
  };
  const mPos = P.map((_, i) => tangent(i, ['x', 'z'])), mYaw = P.map((_, i) => tangent(i, ['yaw'])), mPit = P.map((_, i) => tangent(i, ['pitch']));
  const events = (tour && Array.isArray(tour.events) ? tour.events : []).filter((e) => Number.isFinite(+e.t)).map((e) => ({ ...e, t: +e.t })).sort((a, b) => a.t - b.t);
  const duration = P[n - 1].t;

  function pose(t) {
    t = Math.max(P[0].t, Math.min(duration, t));
    let i = 0;
    while (i < n - 2 && t > P[i + 1].t) i++;
    const a = P[i], b = P[i + 1], h = b.t - a.t, u = h > 0 ? (t - a.t) / h : 0;
    const u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
    const H = (k, m, j) => h00 * a[k] + h10 * h * m[i][j] + h01 * b[k] + h11 * h * m[i + 1][j];
    const yawDeg = H('yaw', mYaw, 0), pitchDeg = H('pitch', mPit, 0);
    return { x: H('x', mPos, 0), z: H('z', mPos, 1), yaw: yawDeg * D2R, pitch: pitchDeg * D2R, yawDeg, pitchDeg };
  }
  return { points: P, events, duration, pose };
}
