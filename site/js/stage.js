// venicode — the stage.
// One mask (a bauta), built in Blender (site/3d/build_mask.py) and gilded at
// load time (decor.js), in front of the lagoon at night (venice.js).
// Each section of the page names a state; scroll position picks a point
// between two states and the mask eases toward it. The privacy section is
// pinned and steps through the four tiers:
//   open    — a wireframe ghost: the request is visible
//   private — solid paper
//   tee     — inside an enclosure, eyes lit lagoon
//   sealed  — the seal ring closes, eyes lit venetian red
// The moon behind it keeps the same count as the glyphs ○ ◐ ◑ ●: full, one
// half, the other half, eclipsed. The pointer carries a lantern, and when it
// rests there is somebody behind the mask.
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

const key = new THREE.DirectionalLight('#FFEBD0', 2.1);
key.position.set(-4.6, 3.4, 2.2);
scene.add(key);
const fill = new THREE.HemisphereLight('#8C8A96', '#14110F', 0.4);
scene.add(fill);
// The lantern the visitor carries.
const lantern = new THREE.PointLight('#FFB765', 0, 7, 1.6);
scene.add(lantern);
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
// What is behind the eyes: darkness, a light in it, and a gaze. `uColor` is
// the tier's light; `uEmber` is the faint one that shows when nobody moves.
const eyeU = {
  uColor: { value: new THREE.Color(0, 0, 0) }, uEmber: { value: 0 }, uLid: { value: 1 },
  uGaze: { value: new THREE.Vector2() }, uEye: { value: new THREE.Vector2(0.45, 0.3) },
};
const glowMat = new THREE.ShaderMaterial({
  uniforms: eyeU,
  vertexShader: 'varying vec2 vP; void main() { vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `uniform vec3 uColor; uniform float uEmber, uLid; uniform vec2 uGaze, uEye; varying vec2 vP;
    void main() {
      vec2 d = vec2(abs(vP.x) - uEye.x, vP.y - uEye.y);
      d.x = vP.x < 0.0 ? -d.x : d.x;
      vec2 g = (d - uGaze) / vec2(1.0, max(0.06, uLid));
      float r = length(g);
      float core = exp(-r * r * 900.0), body = exp(-r * r * 60.0);
      vec3 col = vec3(0.004, 0.003, 0.003);
      col += uColor * (0.10 + 0.95 * body) + (uColor + 0.12 * dot(uColor, vec3(0.6))) * core;
      col += vec3(1.0, 0.62, 0.26) * (core * 1.1 + body * 0.09) * uEmber;
      gl_FragColor = vec4(col, 1.0);
      #include <colorspace_fragment>
    }`,
});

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
  hero:     { x: 0.42, y: -0.02, z: 0, rx: 0.1, ry: -0.72, rz: 0, s: 1.0, solid: 1, wire: 0, cage: 0, ring: 0, light: 0.8, mx: 0.42, my: 0.1, mr: 0.8, ph: 0.395, ecl: 0, mb: 0.8, glow: ['ink', 0], rim: ['venetian', 0.18], ringC: ['dim', 0.7], halo: ['venetian', 0.09], sky: ['venetian', 1] },
  law:      { x: -0.46, y: 0, z: 0, rx: 0.04, ry: 1.3, rz: 0, s: 1.0, solid: 1, wire: 0, cage: 0, ring: 0, light: 0.95, mx: 0.02, my: 0.62, mr: 0.13, ph: 0.1, ecl: 0, mb: 0.95, glow: ['ink', 0], rim: ['gold', 0.4], ringC: ['dim', 0], halo: ['gold', 0.08], sky: ['gold', 1] },
  film:     { x: 0, y: 0.34, z: -5.5, rx: 0.1, ry: 0, rz: 0, s: 2.5, solid: 1, wire: 0, cage: 0, ring: 0, light: 0.35, mx: 0, my: 0.34, mr: 0.62, ph: -0.5, ecl: 0.5, mb: 0.6, glow: ['gold', 0.7], rim: ['gold', 0.3], ringC: ['dim', 0], halo: ['gold', 0.05], sky: ['gold', 0.8] },
  agent:    { x: 0.24, y: 0.08, z: -5.5, rx: 0.1, ry: -0.3, rz: 0, s: 2.0, solid: 0, wire: 0.35, cage: 0, ring: 0, light: 0.6, mx: 0.02, my: 0.66, mr: 0.09, ph: -0.36, ecl: 0, mb: 0.8, glow: ['ink', 0], rim: ['dim', 0], ringC: ['dim', 0], halo: ['lagoon', 0.05], sky: ['lagoon', 0.8] },
  open:     { x: 0.42, y: 0.02, z: 0, rx: 0.05, ry: -0.55, rz: 0, s: 0.95, solid: 0.06, wire: 1, cage: 0, ring: 0, light: 1, mx: 0.42, my: 0.06, mr: 0.8, ph: 0, ecl: 0, mb: 0.42, glow: ['ink', 0], rim: ['dim', 0.2], ringC: ['dim', 0], halo: ['paper', 0.04], sky: ['paper', 0.5] },
  private:  { x: 0.42, y: 0.02, z: 0, rx: 0.04, ry: -0.38, rz: 0, s: 0.95, solid: 1, wire: 0, cage: 0, ring: 0, light: 0.9, mx: 0.42, my: 0.06, mr: 0.8, ph: -0.25, ecl: 0, mb: 0.62, glow: ['ink', 0], rim: ['gold', 0.4], ringC: ['dim', 0], halo: ['gold', 0.09], sky: ['gold', 1] },
  tee:      { x: 0.42, y: 0.02, z: 0, rx: 0.03, ry: -0.24, rz: 0, s: 0.95, solid: 1, wire: 0, cage: 1, ring: 0, light: 0.8, mx: 0.42, my: 0.06, mr: 0.8, ph: -0.75, ecl: 0, mb: 0.62, glow: ['lagoon', 1], rim: ['lagoon', 0.55], ringC: ['dim', 0], halo: ['lagoon', 0.13], sky: ['lagoon', 1.2] },
  sealed:   { x: 0.42, y: 0.02, z: 0, rx: 0.02, ry: -0.1, rz: 0, s: 0.95, solid: 1, wire: 0, cage: 0, ring: 1, light: 0.75, mx: 0.42, my: 0.02, mr: 0.822, ph: -0.5, ecl: 1, mb: 0.6, glow: ['venetian', 1], rim: ['venetian', 0.6], ringC: ['venetian', 1], halo: ['venetian', 0.15], sky: ['venetian', 1.3] },
  unmask:   { x: 0.4, y: 0.5, z: -0.4, rx: -0.8, ry: -0.35, rz: 0.14, s: 0.52, solid: 1, wire: 0, cage: 0, ring: 0, light: 1, mx: 0.4, my: 0.42, mr: 0.42, ph: -0.42, ecl: 0, mb: 0.8, glow: ['ink', 0], rim: ['gold', 0.4], ringC: ['dim', 0], halo: ['gold', 0.07], sky: ['gold', 0.9] },
  quiet:    { x: -0.44, y: -0.04, z: 0, rx: 0.42, ry: 1.05, rz: -0.08, s: 0.95, solid: 1, wire: 0, cage: 0, ring: 0, light: 0.6, mx: 0.02, my: 0.64, mr: 0.11, ph: 0.37, ecl: 0, mb: 0.9, glow: ['ink', 0], rim: ['lagoon', 0.25], ringC: ['dim', 0], halo: ['lagoon', 0.04], sky: ['lagoon', 0.6] },
  download: { x: 0.44, y: 0, z: 0, rx: 0.06, ry: -0.3, rz: 0, s: 0.9, solid: 1, wire: 0, cage: 0, ring: 1, light: 0.9, mx: 0.44, my: 0, mr: 0.779, ph: -0.5, ecl: 0.85, mb: 0.6, glow: ['venetian', 0.85], rim: ['venetian', 0.45], ringC: ['paper', 0.45], halo: ['venetian', 0.1], sky: ['venetian', 1] },
};
const NUM = ['x', 'y', 'z', 'rx', 'ry', 'rz', 's', 'solid', 'wire', 'cage', 'ring', 'light', 'mx', 'my', 'mr', 'ph', 'ecl', 'mb'];
// Past `light` come the moon's: place, radius, phase in turns, eclipse, brightness.
const COL = ['glow', 'rim', 'ringC', 'halo', 'sky'];

/** Flatten a state into numbers. The colours are added light, so they scale from black. */
function vec(st) {
  const v = NUM.map((k) => st[k]);
  for (const k of COL) {
    const [name, amt] = st[k];
    const c = C[name].clone().multiplyScalar(amt);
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
  const [x, y, z, rx, ry, rz, s, solid, wire, cageAmt, ringArc, light, moonX, moonY, moonR, phase, eclipse, moonB] = v;
  const portrait = aspect < 0.9;
  // On narrow screens the text sits below; the mask takes the top.
  const fit = portrait ? Math.min(0.62, Math.max(0.4, aspect * 0.95)) : Math.min(1, Math.max(0.55, (aspect - 0.9) / 0.9));
  const mx = portrait ? x * 0.1 : x;
  const my = portrait ? 0.5 + y * 0.1 : y;
  const sway = reduce ? 0 : Math.sin(t * 0.37) * 0.05;
  const bob = reduce ? 0 : Math.sin(t * 0.8) * 0.025;
  // The answer given at the approval: down over the face, or lifted away.
  const lift = answer > 0 ? answer * 0.09 : answer * 0.05;
  rig.position.set(mx * halfW, (my + exit + lift) * halfH + bob, z);
  rig.scale.setScalar(s * fit);
  mask.rotation.set(rx + py * 0.07 + (answer < 0 ? -answer * 0.85 : -answer * 0.3), ry + px * 0.14 + sway, rz);

  solidMat.opacity = solid;
  // Always in the transparent pass: three compiles an opaque material to
  // ignore its opacity, and the open mask would then never fade.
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
  key.intensity = 1.75 * light * dimmer * wake;
  fill.intensity = 0.16 * light * dimmer * wake;
  back.intensity = 0.9 * wake;
  scene.environmentIntensity = 0.46 * light * wake;
  // In reach of the mask but in front of it, wherever the pointer is.
  const lx = carried ? px * halfW * 0.86 : Math.sin(t * 0.31) * halfW * 0.7;
  const ly = carried ? -py * halfH * 0.86 : Math.sin(t * 0.47) * halfH * 0.5;
  lantern.position.set(lx, ly, 1.35);
  lantern.intensity = 5.2 * wake * dimmer * (reduce ? 0.6 : 0.93 + 0.07 * Math.sin(t * 9.0) * Math.sin(t * 5.3));
  lamp.position.set(lx, ly, 0.9);
  lamp.material.opacity = (carried ? 0.16 : 0.07) * wake;
  eyeU.uGaze.value.set(px * 0.045, -py * 0.026);
  eyeU.uEmber.value = ember;
  eyeU.uLid.value = lid;
  let o = NUM.length;
  eyeU.uColor.value.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  rimColor.value.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  ringMat.uniforms.uColor.value.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  halo.material.color.setRGB(v[o], v[o + 1], v[o + 2]); o += 3;
  venice.tint.setRGB(v[o], v[o + 1], v[o + 2]);
  // Behind the mask the moon keeps to it on every screen shape.
  venice.setMoon({
    x: portrait ? moonX * 0.1 : moonX,
    y: (portrait ? 0.5 + moonY * (0.42 - 0.32 * smooth(0.2, 0.75, moonR)) : moonY) + exit,
    r: moonR * (portrait ? fit : Math.max(0.62, fit)),
    phase: phase * Math.PI * 2, eclipse, bright: moonB * wake,
    glow: eclipse, glowX: rig.position.x / halfW,
  }, halfH / camera.position.z, aspect);
  halo.position.x = rig.position.x * 0.8;
  halo.position.y = rig.position.y * 0.8;
}

// A glow for the lantern itself, so it reads as a thing in the scene.
const lamp = new THREE.Sprite(new THREE.SpriteMaterial({ map: halo.material.map, color: '#E9A04E', transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending, fog: false }));
lamp.scale.setScalar(1.5);
scene.add(lamp);

// Lights come up once, on arrival.
let wake = reduce ? 1 : 0, since = 0;
// Whoever is behind the mask shows when the visitor holds still, and blinks.
let ember = 0, lid = 1, nextBlink = 5, stillFor = 0, carried = false;
addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  carried = true;
  stillFor = 0;
}, { passive: true });

// The approval on the page answers here too (see page.js).
let answer = 0, answerTarget = 0;
addEventListener('venicode:answer', (e) => { answerTarget = e.detail; });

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
  answer += (answerTarget - answer) * (reduce ? 1 : 1 - Math.exp(-dt * 4));
  if (!reduce) {
    since += dt;
    wake = smooth(0.1, 2.8, since);
    stillFor += dt;
    ember += ((stillFor > 2.5 ? 1 : 0.12) * wake - ember) * (1 - Math.exp(-dt * (stillFor > 2.5 ? 0.7 : 3)));
    if (t > nextBlink) nextBlink = t + 3 + Math.random() * 5;
    lid = 1 - smooth(0.22, 0.0, Math.abs(nextBlink - t - 0.22) ) * 0.96;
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
  if (g) {
    // Where the middle of each eye is, from the part itself.
    const p = g.geometry.attributes.position;
    let x0 = Infinity, x1 = 0, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < p.count; i++) {
      const ax = Math.abs(p.getX(i)), y = p.getY(i);
      x0 = Math.min(x0, ax); x1 = Math.max(x1, ax); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    eyeU.uEye.value.set((x0 + x1) / 2, (y0 + y1) / 2);
    mask.add(new THREE.Mesh(g.geometry, glowMat));
  }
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
