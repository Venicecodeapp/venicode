// veniceapp — the stage.
// One mask (a bauta), built in Blender (site/3d/build_mask.py) and gilded at
// load time (decor.js), in front of the lagoon at night (venice.js).
// Each section of the page names a state; scroll position picks a point
// between two states and the mask eases toward it. The privacy section is
// pinned and steps through the four tiers:
//   open    — a wireframe ghost: the request is visible
//   private — solid paper
//   tee     — inside an enclosure, eyes lit lagoon
//   sealed  — the seal ring closes, eyes lit venetian red
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { paintMask, SPAN } from './decor.js';
import { buildVenice } from './venice.js';

const root = document.documentElement;
const canvas = document.getElementById('stage');
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (e) {
  root.classList.add('no-gl');
  throw e;
}
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.75));
renderer.outputColorSpace = THREE.SRGBColorSpace;

// ------------------------------------------------------------ palette (the app's own)
const C = {
  ink: new THREE.Color('#14110F'),
  paper: new THREE.Color('#F2EBDD'),
  dim: new THREE.Color('#9A9087'),
  venetian: new THREE.Color('#D9463B'),
  lagoon: new THREE.Color('#4FA39C'),
  gold: new THREE.Color('#B08A3E'),
};

const scene = new THREE.Scene();
scene.background = C.ink.clone();
scene.fog = new THREE.Fog(C.ink, 7.5, 15);
const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
camera.position.set(0, 0, 7);

const key = new THREE.DirectionalLight('#FFF1DE', 2.1);
key.position.set(-3.6, 3.6, 3.8);
scene.add(key);
const fill = new THREE.HemisphereLight('#8C8A96', '#14110F', 0.4);
scene.add(fill);
const back = new THREE.DirectionalLight('#F2EBDD', 0.9);
back.position.set(3, 2, -4);
scene.add(back);

// ------------------------------------------------------------ the rig
// rig: position + scale (the ring and the halo follow it but do not turn)
// mask: rotation
const rig = new THREE.Group();
const mask = new THREE.Group();
rig.add(mask);
scene.add(rig);

// Light for the gold to catch: a small studio of glowing panels — warm key
// high on the left, cool moonlight from behind, lagoon bounce from below.
{
  const env = new THREE.Scene();
  env.add(new THREE.Mesh(new THREE.SphereGeometry(10, 24, 12), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.05, 0.038, 0.03), side: THREE.BackSide })));
  const panel = (rgb, pos, w, h) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(...rgb), side: THREE.DoubleSide }));
    m.position.set(...pos);
    m.lookAt(0, 0, 0);
    env.add(m);
  };
  panel([7, 5.4, 3.6], [-5, 5, 5], 4, 3);
  panel([1.6, 1.8, 2.3], [6, 2.5, -5], 5, 4);
  panel([1.4, 0.9, 0.55], [0, -6, 3], 10, 3);
  panel([2.2, 1.7, 1.2], [5, 0, 6], 2, 5);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(env, 0.03).texture;
  pmrem.dispose();
}

