// veniceapp — the mask's decoration, painted at load time.
// Gold leaf on gesso, the way Venetian mask-makers finish a bauta: a double
// trim along the edge with a row of beads, gilded eye rims that sweep up into
// scrolls, a red lozenge on the brow between two arabesques, a tear under
// each eye, a vine on each cheek, a scalloped band across the chin shelf.
//
// Two canvases are painted with the same strokes:
//   color — what you see
//   mr    — roughness (green) and metalness (blue), so the gold is metal
// Coordinates are the mask's own (the outline in site/3d/build_mask.py):
// about 2 wide, 2.13 tall, centred on the origin. The site projects the
// texture onto the front of the mask straight on.

export const SPAN = 1.1; // the canvas covers [-SPAN, SPAN] on both axes

function bezier(p0, p1, p2, p3, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i / n, u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}
const line = (a, b, n) => Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);

/** The same canonical outline the Blender script extrudes. */
export function outline() {
  const right = [
    ...bezier([0, 0.985], [0.14, 0.99], [0.26, 1.065], [0.4, 1.065], 16),
    ...bezier([0.4, 1.065], [0.7, 1.065], [1.0, 0.86], [1.0, 0.48], 28),
    ...line([1.0, 0.48], [0.92, 0.02], 14),
    ...bezier([0.92, 0.02], [0.9, -0.18], [0.7, -0.3], [0.5, -0.375], 20),
    ...line([0.5, -0.375], [0.71, -0.605], 10),
    ...line([0.71, -0.605], [0.585, -1.0625], 16),
    ...line([0.585, -1.0625], [0, -1.0625], 12),
  ];
  const left = right.slice(1).reverse().map(([x, y]) => [-x, y]);
  return [...right, [0, -1.0625], ...left];
}

