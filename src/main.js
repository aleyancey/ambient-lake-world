import * as THREE from 'three';
import { AudioEngine } from './audioEngine.js';

const container = document.getElementById('canvas-container');
const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(68, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 0.01);
scene.add(camera); // Needed so camera-mounted layers (like the subtle rain veil) render

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
container.appendChild(renderer.domElement);

// Helper: creates a muted fallback texture if WebP/PNG files aren't placed yet
function makeFallbackTexture(topHex, bottomHex) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, topHex);
  grad.addColorStop(0.52, '#8b999c');
  grad.addColorStop(1, bottomHex);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Neutral mid-gray depth fallback (zero displacement until Stage 2 depth-map.png is added)
function makeNeutralDepthTexture() {
  const data = new Uint8Array([128, 128, 128, 255]);
  const tex = new THREE.DataTexture(data, 1, 1);
  tex.needsUpdate = true;
  return tex;
}

// Fully transparent 1x1 fallback until Stage 1B fog layer is loaded
function makeTransparentTexture() {
  const data = new Uint8Array([0, 0, 0, 0]);
  const tex = new THREE.DataTexture(data, 1, 1);
  tex.needsUpdate = true;
  return tex;
}

const uniforms = {
  uTexDawn: { value: makeFallbackTexture('#9ea8ab', '#4c585c') },
  uTexTeal: { value: makeFallbackTexture('#548a8c', '#29484a') },
  uDepthMap: { value: makeNeutralDepthTexture() },
  uMix: { value: 0.0 },
  uDepthStrength: { value: 6.5 } // Subtle 2.5D parallax depth range (in meters)
};

const loader = new THREE.TextureLoader();

const loadColorTex = (url, targetKey) => {
  loader.load(
    url,
    (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      uniforms[targetKey].value = tex;
    },
    undefined,
    () => console.info(`Using fallback gradient until ${url} is added.`)
  );
};

loadColorTex('./assets/environment/lake_pano-2a_base.png', 'uTexDawn');
loadColorTex('./assets/environment/lake_teal_midday_sky-1.png', 'uTexTeal');

// Load Stage 2 grayscale depth map
loader.load(
  './assets/environment/depth-map-1.png',
  (tex) => {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    uniforms.uDepthMap.value = tex;
  },
  undefined,
  () => console.info('Using flat depth fallback until ./assets/environment/depth-map-1.png is added.')
);

// High-segment sphere so vertex displacement creates smooth 2.5D parallax contours
const skyGeo = new THREE.SphereGeometry(40, 128, 80);
skyGeo.scale(-1, 1, 1); // Flip normals inward

const skyMat = new THREE.ShaderMaterial({
  uniforms,
  vertexShader: `
    uniform sampler2D uDepthMap;
    uniform float uDepthStrength;
    varying vec2 vUv;

    void main() {
      vUv = uv;
      // Wrap-safe depth sampling + gentle seam blend so u=0 and u=1 displace identically
      float dRaw = texture2D(uDepthMap, vec2(fract(uv.x), uv.y)).r;
      float dSeam = 0.5 * (
        texture2D(uDepthMap, vec2(0.02, uv.y)).r +
        texture2D(uDepthMap, vec2(0.98, uv.y)).r
      );
      float edgeDist = min(uv.x, 1.0 - uv.x);
      float seamMix = 1.0 - smoothstep(0.0, 0.04, edgeDist);
      float depth = mix(dRaw, dSeam, seamMix);

      // In depth-map-1.png, bright = near foreground water and dark = far sky
      vec3 displaced = position + normalize(position) * ((0.5 - depth) * uDepthStrength);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D uTexDawn;
    uniform sampler2D uTexTeal;
    uniform float uMix;
    varying vec2 vUv;

    void main() {
      vec4 dawn = texture2D(uTexDawn, vUv);
      vec4 teal = texture2D(uTexTeal, vUv);
      gl_FragColor = mix(dawn, teal, uMix);
      #include <colorspace_fragment>
    }
  `
});

const skySphere = new THREE.Mesh(skyGeo, skyMat);
scene.add(skySphere);

// Stage 1B: Inner Transparent Drifting Fog Sphere
const fogGeo = new THREE.SphereGeometry(36, 64, 40);
fogGeo.scale(-1, 1, 1);

