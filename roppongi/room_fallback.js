// glb が無いときの仮の部屋。名前・単位は本番 glb の約束と同じ（m, Y 上, 接頭辞）。
// 玄関(床 -0.04) → 廊下 → 洋室（東）/ DK（奥）。全体 3.9m x 7.2m。
import * as THREE from 'three';

function checker(c1, c2) {
  if (typeof document === 'undefined') return null;
  const cv = document.createElement('canvas'); cv.width = cv.height = 64;
  const g = cv.getContext('2d');
  g.fillStyle = c1; g.fillRect(0, 0, 64, 64);
  g.fillStyle = c2; g.fillRect(0, 0, 32, 32); g.fillRect(32, 32, 32, 32);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

export function buildFallbackRoom() {
  const root = new THREE.Group();
  root.name = 'fallback_room';
  const H = 2.4;
  const rects = [];

  const floor = (name, x0, z0, x1, z1, y, c1, c2) => {
    const w = x1 - x0, d = z1 - z0;
    const g = new THREE.PlaneGeometry(w, d); g.rotateX(-Math.PI / 2);
    const tex = checker(c1, c2);
    if (tex) tex.repeat.set(w / 0.5, d / 0.5);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial(tex ? { map: tex } : { color: c1 }));
    m.name = name; m.position.set((x0 + x1) / 2, y, (z0 + z1) / 2);
    root.add(m);
  };
  const box = (name, x0, z0, x1, z1, y0, y1, color) => {
    const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color }));
    m.name = name; m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    root.add(m);
    rects.push({ name, x0, z0, x1, z1, y0, y1 });
  };

  // 床
  floor('floor_genkan', 0, 0, 1.2, 1.0, -0.04, '#8a8d93', '#7a7d83');
  floor('floor_hall', 0, 1.0, 1.2, 3.6, 0, '#c9a77c', '#bf9d72');
  floor('floor_door_a', 1.2, 1.6, 1.3, 2.5, 0, '#c9a77c', '#bf9d72');
  floor('floor_yoshitsu', 1.3, 0, 3.9, 3.6, 0, '#9fb7d9', '#94acd0');
  floor('floor_door_b', 0.2, 3.6, 1.0, 3.7, 0, '#c9a77c', '#bf9d72');
  floor('floor_dk', 0, 3.7, 3.9, 7.2, 0, '#e2c58f', '#d8ba84');

  // 壁（外周は内面がちょうど 0 / 3.9 / 7.2 になる）
  const wc = '#f1ede4', wHall = '#d9d9d9', wYo = '#cfe0f3', wDk = '#f6e7c8';
  box('wall_s', -0.1, -0.1, 4.0, 0, -0.04, H, wc);
  box('wall_w', -0.1, 0, 0, 7.2, -0.04, H, wHall);
  box('wall_e', 3.9, 0, 4.0, 7.2, -0.04, H, wYo);
  box('wall_n', -0.1, 7.2, 4.0, 7.3, -0.04, H, wDk);
  box('wall_in_a', 1.2, 0, 1.3, 1.6, -0.04, H, wHall);
  box('wall_in_b', 1.2, 2.5, 1.3, 3.6, 0, H, wHall);
  box('wall_in_c', 0, 3.6, 0.2, 3.7, 0, H, wHall);
  box('wall_in_d', 1.0, 3.6, 3.9, 3.7, 0, H, wYo);
  // 家具・設備・扉
  box('furn_table', 1.2, 5.0, 2.4, 6.0, 0, 0.75, '#8b5a2b');
  box('fix_kitchen', 2.7, 6.4, 3.9, 7.2, 0, 0.9, '#b8c0c8');
  box('furn_bed', 2.6, 0.0, 3.9, 2.0, 0, 0.5, '#d08a8a');
  box('door_closet', 2.0, 3.5, 3.0, 3.6, 0, 2.0, '#a77b52');

  // 天井
  const cg = new THREE.PlaneGeometry(3.9, 7.2); cg.rotateX(Math.PI / 2);
  const ceil = new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ color: '#ffffff' }));
  ceil.name = 'ceil_all'; ceil.position.set(1.95, H, 3.6);
  root.add(ceil);

  root.userData.colliderRects = rects;
  return root;
}