function capsule(x0, x1, y0, y1, n = 14) {
  const r = (y1 - y0) / 2, cy = (y0 + y1) / 2, pts = [];
  for (let i = 0; i <= n; i++) {
    const a = -Math.PI / 2 + (Math.PI * i) / n;
    pts.push([x1 - r + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  for (let i = 0; i <= n; i++) {
    const a = Math.PI / 2 + (Math.PI * i) / n;
    pts.push([x0 + r + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

export function paintMask(size = 2048) {
  const color = document.createElement('canvas');
  const mr = document.createElement('canvas');
  color.width = color.height = mr.width = mr.height = size;
  const k = size / (2 * SPAN); // pixels per mask unit
  const P = (x, y) => [(x + SPAN) * k, (SPAN - y) * k];

  const looks = [
    { ctx: color.getContext('2d'), paper: '#EEE6D5', gold: '#D2AA52', goldDeep: '#A9802F', red: '#A3302A', ink: '#2A1F18', grain: true },
    // roughness in green, metalness in blue
    { ctx: mr.getContext('2d'), paper: 'rgb(0,228,0)', gold: 'rgb(0,70,255)', goldDeep: 'rgb(0,95,255)', red: 'rgb(0,150,0)', ink: 'rgb(0,200,0)', grain: false },
  ];

  const edge = outline();
  for (const L of looks) {
    const c = L.ctx;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.fillStyle = L.paper;
    c.fillRect(0, 0, size, size);

    if (L.grain) {
      // gesso: faint speckle and a little unevenness
      for (let i = 0; i < 9000; i++) {
        const x = Math.random() * size, y = Math.random() * size;
        c.fillStyle = Math.random() < 0.5 ? 'rgba(120,96,70,0.05)' : 'rgba(255,252,244,0.06)';
        c.fillRect(x, y, 1 + Math.random() * 3, 1 + Math.random() * 3);
      }
    }

    const path = (pts, close = false) => {
      c.beginPath();
      pts.forEach(([x, y], i) => (i ? c.lineTo(...P(x, y)) : c.moveTo(...P(x, y))));
      if (close) c.closePath();
    };
    const stroke = (style, w) => { c.strokeStyle = style; c.lineWidth = w * k; c.stroke(); };
    const fill = (style) => { c.fillStyle = style; c.fill(); };
    const dot = (x, y, r, style) => { c.beginPath(); c.arc(...P(x, y), r * k, 0, Math.PI * 2); fill(style); };

    // A spiral that winds inward from angle a0, radius r0, around (cx, cy).
    const spiral = (cx, cy, r0, a0, turns, dir = 1) => {
      const pts = [];
      const steps = 90 * turns;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const a = a0 + dir * t * turns * Math.PI * 2;
        const r = r0 * (1 - 0.82 * t);
        pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
      return pts;
    };
    // an almond leaf from (x, y) pointing along angle a
    const leaf = (x, y, a, len, wid, style) => {
      const tx = x + Math.cos(a) * len, ty = y + Math.sin(a) * len;
      const nx = -Math.sin(a) * wid, ny = Math.cos(a) * wid;
      const mx = (x + tx) / 2, my = (y + ty) / 2;
      c.beginPath();
      c.moveTo(...P(x, y));
      c.quadraticCurveTo(...P(mx + nx, my + ny), ...P(tx, ty));
      c.quadraticCurveTo(...P(mx - nx, my - ny), ...P(x, y));
      fill(style);
    };

    // ---------------------------------------------------- edge trim
    c.save();
    path(edge, true);
    c.clip();
    path(edge, true);
    stroke(L.gold, 0.13);   // band 0.065 wide...
    stroke(L.paper, 0.095); // ...hollowed out, leaving a fine inner line
    stroke(L.gold, 0.04);   // and a solid rim at the very edge
    c.restore();
    // beads just inside the trim
    {
      const n = edge.length;
      let area = 0;
      for (let i = 0; i < n; i++) {
        const [x1, y1] = edge[i], [x2, y2] = edge[(i + 1) % n];
        area += x1 * y2 - x2 * y1;
      }
      const inward = area > 0 ? 1 : -1;
      let acc = 0;
      for (let i = 0; i < n; i++) {
        const [xa, ya] = edge[(i - 1 + n) % n], [xb, yb] = edge[(i + 1) % n];
        const [x, y] = edge[i];
        acc += Math.hypot(xb - xa, yb - ya) / 2;
        if (acc < 0.075) continue;
        acc = 0;
        const tx = xb - xa, ty = yb - ya, l = Math.hypot(tx, ty) || 1;
        const nx = (-ty / l) * inward, ny = (tx / l) * inward;
        dot(x + nx * 0.1, y + ny * 0.1, 0.0115, L.goldDeep);
      }
    }

    // ---------------------------------------------------- symmetric work
    for (const side of [1, -1]) {
      c.save();
      if (side < 0) {
        c.translate(size, 0);
        c.scale(-1, 1);
      }
      // eye: a gilded rim, a fine outer line, and a sweep up to the temple
      path(capsule(0.17, 0.67, 0.105, 0.355), true);
      stroke(L.gold, 0.05);
      path(capsule(0.12, 0.72, 0.06, 0.4), true);
      stroke(L.gold, 0.008);
      path([...bezier([0.72, 0.25], [0.82, 0.3], [0.86, 0.42], [0.8, 0.52], 24), ...spiral(0.75, 0.5, 0.055, 0.35, 1.25, 1)]);
      stroke(L.gold, 0.016);
      leaf(0.84, 0.36, 0.2, 0.08, 0.022, L.gold);
      leaf(0.81, 0.45, 1.9, 0.07, 0.02, L.gold);
      // the tear
      c.beginPath();
      c.moveTo(...P(0.43, 0.02));
      c.bezierCurveTo(...P(0.465, -0.03), ...P(0.46, -0.07), ...P(0.43, -0.075));
      c.bezierCurveTo(...P(0.4, -0.07), ...P(0.395, -0.03), ...P(0.43, 0.02));
      fill(L.gold);

      // brow arabesques leaving the lozenge
      path([...bezier([0.07, 0.68], [0.16, 0.78], [0.3, 0.84], [0.42, 0.78], 30), ...spiral(0.38, 0.72, 0.065, 0.95, 1.3, -1)]);
      stroke(L.gold, 0.018);
      path([...bezier([0.06, 0.62], [0.14, 0.55], [0.24, 0.54], [0.3, 0.6], 24), ...spiral(0.26, 0.63, 0.045, 0.6, 1.2, 1)]);
      stroke(L.gold, 0.013);
      leaf(0.2, 0.8, 0.9, 0.07, 0.02, L.gold);
      leaf(0.3, 0.84, 0.15, 0.075, 0.021, L.gold);
      leaf(0.5, 0.82, -0.35, 0.07, 0.02, L.gold);
      dot(0.56, 0.74, 0.012, L.gold);
      dot(0.6, 0.68, 0.009, L.gold);
      dot(0.63, 0.62, 0.007, L.gold);

      // cheek vine, curling in toward the waist
      path([...bezier([0.74, 0.04], [0.72, -0.1], [0.6, -0.2], [0.48, -0.22], 26), ...spiral(0.47, -0.17, 0.05, -1.6, 1.1, -1)]);
      stroke(L.gold, 0.014);
      leaf(0.71, -0.06, -0.6, 0.075, 0.022, L.gold);
      leaf(0.64, -0.15, -1.9, 0.07, 0.02, L.gold);
      leaf(0.56, -0.2, 2.4, 0.065, 0.019, L.gold);

      // chin shelf: scallops hanging from a band
      for (let i = 0; i < 5; i++) {
        const x = 0.06 + i * 0.12;
        c.beginPath();
        c.arc(...P(x, -0.665), 0.05 * k, 0, Math.PI);
        stroke(L.gold, 0.011);
        dot(x, -0.735, 0.009, L.goldDeep);
      }
      // a curl either side of the chin motif
      path([...bezier([0.05, -0.92], [0.14, -0.96], [0.24, -0.9], [0.24, -0.82], 20), ...spiral(0.19, -0.82, 0.05, 0, 1.15, 1)]);
      stroke(L.gold, 0.014);
      c.restore();
    }

    // ---------------------------------------------------- centre pieces
    // brow lozenge: red, edged in gold, crowned with a fan of beads
    path([[0, 0.76], [0.06, 0.66], [0, 0.56], [-0.06, 0.66]], true);
    fill(L.red);
    stroke(L.gold, 0.014);
    for (let i = 0; i < 5; i++) {
      const a = Math.PI / 2 + ((i - 2) * Math.PI) / 9;
      dot(Math.cos(a) * 0.15, 0.66 + Math.sin(a) * 0.15, i === 2 ? 0.014 : 0.01, L.gold);
    }
    // chin band and its motif
    path([[-0.64, -0.665], [0.64, -0.665]]);
    stroke(L.gold, 0.014);
    path([[0, -0.78], [0.045, -0.86], [0, -0.96], [-0.045, -0.86]], true);
    fill(L.red);
    stroke(L.gold, 0.011);
    dot(0, -0.74, 0.012, L.gold);
  }
  return { color, mr };
}
