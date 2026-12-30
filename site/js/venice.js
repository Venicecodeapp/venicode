// venicode — the set behind the mask: the lagoon at night.
// A sky with stars and a moon; two layers of skyline (domes, a campanile,
// palazzi with Venetian funnel chimneys, lit windows); water that ripples and
// breaks the moon and the windows into glints; mooring poles; mist on the
// horizon; lantern light drifting up. Everything here is procedural — no
// textures are downloaded.
//
// `travel` slides the city past as the page scrolls (the sky and moon stay,
// as distant things do); `tint` is the colour of the current section, and
// warms or cools the horizon.
import * as THREE from 'three';

const NOISE = /* glsl */ `
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; }
    return v;
  }
`;

const WATER_Y = -3.2;
const CAMERA_Z = 7;

function seeded(seed) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

/** One row of city, as a filled silhouette plus window positions. */
function skyline(rand, { from, to, scale }) {
  const s = new THREE.Shape();
  const windows = [];
  let x = from;
  s.moveTo(x, -2);
  s.lineTo(x, 1);
  const tops = []; // spires and lanterns, added after the outline
  while (x < to) {
    const r = rand();
    if (r < 0.07) {
      // a domed church: drum, dome, lantern
      const w = (2.8 + rand() * 1.2) * scale, h = (1.8 + rand() * 0.8) * scale;
      s.lineTo(x, h);
      s.lineTo(x + 0.35 * scale, h);
      s.absarc(x + w / 2, h, w / 2 - 0.35 * scale, Math.PI, 0, true);
      s.lineTo(x + w, h);
      tops.push([x + w / 2, h + w / 2 - 0.35 * scale, 0.18 * scale, 0.7 * scale]);
      x += w;
    } else if (r < 0.11) {
      // a campanile with its pyramid cap
      const w = 0.75 * scale, h = (3.6 + rand() * 1.4) * scale;
      s.lineTo(x, h);
      s.lineTo(x - 0.06 * scale, h);
      s.lineTo(x + w / 2, h + 1.5 * scale);
      s.lineTo(x + w + 0.06 * scale, h);
      s.lineTo(x + w, h);
      windows.push([x + w / 2, h - 0.5 * scale, 1.6]);
      x += w;
    } else if (r < 0.2) {
      // a church front with a pediment
      const w = (2 + rand()) * scale, h = (1.9 + rand() * 0.8) * scale;
      s.lineTo(x, h);
      s.lineTo(x + w / 2, h + 0.8 * scale);
      s.lineTo(x + w, h);
      x += w;
    } else {
      // a palazzo, sometimes with a funnel chimney
      const w = (1 + rand() * 2.2) * scale, h = (0.9 + rand() * 1.4) * scale;
      s.lineTo(x, h);
      if (rand() < 0.55) {
        const cx = x + w * (0.2 + rand() * 0.6);
        const u = 0.07 * scale;
        s.lineTo(cx - u, h);
        s.lineTo(cx - u, h + 0.35 * scale);
        s.lineTo(cx - 2.3 * u, h + 0.58 * scale);
        s.lineTo(cx + 2.3 * u, h + 0.58 * scale);
        s.lineTo(cx + u, h + 0.35 * scale);
        s.lineTo(cx + u, h);
      }
      s.lineTo(x + w, h);
      // rows of windows, a few of them lit
      for (let wy = 0.35 * scale; wy < h - 0.2 * scale; wy += 0.42 * scale) {
        for (let wx = x + 0.25 * scale; wx < x + w - 0.15 * scale; wx += 0.32 * scale) {
          if (rand() < 0.16) windows.push([wx, wy, 0.6 + rand()]);
        }
      }
      x += w;
    }
  }
  s.lineTo(x, -2);
  s.lineTo(from, -2);
  const geos = [new THREE.ShapeGeometry(s, 4)];
  for (const [cx, cy, w, h] of tops) {
    const t = new THREE.Shape();
    t.moveTo(cx - w / 2, cy - 0.05);
    t.lineTo(cx - w / 2, cy + h * 0.6);
    t.lineTo(cx, cy + h);
    t.lineTo(cx + w / 2, cy + h * 0.6);
    t.lineTo(cx + w / 2, cy - 0.05);
    geos.push(new THREE.ShapeGeometry(t));
  }
  return { geos, windows };
}