const fogUniforms = {
  uFogMap: { value: makeTransparentTexture() },
  uOpacity: { value: 0.55 }
};

const fogMat = new THREE.ShaderMaterial({
  uniforms: fogUniforms,
  transparent: true,
  depthWrite: false,
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D uFogMap;
    uniform float uOpacity;
    varying vec2 vUv;

    void main() {
      // Crossfade a narrow band across the 360° seam so drifting fog has no vertical edge
      vec2 uvA = vec2(fract(vUv.x), vUv.y);
      vec2 uvB = vec2(fract(vUv.x + 0.5), vUv.y);
      float edgeDist = min(vUv.x, 1.0 - vUv.x);
      float seamMix = 1.0 - smoothstep(0.0, 0.08, edgeDist);

      vec3 fogSample = mix(texture2D(uFogMap, uvA).rgb, texture2D(uFogMap, uvB).rgb, seamMix);

      // Derive clean fog alpha from cloud brightness (avoids dark sky veil from inverted PNG alpha)
      float lum = dot(fogSample, vec3(0.299, 0.587, 0.114));
      float density = smoothstep(0.04, 0.65, lum);

      vec3 mistColor = vec3(0.84, 0.89, 0.92);
      gl_FragColor = vec4(mistColor, density * uOpacity);
      #include <colorspace_fragment>
    }
  `
});

loader.load(
  './assets/environment/fog_layer_alpha_02_.png',
  (tex) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    fogUniforms.uFogMap.value = tex;
  },
  undefined,
  () => console.info('Skipping fog layer until ./assets/environment/fog_layer_alpha_02_.png is added.')
);

const fogSphere = new THREE.Mesh(fogGeo, fogMat);
scene.add(fogSphere);

// Stage 4 (Route 1): Mist & Rain Video Overlay (Additive Curved Veil)
const RAIN_MAX_OPACITY = 0.38; // Gives range from subtle drizzle up to clear moody rainfall
let rainIntensity = parseFloat(document.getElementById('rain-intensity')?.value ?? '0.45');

const rainVideo = document.createElement('video');
rainVideo.src = './assets/environment/video/lake_stage4_rain_overlay_loop_00001_.mp4';
rainVideo.muted = true;
rainVideo.loop = true;
rainVideo.playsInline = true;
rainVideo.autoplay = true;
rainVideo.crossOrigin = 'anonymous';
rainVideo.play().catch(() => {
  // Retry cleanly on first user interaction if browser defers autoplay
});

const rainTexture = new THREE.VideoTexture(rainVideo);
rainTexture.colorSpace = THREE.SRGBColorSpace;
rainTexture.wrapS = THREE.MirroredRepeatWrapping;
rainTexture.wrapT = THREE.ClampToEdgeWrapping;
rainTexture.minFilter = THREE.LinearFilter;
rainTexture.magFilter = THREE.LinearFilter;

// Gentle concave curved arc centered directly in front of the camera (-Z)
// Arc width (~45m) x height (26m) preserves 16:9 rain streaks with zero edges or pole pinch
const rainArcLength = Math.PI * 1.2;
const rainGeo = new THREE.CylinderGeometry(
  12,
  12,
  26,
  32,
  1,
  true,
  Math.PI - rainArcLength / 2,
  rainArcLength
);

const rainMat = new THREE.MeshBasicMaterial({
  map: rainTexture,
  transparent: true,
  opacity: rainIntensity * RAIN_MAX_OPACITY,
  blending: THREE.AdditiveBlending,
  side: THREE.BackSide,
  depthWrite: false
});

const rainMesh = new THREE.Mesh(rainGeo, rainMat);
rainMesh.renderOrder = 2;
rainMesh.visible = rainIntensity > 0.001;
camera.add(rainMesh);

function updateRainLayer(intensity) {
  rainIntensity = intensity;
  rainMat.opacity = rainIntensity * RAIN_MAX_OPACITY;
  rainMesh.visible = rainIntensity > 0.001;
  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
}

// Camera Look & Gentle Bounded Drift State
let isDragging = false;
let prevX = 0;
let prevY = 0;
let lon = -90;
let lat = 0;
let targetLon = -90;
let targetLat = 0;
let autoDrift = true;

container.addEventListener('pointerdown', (e) => {
  isDragging = true;
  prevX = e.clientX;
  prevY = e.clientY;
  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
});

window.addEventListener('pointermove', (e) => {
  if (!isDragging) return;
  targetLon -= (e.clientX - prevX) * 0.14;
  targetLat += (e.clientY - prevY) * 0.14;
  targetLat = Math.max(-45, Math.min(45, targetLat));
  prevX = e.clientX;
  prevY = e.clientY;
});

window.addEventListener('pointerup', () => {
  isDragging = false;
});

// UI Bindings
const skyMixSlider = document.getElementById('sky-mix');
skyMixSlider.addEventListener('input', (e) => {
  uniforms.uMix.value = parseFloat(e.target.value);
});

const fogOpacitySlider = document.getElementById('fog-opacity');
fogOpacitySlider.addEventListener('input', (e) => {
  fogUniforms.uOpacity.value = parseFloat(e.target.value);
});

const rainIntensitySlider = document.getElementById('rain-intensity');
rainIntensitySlider.addEventListener('input', (e) => {
  updateRainLayer(parseFloat(e.target.value));
});

const driftBtn = document.getElementById('toggle-drift');
driftBtn.addEventListener('click', () => {
  autoDrift = !autoDrift;
  driftBtn.textContent = autoDrift ? 'On' : 'Off';
  driftBtn.classList.toggle('active', autoDrift);
});

// Web Audio Multi-Stem Setup
const audio = new AudioEngine({
  rain: './assets/environment/audio/lake_stage4_shore_water_loop_00001.flac',
  wind: './assets/environment/audio/lake_stage4_fog_wind_loop_00001.flac'
});

const audioBtn = document.getElementById('audio-toggle');
const audioStatus = document.getElementById('audio-status');
const stemLabels = {
  rain: 'Rain',
  wind: 'Wind'
};

audioBtn.addEventListener('click', async () => {
  if (!audio.loaded) {
    audioBtn.textContent = 'Loading…';
    if (audioStatus) audioStatus.textContent = 'Loading ambient loops…';
  }
  const active = await audio.toggle();
  audioBtn.textContent = active ? 'Mute Audio' : 'Unmute Audio';
  audioBtn.classList.toggle('active', active);

  if (audioStatus) {
    const loadedNames = audio.getLoadedStems().map((k) => stemLabels[k] || k);
    audioStatus.textContent = active
      ? loadedNames.length
        ? `Playing: ${loadedNames.join(' + ')}`
        : 'No audio stems loaded'
      : 'Muted · click Unmute Audio to resume';
  }

  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
});

document.querySelectorAll('input[data-stem]').forEach((slider) => {
  slider.addEventListener('input', (e) => {
    audio.setStemVolume(e.target.dataset.stem, parseFloat(e.target.value));
  });
});

// Resize & Render Loop
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

const clock = new THREE.Clock();
function animate() {
  requestAnimationFrame(animate);
  const elapsed = clock.getElapsedTime();

  if (autoDrift && !isDragging) {
    targetLon += 0.015; // Slow panoramic drift
  }

  // Gently counter-rotate the Stage 1B transparent fog sphere
  fogSphere.rotation.y = elapsed * 0.006;

  // Scroll rain texture horizontally with camera yaw for subtle 3D world-space feel
  rainTexture.offset.x = (lon / 360) * 1.5;

  lon += (targetLon - lon) * 0.06;
  lat += (targetLat - lat) * 0.06;

  // Bounded 2.5D camera translation so the depth-displaced sphere shows parallax
  camera.position.x = Math.cos(elapsed * 0.25) * 1.1;
  camera.position.y = Math.sin(elapsed * 0.4) * 0.14;
  camera.position.z = Math.sin(elapsed * 0.2) * 1.1;

  const phi = THREE.MathUtils.degToRad(90 - lat);
  const theta = THREE.MathUtils.degToRad(lon);
  camera.lookAt(
    camera.position.x + Math.sin(phi) * Math.cos(theta),
    camera.position.y + Math.cos(phi),
    camera.position.z + Math.sin(phi) * Math.sin(theta)
  );

  renderer.render(scene, camera);
}

animate();