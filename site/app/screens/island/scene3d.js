// Island (Home hero), the 3D night sea: the landing's Agent Sea (site/js/sea.js) gathered round one island.
// Six lighthouses stand on its shore, one per feature; the gold ships are simulated agent requests (model.js createSim).
// Three.js is the site's own copy (site/assets/three.module.min.js, same origin: the CSP allows 'self' only), loaded
// only when this scene is built. The water is one analytic sum of sines shared by the GPU (surface) and the CPU
// (ships ride it). No textures are fetched: the glow is drawn on a canvas, the environment is built in code.

const THREE_URL = new URL('../../../assets/three.module.min.js', import.meta.url).href;
let threeP = null;
export const loadThree = () => (threeP ||= import(THREE_URL));

const WAVES = [
  [0.9, 0.42, 0.36, 15, 1.0],
  [-0.35, 0.94, 0.22, 9.5, 1.3],
  [0.62, -0.78, 0.13, 6.2, 1.7],
  [-0.84, -0.54, 0.07, 3.4, 2.3],
].map(([dx, dz, a, len, s]) => { const l = Math.hypot(dx, dz); return { dx: dx / l, dz: dz / l, a, k: (2 * Math.PI) / len, w: s }; });
export function waveAt(x, z, t) {
  let h = 0, gx = 0, gz = 0;
  for (const w of WAVES) {
    const ph = w.k * (w.dx * x + w.dz * z) - w.w * t;
    h += w.a * Math.sin(ph);
    const c = w.a * w.k * Math.cos(ph);
    gx += c * w.dx; gz += c * w.dz;
  }
  return { h, gx, gz };
}
const WAVE_GLSL = `
  uniform vec4 uW[${WAVES.length}];
  uniform vec2 uD[${WAVES.length}];
  uniform float uT;
  void wave(vec2 p, out vec3 o) {
    float h = 0.0; vec2 g = vec2(0.0);
    for (int i = 0; i < ${WAVES.length}; i++) {
      float ph = uW[i].y * dot(uD[i], p) - uW[i].z * uT;
      h += uW[i].x * sin(ph);
      g += uW[i].x * uW[i].y * cos(ph) * uD[i];
    }
    o = vec3(h, g);
  }`;

// deterministic value noise round the island's rim (no Math.random: the island is the same every visit)
const hash = (n) => { const s = Math.sin(n * 127.1) * 43758.5453; return s - Math.floor(s); };
const rim = (ang) => {
  let v = 0;
  for (const [f, a, p] of [[3, 0.09, 1.3], [5, 0.06, 4.1], [9, 0.035, 2.2], [17, 0.02, 0.7]]) v += a * Math.sin(ang * f + p);
  return 1 + v;
};

/**
 * createScene3D({ canvas, sim, lighthouses, onLost }) -> Promise<scene>
 * scene: { kind, setSize(w, h, dpr), render(t, dt), flash(i, ok), focus(i|null), setOffset(px), project(i), orbit(dx, dy),
 *          zoom(f), idle(bool), destroy() }
 */