function discTexture(draw, size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function buildVenice(scene, { reduce }) {
  const tint = { value: new THREE.Color('#D9463B') };
  const time = { value: 0 };
  const MOON_Z = -46;

  // ------------------------------------------------------------ sky
  const sky = new THREE.Mesh(
    new THREE.PlaneGeometry(320, 140),
    new THREE.ShaderMaterial({
      uniforms: { uTint: tint, uTime: time, uTop: { value: new THREE.Color('#07060A') }, uHorizon: { value: new THREE.Color('#2B1D1A') } },
      vertexShader: `varying vec3 vW;
        void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `uniform vec3 uTint, uTop, uHorizon; uniform float uTime; varying vec3 vW;
        ${NOISE}
        void main() {
          float h = vW.y;
          vec3 col = mix(uHorizon, uTop, pow(smoothstep(-6.0, 26.0, h), 0.55));
          col += uTint * 0.16 * exp(-pow((h + 4.5) / 6.0, 2.0));
          // thin high cloud, lit from below
          float cl = fbm(vec2(vW.x * 0.05 + uTime * 0.006, h * 0.16));
          col += uHorizon * 0.5 * smoothstep(0.55, 0.85, cl) * smoothstep(-2.0, 8.0, h) * (1.0 - smoothstep(8.0, 22.0, h));
          // stars, twinkling, thinning toward the horizon
          vec2 g = vW.xy * 1.1;
          float r = hash(floor(g));
          if (r > 0.982) {
            vec2 f = fract(g) - 0.5;
            float tw = 0.55 + 0.45 * sin(uTime * (1.0 + r * 2.0) + r * 60.0);
            col += vec3(0.95, 0.9, 0.8) * smoothstep(0.09, 0.0, length(f)) * tw * smoothstep(1.0, 12.0, h) * 0.9;
          }
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
      depthWrite: false,
    }),
  );
  sky.position.z = -55;
  sky.renderOrder = -10;
  scene.add(sky);

  // ------------------------------------------------------------ moon
  // Lit from the side by a sun nobody sees, so it has phases. The stage moves
  // it, sizes it and turns it: 0 is full, a quarter turn is half, half a turn
  // is dark. `uEclipse` lights the ring that is left when it is covered.
  const moonU = {
    uTint: tint, uTime: time, uPhase: { value: 0 }, uEclipse: { value: 0 }, uBright: { value: 1 },
  };
  const moon = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: moonU,
    vertexShader: `varying vec2 vP; void main() { vP = position.xy * 3.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform vec3 uTint; uniform float uTime, uPhase, uEclipse, uBright; varying vec2 vP;
      ${NOISE}
      void main() {
        float r = length(vP);
        float px = fwidth(r);
        float disc = 1.0 - smoothstep(1.0 - px, 1.0 + px, r);
        vec3 n = vec3(vP, sqrt(max(0.0, 1.0 - r * r)));
        vec3 sun = vec3(sin(uPhase), 0.0, cos(uPhase));
        // seas and craters, bent around the ball
        vec2 q = n.xy / (0.65 + 0.5 * n.z);
        float seas = smoothstep(0.42, 0.7, fbm(q * 1.7 + 3.1));
        float rough = fbm(q * 9.0) * 0.55 + fbm(q * 23.0) * 0.45;
        float lit = smoothstep(-0.05, 0.32, dot(n, sun) + (rough - 0.5) * 0.14);
        vec3 face = vec3(0.90, 0.85, 0.74) * (0.72 + 0.42 * rough) * (1.0 - 0.36 * seas);
        float full = 0.5 + 0.5 * cos(uPhase);
        vec3 col = face * (lit * uBright + 0.012) * disc;
        float outside = max(0.0, r - 1.0);
        // haze around the lit part
        float side = 0.5 + 0.5 * dot(normalize(vP + 1e-4), normalize(vec2(sun.x, 0.0) + 1e-4));
        float haze = exp(-outside * 3.2) * (1.0 - disc) * mix(side * side, 1.0, full);
        haze *= 1.0 - smoothstep(1.7, 2.9, r);
        col += vec3(0.78, 0.68, 0.52) * haze * 0.17 * uBright * (0.35 + 0.65 * full);
        // the corona: long uneven rays and one thin bright edge
        float ang = atan(vP.y, vP.x);
        float rays = 0.55 + 0.9 * noise(vec2(cos(ang), sin(ang)) * 3.2 + uTime * 0.03) * noise(vec2(cos(ang), sin(ang)) * 9.0 - uTime * 0.02);
        float corona = exp(-outside * 5.0) * rays * (1.0 - disc) * (1.0 - smoothstep(1.7, 2.9, r));
        float edge = exp(-pow((r - 1.004) / 0.012, 2.0));
        vec3 fire = mix(uTint, vec3(1.0, 0.45, 0.16), 0.16);
        col += uEclipse * (fire * corona * 0.5 + (fire + vec3(0.2, 0.1, 0.05)) * edge * 0.8);
        float a = max(disc, 0.0);
        gl_FragColor = vec4(col, a);
        #include <colorspace_fragment>
      }`,
    // Blended, but drawn with the solid things: the city has to come after it.
    transparent: false,
    depthWrite: false,
    premultipliedAlpha: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  }));
  moon.renderOrder = -9;
  scene.add(moon);

  // ------------------------------------------------------------ the city, which travels
  const travel = new THREE.Group();
  scene.add(travel);

  const rand = seeded(1797);
  const rows = [
    { z: -42, from: -110, to: 110, scale: 1.35, color: '#1B1513', winAlpha: 0.3, haze: 1.5 },
    { z: -30, from: -90, to: 90, scale: 1.0, color: '#0B0808', winAlpha: 0.7, haze: 0.8 },
  ];
  // Walls lose themselves in the haze that lies on the water.
  const cityMat = (row) => new THREE.ShaderMaterial({
    uniforms: { uTint: tint, uColor: { value: new THREE.Color(row.color) }, uHaze: { value: row.haze } },
    vertexShader: 'varying float vH; void main() { vH = position.y; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 uTint, uColor; uniform float uHaze; varying float vH;
      void main() {
        float low = 1.0 - smoothstep(0.0, 3.4, vH);
        gl_FragColor = vec4(uColor + (vec3(0.045, 0.036, 0.03) + uTint * 0.075) * low * low * uHaze, 1.0);
        #include <colorspace_fragment>
      }`,
    depthWrite: false,
  });
  const lampXs = [];
  for (const row of rows) {
    const { geos, windows } = skyline(rand, row);
    for (const g of geos) {
      const m = new THREE.Mesh(g, cityMat(row));
      m.position.set(0, WATER_Y, row.z);
      m.renderOrder = -8;
      travel.add(m);
    }
    const pos = new Float32Array(windows.length * 3);
    const col = new Float32Array(windows.length * 3);
    const warm = new THREE.Color('#F0B862');
    windows.forEach(([x, y, b], i) => {
      pos.set([x, WATER_Y + y, row.z + 0.05], i * 3);
      const c = warm.clone().multiplyScalar(b * row.winAlpha);
      col.set([c.r, c.g, c.b], i * 3);
      if (row.z === -30) lampXs.push(x);
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({ size: row.z === -30 ? 2.6 : 1.8, sizeAttenuation: false, vertexColors: true, fog: false, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    pts.renderOrder = -7;
    travel.add(pts);
  }

  // ------------------------------------------------------------ water
  // The window reflections are baked into a 1D strip so the water knows
  // where the lit windows are.
  const strip = new Uint8Array(1024 * 4);
  for (const x of lampXs) {
    const i = Math.floor(((x + 90) / 180) * 1024);
    for (let d = -2; d <= 2; d++) {
      const j = i + d;
      if (j >= 0 && j < 1024) strip[j * 4] = Math.min(255, strip[j * 4] + (d === 0 ? 200 : 70));
    }
  }
  const stripTex = new THREE.DataTexture(strip, 1024, 1);
  stripTex.magFilter = stripTex.minFilter = THREE.LinearFilter;
  stripTex.needsUpdate = true;

  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(240, 46, 1, 1),
    new THREE.ShaderMaterial({
      uniforms: {
        uTint: tint, uTime: time, uLamps: { value: stripTex },
        uDeep: { value: new THREE.Color('#050607') }, uHorizon: { value: new THREE.Color('#2B1D1A') },
        uMoon: { value: new THREE.Color('#F2EBDD') },
        uMoonSX: { value: 0 }, uMoonLit: { value: 1 }, uMoonWide: { value: 1 },
        uGlowSX: { value: 0 }, uGlow: { value: 0 }, uBoat: { value: new THREE.Vector3(99, 0, 0) },
        uTravel: { value: 0 },
      },
      vertexShader: `varying vec3 vW;
        void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `uniform vec3 uTint, uDeep, uHorizon, uMoon; uniform vec3 uBoat; uniform float uTime, uMoonSX, uMoonLit, uMoonWide, uGlowSX, uGlow, uTravel; uniform sampler2D uLamps; varying vec3 vW;
        ${NOISE}
        void main() {
          float dist = ${CAMERA_Z.toFixed(1)} - vW.z;
          float far = smoothstep(6.0, 37.0, dist);
          vec3 col = mix(uDeep, uHorizon * 0.8 + uTint * 0.08, far * far);
          // ripples, stretched across like real water seen low
          float lx = vW.x - uTravel;
          vec2 q = vec2(lx * 0.55, vW.z * 2.4);
          float rip = fbm(q + vec2(0.0, uTime * 0.45)) * 0.62 + fbm(q * 2.2 - vec2(uTime * 0.18, uTime * 0.6)) * 0.38;
          float glint = smoothstep(0.52, 0.8, rip);
          // the moon's path on the water, under the moon wherever you look from
          float mx = uMoonSX * dist;
          float path = exp(-pow((vW.x - mx) / (0.35 + dist * 0.045 * uMoonWide), 2.0));
          col += uMoon * path * glint * (0.25 + 0.9 * far) * uMoonLit;
          // whatever burns behind the mask, on the water below it
          float gx = exp(-pow((vW.x - uGlowSX * dist) / (0.5 + dist * 0.075), 2.0));
          col += uTint * gx * (glint * 0.85 + 0.06) * uGlow * (0.35 + 0.65 * far);
          // the boat's lantern
          float bx = vW.x - uBoat.x * dist / uBoat.y;
          col += vec3(1.0, 0.66, 0.3) * exp(-bx * bx * 9.0) * smoothstep(uBoat.y, uBoat.y - 1.5, dist) * smoothstep(uBoat.y - 13.0, uBoat.y - 1.0, dist) * (glint * 0.9 + 0.05);
          // windows breaking into streaks below the city
          // (perspective: a window at depth 37 reflects at x * dist / 37 here)
          float wx = vW.x * 37.0 / max(dist, 1.0) - uTravel;
          float lamp = texture2D(uLamps, vec2((wx + 90.0) / 180.0, 0.5)).r;
          col += vec3(0.95, 0.62, 0.3) * lamp * glint * smoothstep(16.0, 35.0, dist) * 0.9;
          // a general sheen from the sky
          col += (uHorizon + uTint * 0.15) * 0.22 * smoothstep(0.62, 0.92, rip) * far;
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
      depthWrite: false,
    }),
  );
  water.rotation.x = -Math.PI / 2;
  water.position.set(0, WATER_Y, -7);
  water.renderOrder = -6;
  scene.add(water); // the shader slides its own pattern with uTravel

  // ------------------------------------------------------------ mooring poles (bricole)
  {
    const mat = new THREE.MeshBasicMaterial({ color: '#0A0807', fog: false });
    const prand = seeded(42);
    for (let x = -80; x < 80; x += 7 + prand() * 9) {
      const z = -10 - prand() * 12;
      const g = new THREE.Group();
      const n = prand() < 0.5 ? 3 : 1;
      for (let i = 0; i < n; i++) {
        const h = 2.6 + prand() * 0.7;
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, h, 6), mat);
        pole.position.set((i - (n - 1) / 2) * 0.13, h / 2 - 0.4, 0);
        pole.rotation.z = (i - (n - 1) / 2) * -0.06;
        g.add(pole);
      }
      g.position.set(x, WATER_Y, z);
      g.renderOrder = -5;
      travel.add(g);
    }
  }

  // ------------------------------------------------------------ a gondola, going somewhere
  // One at a time, unhurried, with a lantern at the bow. It is a paper
  // cut-out like the city; `BOAT_Z` puts it between the mist banks.
  const BOAT_Z = -15, BOAT_SIZE = 0.62;
  const boat = new THREE.Group();
  {
    const mat = new THREE.MeshBasicMaterial({ color: '#070505', fog: false, side: THREE.DoubleSide });
    const hull = new THREE.Shape();
    hull.moveTo(-2.3, 0.62);
    hull.bezierCurveTo(-2.0, 0.1, -1.4, -0.06, -0.6, -0.08);
    hull.lineTo(0.9, -0.08);
    hull.bezierCurveTo(1.6, -0.05, 2.0, 0.2, 2.35, 0.86);
    hull.bezierCurveTo(2.0, 0.46, 1.5, 0.22, 0.9, 0.17);
    hull.lineTo(-0.7, 0.17);
    hull.bezierCurveTo(-1.4, 0.2, -1.9, 0.32, -2.3, 0.62);
    // the iron at the bow, with its six teeth
    const iron = new THREE.Shape();
    iron.moveTo(-2.3, 0.3); iron.lineTo(-2.42, 0.95);
    iron.bezierCurveTo(-2.4, 1.12, -2.2, 1.1, -2.2, 0.94);
    for (let i = 0; i < 5; i++) { iron.lineTo(-2.2 + i * 0.01, 0.86 - i * 0.1); iron.lineTo(-2.1 + i * 0.01, 0.84 - i * 0.1); iron.lineTo(-2.1 + i * 0.01, 0.8 - i * 0.1); }
    // the cabin, the cloak, the tricorne
    const cabin = new THREE.Shape();
    cabin.moveTo(-0.62, 0.1); cabin.lineTo(-0.56, 0.6); cabin.bezierCurveTo(-0.45, 0.82, 0.25, 0.82, 0.36, 0.6); cabin.lineTo(0.42, 0.1);
    const cloak = new THREE.Shape();
    cloak.moveTo(1.12, 0.2); cloak.bezierCurveTo(1.2, 0.7, 1.24, 1.0, 1.34, 1.2); cloak.lineTo(1.52, 1.2); cloak.bezierCurveTo(1.64, 1.0, 1.7, 0.6, 1.76, 0.3);
    const hat = new THREE.Shape();
    hat.moveTo(1.16, 1.45); hat.bezierCurveTo(1.3, 1.42, 1.32, 1.6, 1.43, 1.62); hat.bezierCurveTo(1.55, 1.6, 1.56, 1.42, 1.7, 1.47); hat.bezierCurveTo(1.55, 1.34, 1.3, 1.34, 1.16, 1.45);
    for (const shape of [hull, iron, cabin, cloak, hat]) boat.add(new THREE.Mesh(new THREE.ShapeGeometry(shape, 10), mat));
    const head = new THREE.Mesh(new THREE.CircleGeometry(0.1, 14), mat);
    head.position.set(1.43, 1.32, 0);
    const oar = new THREE.Mesh(new THREE.PlaneGeometry(0.035, 2.5), mat);
    oar.position.set(1.75, 0.55, 0.01);
    oar.rotation.z = 0.62;
    boat.add(head, oar);
    boat.userData.oar = oar;
    const flame = new THREE.Sprite(new THREE.SpriteMaterial({
      map: discTexture((g, n) => {
        const glow = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
        glow.addColorStop(0, 'rgba(255,226,170,1)');
        glow.addColorStop(0.07, 'rgba(250,186,96,0.85)');
        glow.addColorStop(0.25, 'rgba(230,140,60,0.2)');
        glow.addColorStop(1, 'rgba(220,120,50,0)');
        g.fillStyle = glow;
        g.fillRect(0, 0, n, n);
      }, 128),
      transparent: true, depthWrite: false, fog: false, blending: THREE.AdditiveBlending,
    }));
    flame.scale.setScalar(1.9);
    flame.position.set(-1.75, 0.72, 0.02);
    boat.add(flame);
    boat.userData.flame = flame;
    boat.scale.setScalar(BOAT_SIZE);
    boat.traverse((o) => { o.renderOrder = -4.5; });
    scene.add(boat);
  }

  // ------------------------------------------------------------ mist on the horizon
  const mists = [];
  for (const [z, y, a, speed] of [[-27, -2.2, 0.22, 0.05], [-19, -2.6, 0.2, -0.035], [-11, -2.9, 0.16, 0.025]]) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(160, 4.5),
      new THREE.ShaderMaterial({
        uniforms: { uTime: time, uTint: tint, uA: { value: a }, uSpeed: { value: speed }, uColor: { value: new THREE.Color('#6E5E52') } },
        vertexShader: `varying vec2 vUv; varying vec3 vW;
          void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
        fragmentShader: `uniform float uTime, uA, uSpeed; uniform vec3 uTint, uColor; varying vec2 vUv; varying vec3 vW;
          ${NOISE}
          void main() {
            float n = fbm(vec2(vW.x * 0.12 + uTime * uSpeed, vUv.y * 1.6 + uTime * 0.02));
            float band = smoothstep(0.0, 0.35, vUv.y) * (1.0 - smoothstep(0.45, 1.0, vUv.y));
            float a = smoothstep(0.35, 0.8, n) * band * uA;
            gl_FragColor = vec4(uColor + uTint * 0.12, a);
            #include <colorspace_fragment>
          }`,
        transparent: true,
        depthWrite: false,
      }),
    );
    m.position.set(0, y, z);
    m.renderOrder = -4;
    scene.add(m);
    mists.push(m);
  }

  // ------------------------------------------------------------ lantern light, drifting up
  const N = 90;
  const lp = new Float32Array(N * 3), ls = new Float32Array(N), lc = new Float32Array(N * 3), lph = new Float32Array(N), lv = new Float32Array(N);
  const prand = seeded(7);
  const lanternColors = ['#F0B862', '#E39A4C', '#D9463B', '#F2EBDD'].map((c) => new THREE.Color(c));
  for (let i = 0; i < N; i++) {
    lp.set([(prand() - 0.5) * 22, -3 + prand() * 9, -16 + prand() * 17], i * 3);
    ls[i] = 6 + prand() * prand() * 40;
    const c = lanternColors[Math.floor(prand() * prand() * lanternColors.length)];
    lc.set([c.r, c.g, c.b], i * 3);
    lph[i] = prand() * 6.283;
    lv[i] = 0.06 + prand() * 0.12;
  }
  const lgeo = new THREE.BufferGeometry();
  lgeo.setAttribute('position', new THREE.BufferAttribute(lp, 3));
  lgeo.setAttribute('aSize', new THREE.BufferAttribute(ls, 1));
  lgeo.setAttribute('aColor', new THREE.BufferAttribute(lc, 3));
  lgeo.setAttribute('aPhase', new THREE.BufferAttribute(lph, 1));
  const lanterns = new THREE.Points(lgeo, new THREE.ShaderMaterial({
    uniforms: { uTime: time, uPR: { value: Math.min(devicePixelRatio || 1, 1.75) } },
    vertexShader: `attribute float aSize, aPhase; attribute vec3 aColor; uniform float uTime, uPR; varying vec3 vC; varying float vF;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = aSize * uPR * (7.0 / -mv.z);
        vC = aColor;
        vF = 0.55 + 0.45 * sin(uTime * 1.7 + aPhase * 3.0) * sin(uTime * 0.9 + aPhase);
        // further away is dimmer and hazier
        vF *= clamp(1.2 - (-mv.z - 7.0) / 22.0, 0.25, 1.0);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `varying vec3 vC; varying float vF;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float a = pow(smoothstep(0.5, 0.0, d), 1.8) + smoothstep(0.5, 0.42, d) * 0.06;
        gl_FragColor = vec4(vC * a * vF * 0.55, 1.0);
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  lanterns.renderOrder = 5;
  scene.add(lanterns);

  return {
    tint: tint.value,
    /** x and y in fractions of the half-screen, r in fractions of its half height. */
    setMoon({ x, y, r, phase, eclipse, bright, glow, glowX }, halfTan, aspect) {
      const half = (CAMERA_Z - MOON_Z) * halfTan;
      moon.position.set(x * half * aspect, y * half, MOON_Z);
      moon.scale.setScalar(r * half * 3);
      moonU.uPhase.value = phase;
      moonU.uEclipse.value = eclipse;
      moonU.uBright.value = bright;
      const u = water.material.uniforms;
      u.uMoonSX.value = x * halfTan * aspect;
      u.uMoonLit.value = (0.12 + 0.88 * (0.5 + 0.5 * Math.cos(phase))) * bright;
      u.uMoonWide.value = 1 + r * 1.2;
      u.uGlowSX.value = glowX * halfTan * aspect;
      u.uGlow.value = glow;
    },
    update(t, dt, travelX) {
      {
        // across the lagoon in about a minute and a half, then a while of nothing
        const span = 30, along = reduce ? 0.36 : ((t + 12) % 110) / 90;
        const bx = span / 2 - along * span + travelX * 0.12;
        const rock = reduce ? 0 : Math.sin(t * 0.9) * 0.018;
        boat.position.set(bx, WATER_Y + 0.04 + rock, BOAT_Z);
        boat.rotation.z = rock * 0.7;
        boat.userData.oar.rotation.z = 0.62 + (reduce ? 0 : Math.sin(t * 1.1) * 0.16);
        const f = reduce ? 1 : 0.88 + 0.12 * Math.sin(t * 7.1) * Math.sin(t * 3.3);
        boat.userData.flame.material.opacity = f;
        water.material.uniforms.uBoat.value.set(bx - 1.75 * BOAT_SIZE, CAMERA_Z - BOAT_Z, 0);
      }
      time.value = reduce ? 0 : t;
      travel.position.x = travelX;
      water.material.uniforms.uTravel.value = travelX;
      if (reduce) return;
      const p = lgeo.attributes.position.array;
      for (let i = 0; i < N; i++) {
        p[i * 3 + 1] += lv[i] * dt;
        p[i * 3] += Math.sin(t * 0.4 + lph[i]) * 0.04 * dt;
        if (p[i * 3 + 1] > 6.5) p[i * 3 + 1] = -3.2;
      }
      lgeo.attributes.position.needsUpdate = true;
    },
  };
}