// Gesso and gold leaf. The painted pattern (decor.js) is projected straight
// onto the face; the back of the mask stays plain paper. A rim term in the
// section's colour keeps the silhouette clear against the night.
const rimColor = { value: new THREE.Color(0, 0, 0) };
const painted = paintMask(2048);
const colorTex = new THREE.CanvasTexture(painted.color);
colorTex.colorSpace = THREE.SRGBColorSpace;
colorTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
const mrTex = new THREE.CanvasTexture(painted.mr);
mrTex.anisotropy = colorTex.anisotropy;
const solidMat = new THREE.MeshStandardMaterial({
  map: colorTex, roughnessMap: mrTex, metalnessMap: mrTex,
  roughness: 1, metalness: 1, envMapIntensity: 0.85, transparent: true,
});
solidMat.onBeforeCompile = (sh) => {
  sh.uniforms.uRim = rimColor;
  sh.uniforms.uPlain = { value: new THREE.Color('#EEE6D5') };
  sh.vertexShader = 'attribute float aFront;\nvarying float vFront;\n' + sh.vertexShader.replace(
    '#include <begin_vertex>',
    '#include <begin_vertex>\n vFront = aFront;',
  );
  sh.fragmentShader = 'uniform vec3 uRim;\nuniform vec3 uPlain;\nvarying float vFront;\n' + sh.fragmentShader
    .replace('#include <map_fragment>', `#ifdef USE_MAP
        vec4 sampledDiffuseColor = texture2D( map, vMapUv );
        diffuseColor *= mix( vec4( uPlain, 1.0 ), sampledDiffuseColor, vFront );
      #endif`)
    .replace('#include <roughnessmap_fragment>', `float roughnessFactor = roughness;
      #ifdef USE_ROUGHNESSMAP
        roughnessFactor *= mix( 0.9, texture2D( roughnessMap, vRoughnessMapUv ).g, vFront );
      #endif`)
    .replace('#include <metalnessmap_fragment>', `float metalnessFactor = metalness;
      #ifdef USE_METALNESSMAP
        metalnessFactor *= mix( 0.0, texture2D( metalnessMap, vMetalnessMapUv ).b, vFront );
      #endif`)
    .replace('#include <opaque_fragment>', `float rimF = 1.0 - abs(dot(normalize(normal), normalize(vViewPosition)));
     // no rim on surfaces facing down (the underside of the nose)
     outgoingLight += uRim * smoothstep(0.62, 1.0, rimF) * smoothstep(-0.5, 0.1, normal.y);
     #include <opaque_fragment>`);
};
const wireMat = new THREE.MeshBasicMaterial({ color: C.paper, wireframe: true, transparent: true, opacity: 0, depthWrite: false });
const glowMat = new THREE.MeshBasicMaterial({ color: C.ink.clone() });

// The enclosure for `tee`: a box drawn in lagoon lines, with corner ticks.
const cage = new THREE.Group();
{
  const mat = new THREE.LineBasicMaterial({ color: C.lagoon, transparent: true, opacity: 0, depthWrite: false });
  cage.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(2.6, 2.75, 1.7)), mat));
  cage.userData.mat = mat;
}
mask.add(cage);