export async function createScene3D({ canvas, sim, lighthouses, onLost }) {
  const THREE = await loadThree();
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'default', stencil: false, depth: true });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setClearColor(0x05070f, 1);
  const lost = (e) => { e.preventDefault(); onLost?.(); };
  canvas.addEventListener('webglcontextlost', lost, false);

  const scene = new THREE.Scene();
  const FOG = new THREE.Color(0x05070f);
  scene.fog = new THREE.FogExp2(FOG, 0.018);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 700);
  const ORB = new THREE.Vector3(0.18, 0.085, -1).normalize(); // the low light behind the island: a gold path runs to you

  // environment for the gold: a dark room with two warm panels and one cool one, built in code
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const room = new THREE.Mesh(boxGeo, new THREE.MeshBasicMaterial({ color: 0x0a0f1e, side: THREE.BackSide }));
  room.scale.set(20, 12, 20); envScene.add(room);
  room.material.color.setRGB(0.16, 0.14, 0.13);
  const panel = (c, x, y, z, sx, sy, sz) => { const m = new THREE.Mesh(boxGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(...c) })); m.position.set(x, y, z); m.scale.set(sx, sy, sz); envScene.add(m); };
  panel([12, 8.5, 4.6], 1.5, 2.5, -9.5, 9, 3, 0.2);
  panel([6, 4.6, 2.6], 0, 5.9, 0, 8, 0.2, 8);
  panel([4, 3, 1.8], -8.5, 4, 2, 0.2, 2.5, 5);
  panel([0.9, 1.2, 2.6], 7, 5.5, 6, 3, 0.2, 3);
  const envTex = pmrem.fromScene(envScene, 0.04).texture;
  envScene.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });

  const keyLight = new THREE.DirectionalLight(0xffd9a0, 2.4); keyLight.position.copy(ORB).multiplyScalar(50);
  const rimLight = new THREE.DirectionalLight(0x8fa6ff, 0.6); rimLight.position.set(-20, 12, 30);
  scene.add(keyLight, rimLight, new THREE.HemisphereLight(0x22305a, 0x0a0705, 0.55));

  /* ---------- sky ---------- */
  const sky = new THREE.Mesh(new THREE.SphereGeometry(400, 40, 20), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { uOrb: { value: ORB }, uT: { value: 0 } },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `
      varying vec3 vDir; uniform vec3 uOrb; uniform float uT;
      void hash(vec3 q, out float v){ vec3 p = fract(q*0.3183099+0.1) * 17.0; v = fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
      void main(){
        vec3 d = normalize(vDir);
        float y = d.y;
        vec3 col = mix(vec3(0.02,0.03,0.07), vec3(0.008,0.012,0.035), smoothstep(0.0, 0.6, y));
        float to = max(dot(d, uOrb), 0.0);
        col += vec3(0.85,0.52,0.18) * exp(-abs(y) * 9.0) * (0.05 + 0.4 * pow(to, 8.0));
        col += vec3(1.0,0.76,0.42) * (pow(to, 1600.0) * 1.6 + pow(to, 200.0) * 0.32 + pow(to, 30.0) * 0.06);
        col = mix(col, vec3(1.0,0.9,0.7) * 7.0, smoothstep(0.99955, 0.99975, to));
        vec3 cell = floor(d * 200.0);
        float s; hash(cell, s);
        float star = step(0.9965, s) * smoothstep(0.05, 0.35, y);
        star *= 0.5 + 0.5 * sin(uT * (1.0 + s * 3.0) + s * 40.0);
        col += vec3(0.85,0.88,1.0) * star * 0.9;
        if (y < 0.0) col = mix(col, vec3(0.012,0.016,0.03), smoothstep(0.0, -0.05, y));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  scene.add(sky);

  /* ---------- water ---------- */
  const SEG = 110;
  const waterGeo = new THREE.PlaneGeometry(200, 200, SEG, SEG); waterGeo.rotateX(-Math.PI / 2);
  const water = new THREE.Mesh(waterGeo, new THREE.ShaderMaterial({
    fog: false,
    uniforms: {
      uT: { value: 0 }, uOrb: { value: ORB }, uFog: { value: FOG },
      uW: { value: WAVES.map((w) => new THREE.Vector4(w.a, w.k, w.w, 0)) },
      uD: { value: WAVES.map((w) => new THREE.Vector2(w.dx, w.dz)) },
      uSel: { value: new THREE.Vector3(0, 0, -1) },
    },
    vertexShader: `${WAVE_GLSL}
      varying vec3 vW; varying vec3 vN; varying float vH;
      void main(){
        vec3 p = (modelMatrix * vec4(position,1.0)).xyz;
        // calm water in the island's lee: the waves fade near the shore
        float calm = smoothstep(6.5, 13.0, length(p.xz));
        vec3 w; wave(p.xz, w); w *= calm;
        p.y += w.x;
        vH = w.x;
        vN = normalize(vec3(-w.y, 1.0, -w.z));
        vW = p;
        gl_Position = projectionMatrix * viewMatrix * vec4(p,1.0);
      }`,
    fragmentShader: `
      uniform float uT; uniform vec3 uOrb; uniform vec3 uFog; uniform vec3 uSel;
      varying vec3 vW; varying vec3 vN; varying float vH;
      void ripple(vec2 p, float t, out vec2 g){
        g = 0.050 * cos(dot(p, vec2(1.7, 0.9)) * 2.1 - t * 2.6) * vec2(1.7, 0.9);
        g += 0.040 * cos(dot(p, vec2(-1.1, 1.9)) * 2.7 - t * 3.1) * vec2(-1.1, 1.9);
        g += 0.028 * cos(dot(p, vec2(2.3, -1.4)) * 3.9 - t * 3.7) * vec2(2.3, -1.4);
      }
      void main(){
        vec3 V = normalize(cameraPosition - vW);
        float dist = length(cameraPosition - vW);
        vec2 r; ripple(vW.xz, uT, r); r *= smoothstep(80.0, 10.0, dist);
        vec3 N = normalize(vN + vec3(-r.x, 0.0, -r.y));
        float fres = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
        vec3 R = reflect(-V, N);
        float ry = max(R.y, 0.0);
        float to = max(dot(R, uOrb), 0.0);
        vec3 skyc = mix(vec3(0.02,0.03,0.07), vec3(0.008,0.012,0.035), smoothstep(0.0, 0.6, ry));
        skyc += vec3(0.85,0.52,0.18) * exp(-ry * 9.0) * (0.025 + 0.22 * pow(to, 10.0));
        vec3 base = mix(vec3(0.004, 0.009, 0.022), vec3(0.02, 0.045, 0.09), smoothstep(-0.4, 0.6, vH));
        vec3 col = mix(base, skyc, fres);
        col += vec3(1.0, 0.76, 0.38) * (pow(to, 1800.0) * 11.0 + pow(to, 420.0) * 0.45 + pow(to, 60.0) * 0.035);
        // shore foam: a faint gold-white line where the water meets the island
        float rr = length(vW.xz), an = atan(vW.z, vW.x);
        float shore = 7.45 * (1.0 + 0.09 * sin(an * 3.0 + 1.3) + 0.06 * sin(an * 5.0 + 4.1) + 0.035 * sin(an * 9.0 + 2.2) + 0.02 * sin(an * 17.0 + 0.7));
        col += vec3(0.5, 0.42, 0.3) * 0.2 * smoothstep(0.6, 0.0, abs(rr - shore - 0.35 - 0.2 * sin(uT * 0.8 + an * 5.0)));
        // the chosen lighthouse: a slow gold ring on the water
        if (uSel.z > 0.0) {
          float d = length(vW.xz - uSel.xy);
          float ring = fract(uT * 0.35);
          col += vec3(1.0, 0.78, 0.4) * 0.55 * smoothstep(0.35, 0.0, abs(d - 1.6 - ring * 4.0)) * (1.0 - ring) * uSel.z;
        }
        float f = 1.0 - exp(-dist * 0.018);
        vec3 haze = uFog + vec3(0.32,0.2,0.07) * pow(max(dot(normalize(vW - cameraPosition), uOrb), 0.0), 14.0) * 0.32;
        col = mix(col, haze, clamp(f, 0.0, 1.0));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  scene.add(water);

  /* ---------- the island ---------- */
  const islandGeo = new THREE.SphereGeometry(1, 56, 18, 0, Math.PI * 2, 0, Math.PI / 2);
  {
    const p = islandGeo.attributes.position, col = new Float32Array(p.count * 3);
    const low = new THREE.Color(0x0c0e14), mid = new THREE.Color(0x161922), top = new THREE.Color(0x1a2a28), c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      const ang = Math.atan2(z, x);
      const k = rim(ang) * (1 + 0.05 * (hash(i * 0.37) - 0.5) * (y > 0.05 && y < 0.95 ? 1 : 0));
      // a gentle shelf near the water, a hill in the middle
      const hh = Math.pow(y, 1.6) * (0.85 + 0.25 * Math.sin(ang * 2 + 0.6));
      p.setXYZ(i, x * 7.8 * k, hh * 3.1, z * 7.8 * k);
      c.copy(low).lerp(mid, Math.min(1, y * 3)).lerp(top, Math.max(0, (y - 0.45) * 1.6));
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    }
    islandGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    islandGeo.computeVertexNormals();
  }
  const island = new THREE.Mesh(islandGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.05, flatShading: true }));
  island.position.y = -0.35;
  scene.add(island);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x14161e, roughness: 0.9, metalness: 0.1, flatShading: true });
  const rockGeo = new THREE.IcosahedronGeometry(1, 1);
  for (let i = 0; i < 7; i++) { // scattered rocks off the shore
    const a = i * 0.9 + 0.4, r = 11.5 + hash(i) * 4;
    const m = new THREE.Mesh(rockGeo, rockMat); m.position.set(Math.cos(a) * r, -0.2, Math.sin(a) * r);
    m.scale.set(0.6 + hash(i + 3) * 0.7, 0.35 + hash(i + 5) * 0.3, 0.5 + hash(i + 7) * 0.6); m.rotation.y = i;
    scene.add(m);
  }

  /* ---------- gold: the Drift mark (ships and the island's monument) ---------- */
  const gold = new THREE.MeshPhysicalMaterial({ color: 0xffdc8a, metalness: 1, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.08, envMap: envTex, envMapIntensity: 2.4 });
  const K = 0.034;
  const drift = () => {
    const a = (8 * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
    const rot = ([x, y]) => [20 + (x - 20) * c - (y - 20) * sn, 20 + (x - 20) * sn + (y - 20) * c];
    const main = [[10, 4], [10, 30.5], [25, 30.5]].map(rot);
    const jib = [[14.6, 8.4], [28.4, 30.5], [33, 30.5]].map(rot);
    const hull = [[5, 34.2], [35, 34.2], [32.4, 37.2], [7.6, 37.2]];
    return [main, jib, hull].map((poly) => new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2((x - 20) * K, (37.2 - y) * K))));
  };
  const shipGeo = new THREE.ExtrudeGeometry(drift(), { depth: 0.09, bevelEnabled: true, bevelThickness: 0.025, bevelSize: 0.018, bevelSegments: 2, curveSegments: 1 });
  shipGeo.translate(0, -0.02, -0.045);

  const glowTex = (() => {
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'); const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, 'rgba(255, 255, 255, 1)'); g.addColorStop(0.18, 'rgba(255, 240, 200, 0.55)'); g.addColorStop(0.5, 'rgba(255, 200, 120, 0.12)'); g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    x.fillStyle = g; x.fillRect(0, 0, 64, 64);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
  })();
  const glowSprite = (color, opacity = 1) => new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));

  // the monument on the hill: a big Drift mark, turning slowly, a warm glow at its foot
  const monument = new THREE.Mesh(shipGeo, gold);
  monument.scale.setScalar(2.4);
  const peakY = 3.1 * (0.85 + 0.25 * Math.sin(0.6)) - 0.35; // the hill's top (y = 1 in the shaping below)
  monument.position.set(0, peakY + 0.05, 0);
  const monGlow = glowSprite(0xffc46a, 0.55); monGlow.position.set(0, peakY + 0.6, 0); monGlow.scale.setScalar(5);
  scene.add(monument, monGlow);

  /* ---------- lighthouses ---------- */
  const towerMat = new THREE.MeshStandardMaterial({ color: 0x1b1c24, roughness: 0.45, metalness: 0.6 });
  const bandMat = new THREE.MeshPhysicalMaterial({ color: 0xffd98a, metalness: 1, roughness: 0.25, envMap: envTex, envMapIntensity: 2 });
  const beamGeo = new THREE.ConeGeometry(2.2, 16, 28, 1, true); beamGeo.translate(0, -8, 0); beamGeo.rotateZ(Math.PI / 2);
  const towerGeo = new THREE.CylinderGeometry(0.26, 0.4, 2.6, 20);
  const bandGeo = new THREE.CylinderGeometry(0.335, 0.345, 0.12, 20);
  const galleryGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.08, 20);
  const lampGeo = new THREE.SphereGeometry(0.17, 16, 10);
  const capGeo = new THREE.ConeGeometry(0.3, 0.36, 20);
  const beamVS = 'varying vec3 vP; varying vec3 vN; varying vec3 vV; void main(){ vP = position; vec4 w = modelMatrix * vec4(position,1.0); vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - w.xyz); gl_Position = projectionMatrix * viewMatrix * w; }';
  const beamFS = `uniform vec3 uColor; uniform float uI; varying vec3 vP; varying vec3 vN; varying vec3 vV;
    void main(){
      float along = clamp(vP.x / 16.0, 0.0, 1.0);
      float a = pow(1.0 - along, 1.6) * pow(abs(dot(normalize(vN), vV)), 1.4) * 0.3 * uI;
      gl_FragColor = vec4(uColor * a, a);
      #include <colorspace_fragment>
    }`;
  const LH = lighthouses.map((d, i) => {
    const g = new THREE.Group();
    const s = d.h || 1;
    g.position.set(d.x, 0.15, d.z);
    const pad = new THREE.Mesh(rockGeo, rockMat); pad.scale.set(1.5, 0.6, 1.3); pad.position.y = -0.15; pad.rotation.y = i * 1.7;
    const tower = new THREE.Group(); tower.scale.setScalar(s);
    const t1 = new THREE.Mesh(towerGeo, towerMat); t1.position.y = 1.55;
    const b1 = new THREE.Mesh(bandGeo, bandMat); b1.position.y = 1.0;
    const b2 = new THREE.Mesh(bandGeo, bandMat); b2.position.y = 2.0; b2.scale.setScalar(0.88);
    const gal = new THREE.Mesh(galleryGeo, bandMat); gal.position.y = 2.9;
    const lampMat = new THREE.MeshBasicMaterial({ color: 0xfff1cc });
    const lamp = new THREE.Mesh(lampGeo, lampMat); lamp.position.y = 3.12;
    const cap = new THREE.Mesh(capGeo, bandMat); cap.position.y = 3.46;
    tower.add(t1, b1, b2, gal, lamp, cap);
    const lampY = 3.12 * s;
    const glow = glowSprite(0xffe2a8); glow.position.y = lampY; glow.scale.setScalar(3.6);
    const beamMat = new THREE.ShaderMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false, uniforms: { uColor: { value: new THREE.Color(0xffe6b0) }, uI: { value: 1 } }, vertexShader: beamVS, fragmentShader: beamFS });
    const beam = new THREE.Mesh(beamGeo, beamMat); beam.position.y = lampY;
    const beam2 = new THREE.Mesh(beamGeo, beamMat); beam2.position.y = lampY; beam2.rotation.y = Math.PI;
    beam.rotation.y = i * 1.1;
    g.add(pad, tower, glow, beam, beam2);
    scene.add(g);
    return { g, lampY, beam, beam2, beamMat, glow, lampMat, spin: (0.38 + hash(i + 11) * 0.22) * (i % 2 ? -1 : 1), flash: null, top: new THREE.Vector3(d.x, 0.15 + lampY + 0.95, d.z) };
  });
  const IDLE = new THREE.Color(0xffe6b0), GREEN = new THREE.Color(0x3dff9a), RED = new THREE.Color(0xff3b3b), SELC = new THREE.Color(0xfff4d6);

  /* ---------- ships ---------- */
  const TRAIL = 30;
  const trailCol = new THREE.Color(0xffc56a);
  const SHIPS = sim.ships.map((s) => {
    const mesh = new THREE.Mesh(shipGeo, gold); mesh.scale.setScalar(1.5 * s.scale);
    const glint = glowSprite(0xffc46a, 0.35); glint.scale.set(3.2, 1.2, 1);
    const tg = new THREE.BufferGeometry();
    const tp = new Float32Array(TRAIL * 3), tc = new Float32Array(TRAIL * 3);
    tg.setAttribute('position', new THREE.BufferAttribute(tp, 3)); tg.setAttribute('color', new THREE.BufferAttribute(tc, 3));
    const trail = new THREE.Line(tg, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }));
    trail.frustumCulled = false;
    scene.add(mesh, glint, trail);
    const hist = []; for (let k = 0; k < TRAIL; k++) hist.push({ x: s.x, z: s.z });
    return { s, mesh, glint, trail, tp, tc, hist, sample: 0 };
  });

  /* ---------- camera rig ---------- */
  const HOME = { az: 0.18, pol: 1.16, rad: 31, tx: 0, ty: 4.2, tz: 0 }; // looking a little above the island: it sits mid-hero, under the title
  let focusRad = 15;
  const rig = { ...HOME }, goal = { ...HOME };
  let user = { az: 0, pol: 0, zoom: 1 }, focusI = null, idle = false, offPx = 0, offNow = 0, W = 1, H = 1, selAmt = 0;
  const shortAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  const tmpF = new THREE.Vector3(), tmpU = new THREE.Vector3(), tmpS = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0), m4 = new THREE.Matrix4(), gc = new THREE.Color(), pv = new THREE.Vector3();

  function setSize(w, h, dpr) {
    W = Math.max(1, Math.round(w)); H = Math.max(1, Math.round(h));
    renderer.setPixelRatio(dpr);
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    camera.fov = W / H < 0.8 ? 52 : 40;
    // frame the whole ring of lighthouses across the width (portrait phones need the camera further out)
    const half = Math.atan(Math.tan((camera.fov * Math.PI) / 360) * (W / H));
    HOME.rad = Math.min(60, Math.max(30, 12.6 / Math.tan(half)));
    focusRad = Math.min(24, Math.max(14, 6.2 / Math.tan(half)));
    applyOffset();
  }
  function applyOffset() {
    if (Math.abs(offNow) > 0.5) camera.setViewOffset(W, H, 0, Math.round(offNow), W, H); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }

  function render(t, dt) {
    water.material.uniforms.uT.value = t;
    sky.material.uniforms.uT.value = t;
    // camera: home sway (idle), the user's drag on top, or a fly to the chosen lighthouse
    if (focusI === null) {
      goal.az = HOME.az + (idle ? 0 : 0.28 * Math.sin(t * 0.045)) + user.az;
      goal.pol = Math.min(1.42, Math.max(0.95, HOME.pol + user.pol));
      goal.rad = HOME.rad * user.zoom; goal.tx = HOME.tx; goal.ty = HOME.ty; goal.tz = HOME.tz;
    } else {
      const d = lighthouses[focusI];
      goal.az = Math.atan2(d.x, d.z) + 0.35 + user.az * 0.4; goal.pol = 1.18; goal.rad = focusRad * Math.min(1.3, Math.max(0.8, user.zoom));
      goal.tx = d.x * 0.82; goal.ty = 1.4; goal.tz = d.z * 0.82;
    }
    const k = 1 - Math.pow(0.02, dt);
    rig.az += shortAngle(goal.az - rig.az) * k;
    for (const key of ['pol', 'rad', 'tx', 'ty', 'tz']) rig[key] += (goal[key] - rig[key]) * k;
    if (Math.abs(offPx - offNow) > 0.5) { offNow += (offPx - offNow) * k; applyOffset(); }
    camera.position.set(rig.tx + rig.rad * Math.sin(rig.pol) * Math.sin(rig.az), rig.ty + rig.rad * Math.cos(rig.pol), rig.tz + rig.rad * Math.sin(rig.pol) * Math.cos(rig.az));
    camera.position.y = Math.max(camera.position.y, waveAt(camera.position.x, camera.position.z, t).h + 2.2);
    camera.lookAt(rig.tx, rig.ty, rig.tz);

    selAmt += ((focusI === null ? 0 : 1) - selAmt) * k;
    const sel = water.material.uniforms.uSel.value;
    if (focusI !== null) sel.set(lighthouses[focusI].x, lighthouses[focusI].z, selAmt); else sel.z = selAmt > 0.02 ? selAmt : -1;

    monument.rotation.y = t * 0.12;
    LH.forEach((lh, i) => {
      lh.beam.rotation.y += lh.spin * dt; lh.beam2.rotation.y = lh.beam.rotation.y + Math.PI;
      let col = IDLE, I = 1;
      if (i === focusI) { col = gc.copy(IDLE).lerp(SELC, 0.6); I = 1.6; }
      if (lh.flash) {
        lh.flash.t += dt;
        const f = Math.max(0, 1 - lh.flash.t / 1.4);
        col = gc.copy(col).lerp(lh.flash.color, Math.min(1, f * 1.6));
        I += f * 2.2;
        if (lh.flash.t > 1.4) lh.flash = null;
      }
      lh.beamMat.uniforms.uColor.value.copy(col);
      lh.beamMat.uniforms.uI.value = I;
      lh.glow.material.color.copy(col);
      lh.glow.scale.setScalar(3.6 + (I - 1) * 2 + Math.sin(t * 2 + i) * 0.15);
      lh.lampMat.color.copy(col);
    });

    for (const S of SHIPS) {
      const s = S.s;
      const w = waveAt(s.x, s.z, t);
      tmpF.set(Math.cos(s.heading), 0, Math.sin(s.heading));
      tmpU.set(-w.gx, 1, -w.gz).normalize().lerp(UP, 0.35).normalize();
      tmpS.crossVectors(tmpF, tmpU).normalize();
      tmpF.crossVectors(tmpU, tmpS).normalize();
      m4.makeBasis(tmpF, tmpU, tmpS);
      S.mesh.quaternion.setFromRotationMatrix(m4);
      S.mesh.position.set(s.x, w.h + 0.02, s.z);
      S.glint.position.set(s.x, w.h + 0.05, s.z);
      S.sample += dt;
      if (S.sample > 0.1) { S.sample = 0; const old = S.hist.pop(); old.x = s.x - tmpF.x * 0.5; old.z = s.z - tmpF.z * 0.5; S.hist.unshift(old); }
      const blocked = s.state === 'blocked';
      for (let j = 0; j < TRAIL; j++) {
        const p = S.hist[j];
        S.tp[j * 3] = p.x; S.tp[j * 3 + 1] = waveAt(p.x, p.z, t).h + 0.04; S.tp[j * 3 + 2] = p.z;
        const fade = Math.pow(1 - j / TRAIL, 1.8) * (blocked ? 0.5 : 0.75);
        const c = blocked && j < 12 ? RED : trailCol;
        S.tc[j * 3] = c.r * fade; S.tc[j * 3 + 1] = c.g * fade; S.tc[j * 3 + 2] = c.b * fade;
      }
      S.trail.geometry.attributes.position.needsUpdate = true;
      S.trail.geometry.attributes.color.needsUpdate = true;
    }
    renderer.render(scene, camera);
  }

  /** CSS-pixel position of lighthouse i's label anchor (above the lamp), with vis false when behind or off the view. */
  function project(i) {
    pv.copy(LH[i].top).project(camera);
    const x = (pv.x * 0.5 + 0.5) * W, y = (-pv.y * 0.5 + 0.5) * H;
    return { x, y, vis: pv.z < 1 && pv.z > -1 && x > -20 && x < W + 20 && y > -20 && y < H + 20 };
  }

  return {
    kind: '3d',
    setSize,
    render,
    project,
    flash(i, ok) { if (LH[i]) LH[i].flash = { color: ok ? GREEN : RED, t: 0 }; },
    focus(i) { focusI = Number.isInteger(i) && LH[i] ? i : null; user.az = 0; },
    setOffset(px) { offPx = Number(px) || 0; },
    orbit(dx, dy) { user.az -= dx * 0.005; user.pol = Math.min(0.25, Math.max(-0.25, user.pol - dy * 0.003)); },
    zoom(f) { user.zoom = Math.min(1.35, Math.max(0.7, user.zoom * f)); },
    idle(v) { idle = !!v; },
    destroy() {
      canvas.removeEventListener('webglcontextlost', lost, false);
      scene.traverse((o) => { o.geometry?.dispose?.(); const m = o.material; if (m) { m.map?.dispose?.(); m.dispose?.(); } });
      glowTex.dispose(); envTex.dispose(); pmrem.dispose(); shipGeo.dispose(); beamGeo.dispose();
      renderer.dispose();
      try { renderer.forceContextLoss(); } catch { /* already gone */ }
    },
  };
}