// The seal ring: a thin torus that draws itself clockwise from the top.
const ringMat = new THREE.ShaderMaterial({
  uniforms: { uArc: { value: 0 }, uColor: { value: new THREE.Color(0, 0, 0) } },
  vertexShader: `varying vec2 vP;
    void main(){ vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `uniform float uArc; uniform vec3 uColor; varying vec2 vP;
    void main(){
      float a = atan(vP.x, vP.y);
      if (a < 0.0) a += 6.2831853;
      if (a > uArc * 6.2831853) discard;
      gl_FragColor = vec4(uColor, 1.0);
    }`,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
const ring = new THREE.Mesh(new THREE.TorusGeometry(1.62, 0.007, 6, 320), ringMat);
ring.position.z = -0.8;
rig.add(ring);

// A soft halo behind the mask, tinted by the tier.
const halo = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.35)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color: 0x000000, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));
  s.scale.setScalar(8);
  s.position.z = -3.5;
  scene.add(s);
  return s;
})();

const venice = buildVenice(scene, { reduce });

// Dust: slow, faint, for depth.
const dust = (() => {
  const n = 520;
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 14;
    pos[i * 3 + 1] = (Math.random() - 0.5) * 9;
    pos[i * 3 + 2] = -6 + Math.random() * 8;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const pts = new THREE.Points(geo, new THREE.PointsMaterial({ color: C.dim, size: 0.018, transparent: true, opacity: 0.3, depthWrite: false }));
  scene.add(pts);
  return pts;
})();

// ------------------------------------------------------------ states
// x and y are fractions of the visible half-width/half-height at the mask's
// depth, so the composition holds at any window size. Colours are [name, amount].
const STATES = {
  hero:     { x: 0.42, y: -0.02, z: 0, rx: 0.1, ry: -0.72, rz: 0, s: 1.0, solid: 1, wire: 0, cage: 0, ring: 0.3, light: 1, glow: ['ink', 0], rim: ['venetian', 0.18], ringC: ['dim', 0.7], halo: ['venetian', 0.09], sky: ['venetian', 1] },
  law:      { x: -0.46, y: 0, z: 0, rx: 0.04, ry: 1.3, rz: 0, s: 1.0, solid: 1, wire: 0, cage: 0, ring: 0, light: 1, glow: ['ink', 0], rim: ['gold', 0.4], ringC: ['dim', 0], halo: ['gold', 0.08], sky: ['gold', 1] },
  agent:    { x: 0.24, y: 0.08, z: -5.5, rx: 0.1, ry: -0.3, rz: 0, s: 2.0, solid: 0, wire: 0.35, cage: 0, ring: 0, light: 0.6, glow: ['ink', 0], rim: ['dim', 0], ringC: ['dim', 0], halo: ['lagoon', 0.05], sky: ['lagoon', 0.8] },
  open:     { x: 0.42, y: 0.02, z: 0, rx: 0.05, ry: -0.55, rz: 0, s: 0.95, solid: 0.06, wire: 1, cage: 0, ring: 0, light: 1, glow: ['ink', 0], rim: ['dim', 0.2], ringC: ['dim', 0], halo: ['paper', 0.04], sky: ['paper', 0.5] },
  private:  { x: 0.42, y: 0.02, z: 0, rx: 0.04, ry: -0.38, rz: 0, s: 0.95, solid: 1, wire: 0, cage: 0, ring: 0, light: 1, glow: ['ink', 0], rim: ['gold', 0.4], ringC: ['dim', 0], halo: ['gold', 0.09], sky: ['gold', 1] },
  tee:      { x: 0.42, y: 0.02, z: 0, rx: 0.03, ry: -0.24, rz: 0, s: 0.95, solid: 1, wire: 0, cage: 1, ring: 0, light: 0.95, glow: ['lagoon', 1], rim: ['lagoon', 0.55], ringC: ['dim', 0], halo: ['lagoon', 0.13], sky: ['lagoon', 1.2] },
  sealed:   { x: 0.42, y: 0.02, z: 0, rx: 0.02, ry: -0.1, rz: 0, s: 0.95, solid: 1, wire: 0, cage: 0, ring: 1, light: 0.9, glow: ['venetian', 1], rim: ['venetian', 0.6], ringC: ['venetian', 1], halo: ['venetian', 0.15], sky: ['venetian', 1.3] },
  unmask:   { x: 0.4, y: 0.5, z: -0.4, rx: -0.8, ry: -0.35, rz: 0.14, s: 0.52, solid: 1, wire: 0, cage: 0, ring: 0, light: 1, glow: ['ink', 0], rim: ['gold', 0.4], ringC: ['dim', 0], halo: ['gold', 0.07], sky: ['gold', 0.9] },
  quiet:    { x: -0.44, y: -0.04, z: 0, rx: 0.42, ry: 1.05, rz: -0.08, s: 0.95, solid: 1, wire: 0, cage: 0, ring: 0, light: 0.55, glow: ['ink', 0], rim: ['lagoon', 0.25], ringC: ['dim', 0], halo: ['lagoon', 0.04], sky: ['lagoon', 0.6] },
  download: { x: 0.44, y: 0, z: 0, rx: 0.06, ry: -0.3, rz: 0, s: 0.9, solid: 1, wire: 0, cage: 0, ring: 1, light: 1, glow: ['venetian', 0.85], rim: ['venetian', 0.45], ringC: ['paper', 0.45], halo: ['venetian', 0.1], sky: ['venetian', 1] },
};
const NUM = ['x', 'y', 'z', 'rx', 'ry', 'rz', 's', 'solid', 'wire', 'cage', 'ring', 'light'];
const COL = ['glow', 'rim', 'ringC', 'halo', 'sky'];

/** Flatten a state into numbers. `glow` mixes from ink (a dark eye); the
 *  others are added light, so they scale from black. */
function vec(st) {
  const v = NUM.map((k) => st[k]);
  for (const k of COL) {
    const [name, amt] = st[k];
    const c = k === 'glow' ? C.ink.clone().lerp(C[name], amt) : C[name].clone().multiplyScalar(amt);
    v.push(c.r, c.g, c.b);
  }
  return v;
}
const VEC = Object.fromEntries(Object.entries(STATES).map(([k, st]) => [k, vec(st)]));

// ------------------------------------------------------------ scroll → state
let anchors = [];
function measure() {
  const vh = innerHeight;
  const max = Math.max(0, document.documentElement.scrollHeight - vh);
  anchors = [];
  for (const el of document.querySelectorAll('[data-scene]')) {
    const top = el.getBoundingClientRect().top + scrollY;
    const steps = el.dataset.steps ? el.dataset.steps.split(' ') : null;
    if (steps) {
      const run = Math.max(1, el.offsetHeight - vh);
      steps.forEach((name, i) => anchors.push({ at: Math.min(max, top + (run * (i + 0.5)) / steps.length), v: VEC[name] }));
    } else {
      // A section taller than the screen is composed from its top (on a
      // phone: the mask above, the text starting below it).
      const at = el.offsetHeight > vh ? top : top + el.offsetHeight / 2 - vh / 2;
      anchors.push({ at: Math.min(max, Math.max(0, at)), v: VEC[el.dataset.scene] });
    }
  }
  anchors.sort((a, b) => a.at - b.at);
}

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const target = VEC.hero.slice();
// Past the last anchor the page keeps moving (the footer comes up); the mask
// moves with it instead of staying pinned over the content.
let exit = 0;
let travelTarget = 0, travel = 0;
function aim() {
  const max = Math.max(1, document.documentElement.scrollHeight - innerHeight);
  // the city slides past as you read, about a canal's length over the page
  travelTarget = -(scrollY / max) * 34;
  if (!anchors.length) return;
  const y = scrollY;
  const last = anchors[anchors.length - 1];
  exit = y > last.at ? ((y - last.at) * 2) / innerHeight : 0;
  let i = 0;
  while (i < anchors.length - 1 && anchors[i + 1].at <= y) i++;
  const a = anchors[i];
  const b = anchors[Math.min(i + 1, anchors.length - 1)];
  // hold each state around its anchor, travel in between
  const f = b.at > a.at ? smooth(0.18, 0.82, (y - a.at) / (b.at - a.at)) : 0;
  for (let k = 0; k < target.length; k++) target[k] = a.v[k] + (b.v[k] - a.v[k]) * (y < a.at ? 0 : f);
}

// ------------------------------------------------------------ frame
const cur = VEC.hero.slice();
let pointerX = 0, pointerY = 0, px = 0, py = 0;
addEventListener('pointermove', (e) => {
  pointerX = (e.clientX / innerWidth) * 2 - 1;
  pointerY = (e.clientY / innerHeight) * 2 - 1;
}, { passive: true });

let halfH = 1, halfW = 1, aspect = 1;
function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = aspect = w / h;
  camera.updateProjectionMatrix();
  halfH = camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  halfW = halfH * aspect;
  measure();
  aim();
}

function apply(v, t) {
  const [x, y, z, rx, ry, rz, s, solid, wire, cageAmt, ringArc, light] = v;
  const portrait = aspect < 0.9;
  // On narrow screens the text sits below; the mask takes the top.
  const fit = portrait ? Math.min(0.62, Math.max(0.4, aspect * 0.95)) : Math.min(1, Math.max(0.55, (aspect - 0.9) / 0.9));
  const mx = portrait ? x * 0.1 : x;
  const my = portrait ? 0.5 + y * 0.1 : y;
  const sway = reduce ? 0 : Math.sin(t * 0.37) * 0.05;
  const bob = reduce ? 0 : Math.sin(t * 0.8) * 0.025;
  rig.position.set(mx * halfW, (my + exit) * halfH + bob, z);
  rig.scale.setScalar(s * fit);
  mask.rotation.set(rx + py * 0.07, ry + px * 0.14 + sway, rz);

  solidMat.opacity = solid;
  solidMat.transparent = solid < 0.999;
  solidMat.depthWrite = solid > 0.5;
  maskMesh && (maskMesh.visible = solid > 0.01);
  wireMat.opacity = 0.13 * wire;
  wireMesh && (wireMesh.visible = wire > 0.01);
  cage.userData.mat.opacity = 0.85 * cageAmt;
  cage.visible = cageAmt > 0.01;
  cage.scale.setScalar(0.9 + 0.1 * cageAmt);
  ringMat.uniforms.uArc.value = ringArc;

  // On a phone the text scrolls over the mask, so it sits back a little.
  const dimmer = portrait ? 0.8 : 1;
  key.intensity = 2.1 * light * dimmer;
  fill.intensity = 0.4 * light * dimmer;
  let o = NUM.length;
  glowMat.color.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  rimColor.value.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  ringMat.uniforms.uColor.value.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  halo.material.color.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  venice.tint.setRGB(v[o], v[o + 1], v[o + 2]);
  halo.position.x = rig.position.x * 0.8;
  halo.position.y = rig.position.y * 0.8;
}

let maskMesh = null, wireMesh = null;
let last = performance.now();
function frame(now) {
  // A background tab gets few frames; a generous cap lets it still arrive.
  const dt = Math.min(0.25, (now - last) / 1000);
  last = now;
  const t = now / 1000;
  const k = reduce ? 1 : 1 - Math.exp(-dt * 4.2);
  for (let i = 0; i < cur.length; i++) cur[i] += (target[i] - cur[i]) * k;
  px += (pointerX - px) * (reduce ? 0 : 1 - Math.exp(-dt * 2.5));
  py += (pointerY - py) * (reduce ? 0 : 1 - Math.exp(-dt * 2.5));
  if (!reduce) {
    const p = dust.geometry.attributes.position;
    for (let i = 1; i < p.array.length; i += 3) {
      p.array[i] += dt * 0.05;
      if (p.array[i] > 4.5) p.array[i] = -4.5;
    }
    p.needsUpdate = true;
  }
  travel += (travelTarget - travel) * (reduce ? 1 : 1 - Math.exp(-dt * 2));
  venice.update(t, dt, travel);
  apply(cur, t);
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

new GLTFLoader().load('assets/mask.glb', (gltf) => {
  const m = gltf.scene.getObjectByName('Mask');
  const g = gltf.scene.getObjectByName('EyeGlow');
  {
    // Straight-on projection of the painted pattern, fitted to the outline
    // (about 2 wide and 2.1275 tall in decor.js units), plus how much each
    // vertex faces forward.
    const geo = m.geometry;
    geo.computeBoundingBox();
    const bb = geo.boundingBox;
    const sx = 2.0 / (bb.max.x - bb.min.x), sy = 2.1275 / (bb.max.y - bb.min.y);
    const cx = (bb.max.x + bb.min.x) / 2, cy = (bb.max.y + bb.min.y) / 2;
    const pos = geo.attributes.position, nor = geo.attributes.normal;
    const uv = new Float32Array(pos.count * 2), front = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) {
      const X = (pos.getX(i) - cx) * sx, Y = (pos.getY(i) - cy) * sy + 0.00125;
      uv[i * 2] = (X + SPAN) / (2 * SPAN);
      uv[i * 2 + 1] = (Y + SPAN) / (2 * SPAN);
      front[i] = THREE.MathUtils.smoothstep(nor.getZ(i), -0.15, 0.35);
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('aFront', new THREE.BufferAttribute(front, 1));
  }
  maskMesh = new THREE.Mesh(m.geometry, solidMat);
  wireMesh = new THREE.Mesh(m.geometry, wireMat);
  mask.add(maskMesh, wireMesh);
  if (g) mask.add(new THREE.Mesh(g.geometry, glowMat));
  resize();
  cur.splice(0, cur.length, ...target);
  root.classList.add('gl-ready');
  requestAnimationFrame(frame);
}, undefined, () => root.classList.add('no-gl'));

addEventListener('resize', resize);
addEventListener('scroll', aim, { passive: true });
// Images and fonts can change section heights after first layout.
addEventListener('load', () => { measure(); aim(); });
resize();
