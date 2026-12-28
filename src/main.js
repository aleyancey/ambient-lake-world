import * as THREE from 'three';
import { AudioEngine } from './audioEngine.js?v=5';

// Align Teal panorama island & horizon directly on top of Golden Hour (nudge in tiny increments if needed)
// +offsetX shifts Teal right, +offsetY shifts Teal up; scaleX/scaleY adjust width & height independently around the island
const TEAL_ALIGN = {
  offsetX: -0.023,
  offsetY: -0.006,
  scaleX: 1.28,
  scaleY: 1.15
};

const container = document.getElementById('canvas-container');
const scene = new THREE.Scene();

const DEFAULT_FOV = 68;
const MIN_FOV = 40;
const MAX_FOV = 82;

const camera = new THREE.PerspectiveCamera(DEFAULT_FOV, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 0.01);
scene.add(camera); // Needed so camera-mounted layers (like the subtle rain veil) render

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
container.appendChild(renderer.domElement);

// Shared drawing-buffer resolution & smoothed cursor position for subtle atmospheric glow
const sharedResolution = new THREE.Vector2();
function syncResolutionUniform() {
  renderer.getDrawingBufferSize(sharedResolution);
}
syncResolutionUniform();

const sharedCursor = new THREE.Vector2(0.5, 0.5);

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

const MAX_RIPPLES = 28;
const rippleUniformArray = Array.from({ length: MAX_RIPPLES }, () => new THREE.Vector4(0, 0, -1, 0.012));

const uniforms = {
  uTexGolden: { value: makeFallbackTexture('#cfa268', '#5c462c') },
  uTexTeal: { value: makeFallbackTexture('#548a8c', '#29484a') },
  uDepthMap: { value: makeNeutralDepthTexture() },
  uMix: { value: 0.0 }, // 0.0 = Golden Hour, 1.0 = Teal
  uTealScale: { value: new THREE.Vector2(TEAL_ALIGN.scaleX, TEAL_ALIGN.scaleY) },
  uTealOffset: { value: new THREE.Vector2(TEAL_ALIGN.offsetX, TEAL_ALIGN.offsetY) },
  uDepthStrength: { value: 6.5 }, // Subtle 2.5D parallax depth range (in meters)
  uCursor: { value: sharedCursor },
  uResolution: { value: sharedResolution },
  uTime: { value: 0.0 },
  uChopPhase: { value: 0.0 },
  uRainIntensity: { value: 0.45 },
  uWindGust: { value: 0.25 },
  uRipples: { value: rippleUniformArray }
};

const loader = new THREE.TextureLoader();

const loadColorTex = (url, targetKey) => {
  loader.load(
    url,
    (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      uniforms[targetKey].value = tex;
      const img = tex.image;
      if (img) {
        console.log(
          `[Panorama] Loaded ${targetKey} (${url}): ${img.naturalWidth || img.width}x${img.naturalHeight || img.height}`
        );
      }
    },
    undefined,
    () => console.info(`Using fallback gradient until ${url} is added.`)
  );
};

loadColorTex('./assets/environment/goldenhr-sky.png', 'uTexGolden');
loadColorTex('./assets/environment/lake_teal_midday_sky-1.png', 'uTexTeal');

// Load Stage 2 grayscale depth map
loader.load(
  './assets/environment/depth-map-1.png',
  (tex) => {
    tex.wrapS = THREE.ClampToEdgeWrapping;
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
    varying vec3 vDir;

    const float SEAM_BLEND = 0.09;

    void main() {
      vUv = uv;
      vDir = normalize(position);
      // Exact overlap-feather depth sampling aligned with the fragment shader's seam blend
      float u = clamp(uv.x, 0.0, 1.0);
      float span = 1.0 - SEAM_BLEND;
      float uA = u * span;
      float uB = min(uA + span, 0.999);
      float t = smoothstep(0.0, SEAM_BLEND, u);

      float dA = texture2D(uDepthMap, vec2(uA, uv.y)).r;
      float dB = texture2D(uDepthMap, vec2(uB, uv.y)).r;
      float depth = mix(dB, dA, t);

      // In depth-map-1.png, bright = near foreground water and dark = far sky
      vec3 displaced = position + vDir * ((0.5 - depth) * uDepthStrength);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D uTexGolden;
    uniform sampler2D uTexTeal;
    uniform float uMix;
    uniform vec2 uTealScale;
    uniform vec2 uTealOffset;
    uniform vec2 uCursor;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uChopPhase;
    uniform float uRainIntensity;
    uniform float uWindGust;
    uniform vec4 uRipples[28];
    varying vec2 vUv;
    varying vec3 vDir;

    const float SEAM_BLEND = 0.09;
    const float TWO_PI = 6.28318530718;

    float hash21(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }

    float valueNoise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash21(i);
      float b = hash21(i + vec2(1.0, 0.0));
      float c = hash21(i + vec2(0.0, 1.0));
      float d = hash21(i + vec2(1.0, 1.0));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    // Crossfades the left/right edges across an overlap band so u=0 and u=1 meet seamlessly
    // even when liquid water distortion nudges uv.x across the 0/1 wrap boundary
    vec4 sampleSeamlessPano(sampler2D tex, vec2 uv) {
      float u = fract(uv.x);
      float span = 1.0 - SEAM_BLEND;
      float uA = u * span;
      float uB = min(uA + span, 0.999);
      float t = smoothstep(0.0, SEAM_BLEND, u);
      vec4 colA = texture2D(tex, vec2(uA, uv.y));
      vec4 colB = texture2D(tex, vec2(uB, uv.y));
      return mix(colB, colA, t);
    }

    // Aligns the Teal panorama's island silhouette & horizon directly onto Golden Hour's focal point
    // while keeping the 360° back antipode seamless with zero tear
    vec2 alignTealUv(vec2 uv, vec2 scaleVec, vec2 offsetVec) {
      vec2 pivot = vec2(0.431, 0.477); // Golden Hour island center
      vec2 rel = uv - pivot;
      rel.x -= floor(rel.x + 0.5);

      float invScaleX = 1.0 / max(scaleVec.x, 0.25);
      float invScaleY = 1.0 / max(scaleVec.y, 0.25);

      // Exact uniform horizontal scale across the front panorama; smoothly returns to ±0.5 at the back
      float edgeW = smoothstep(0.22, 0.50, abs(rel.x));
      float scaledX = mix(rel.x * invScaleX, sign(rel.x) * 0.5, edgeW * edgeW);
      float scaledY = rel.y * invScaleY;

      vec2 outUv;
      outUv.x = fract(pivot.x + scaledX - offsetVec.x);
      outUv.y = clamp(pivot.y + scaledY - offsetVec.y, 0.002, 0.998);
      return outUv;
    }

    void main() {
      // Mask strictly below the lake horizon (~0.478) so sky, trees, and rainbow stay crisp
      float waterMask = 1.0 - smoothstep(0.450, 0.480, vUv.y);
      vec2 sampleUv = vUv;
      float waterSheen = 0.0;
      float rippleShade = 0.0;

      if (waterMask > 0.001) {
        float belowH = max(0.0, 0.480 - vUv.y);
        float shoreTaper = smoothstep(0.0, 0.050, belowH);

        // Project onto the flat 2D lake surface so waves propagate organically across the whole lake
        // rather than emanating from one central horizon source
        vec3 dir = normalize(vDir);
        vec2 lakeXZ = dir.xz / max(-dir.y, 0.075);
        float distFromCenter = length(lakeXZ);
        // Keep distant shoreline reflections calmer and let mid/foreground water flow naturally
        float distDamp = smoothstep(18.0, 2.8, distFromCenter);

        // Spatially varied 2D domain warp & irregular calm/stirred patches across the water plane
        vec2 warpCoord = lakeXZ * 0.42;
        float nA = valueNoise(warpCoord + vec2(uTime * 0.083, -uTime * 0.061));
        float nB = valueNoise(lakeXZ * 0.95 + vec2(-uTime * 0.107, uTime * 0.079) + nA * 1.45);
        float nC = valueNoise(lakeXZ * 1.85 + vec2(uTime * 0.131, uTime * 0.093) - nB * 1.1);
        float patchEnv = mix(0.50, 1.32, nA * 0.55 + nB * 0.45);

        // Multi-directional non-harmonic wave trains with randomized spatial phases
        float phaseA = dot(lakeXZ, vec2(1.92, 1.18)) + nA * 2.8;
        float phaseB = dot(lakeXZ, vec2(-1.48, 2.34)) + nB * 2.4;
        float phaseC = dot(lakeXZ, vec2(0.74, -3.12)) + nC * 2.1;
        float phaseD = dot(lakeXZ, vec2(-2.96, -1.08)) + nA * 1.9;
        float phaseE = dot(lakeXZ, vec2(3.65, -2.15)) + nB * 2.6;

        float w1 = sin(phaseA * 1.45 + uTime * 0.613);
        float w2 = sin(phaseB * 1.85 - uTime * 0.887);
        float w3 = sin(phaseC * 2.35 + uTime * 1.219);
        float w4 = cos(phaseD * 1.65 - uTime * 0.471);
        float w5 = sin(phaseE * 2.75 + uTime * 1.637);

        // Glassy, nearly still reflection at 0% rain -> livelier rolling surface as Rain Intensity climbs
        float rainEnergy = smoothstep(0.01, 1.0, uRainIntensity);
        float baseCalmScale = mix(0.22, 1.05, rainEnergy);
        float waveAmp = waterMask * shoreTaper * mix(0.38, 1.0, distDamp) * (0.72 + 0.44 * uWindGust) * patchEnv * baseCalmScale;

        float shimmerX = (w1 * 0.30 + w2 * 0.26 + w3 * 0.20 + w4 * 0.14 + w5 * 0.10) * 0.0024 * waveAmp;
        float shimmerY = (w2 * 0.32 + w4 * 0.28 + w1 * 0.22 + w5 * 0.18) * 0.0014 * waveAmp;

        // Rain-driven high-frequency surface chop / micro-ripple distortion (pure pixel refraction)
        if (rainEnergy > 0.001) {
          float chopT = uChopPhase;
          float chopDist = mix(0.45, 1.0, distDamp);
          float chopAmp = waterMask * shoreTaper * chopDist * pow(rainEnergy, 1.15);

          float cnA = valueNoise(lakeXZ * 4.6 + vec2(chopT * 0.95, -chopT * 0.73));
          float cnB = valueNoise(lakeXZ * 8.9 + vec2(-chopT * 1.37, chopT * 1.11) + cnA * 1.8);
          float cnC = valueNoise(lakeXZ * 13.5 + vec2(chopT * 1.83, chopT * 1.41) - cnB * 1.4);

          float c1 = sin(dot(lakeXZ, vec2(7.4, 5.1)) + chopT * 3.17 + cnA * 3.6);
          float c2 = sin(dot(lakeXZ, vec2(-6.3, 8.9)) - chopT * 4.13 + cnB * 3.2);
          float c3 = sin(dot(lakeXZ, vec2(11.8, -9.4)) + chopT * 5.29 + cnC * 2.9);
          float c4 = cos(dot(lakeXZ, vec2(-13.2, -7.8)) - chopT * 6.07 + cnA * 2.5);

          // Small, lively irregular micro-ripples that agitate the water reflection at 50-100% rain
          float chopX = (c1 * 0.30 + c2 * 0.26 + c3 * 0.22 + (cnA - 0.5) * 0.44) * 0.0040 * chopAmp;
          float chopY = (c2 * 0.28 + c4 * 0.26 + c3 * 0.22 + (cnB - 0.5) * 0.44) * 0.0026 * chopAmp;
          shimmerX += chopX;
          shimmerY += chopY;

          // Subtle self-colored optical chop contrast (no white overlay)
          rippleShade += (c1 * 0.42 + c3 * 0.33 + (cnC - 0.5) * 0.5) * 0.065 * chopAmp;
        }

        // Tiny, translucent UV refraction raindrop ripples (zero opaque white color added)
        vec2 rippleOffset = vec2(0.0);
        for (int i = 0; i < 28; i++) {
          vec4 rp = uRipples[i]; // dropU, dropV, ageNorm [0..1] (<0 inactive), baseUvRadius
          if (rp.z >= 0.0 && rp.z < 1.0) {
            float dropDepth = max(0.02, 0.480 - rp.y);
            float perspScale = mix(0.32, 1.0, smoothstep(0.02, 0.34, dropDepth));
            float maxRx = rp.w * perspScale;
            float squash = mix(0.24, 0.45, smoothstep(0.02, 0.35, dropDepth));
            float maxRy = maxRx * squash;

            // Seam-safe shortest horizontal UV delta across 0/1 wrap
            float du = vUv.x - rp.x;
            du -= floor(du + 0.5);
            float dv = vUv.y - rp.y;

            // Fast bounding-box reject before computing radial wave
            if (abs(du) < maxRx * 1.35 && abs(dv) < maxRy * 1.35) {
              vec2 normDelta = vec2(du / max(maxRx, 1e-4), dv / max(maxRy, 1e-4));
              float dist = length(normDelta);
              float remain = max(1e-5, 1.0 - rp.z);
              float waveR = 0.06 + 0.94 * (1.0 - pow(remain, 2.3));
              float dr = dist - waveR;
              float envW = mix(0.14, 0.21, rp.z);
              float drn = dr / envW;
              float env = exp(-(drn * drn)) * smoothstep(0.0, 0.08, rp.z) * pow(remain, 1.75);

              if (env > 0.001) {
                float slope = -sin(dr * 21.0) * env;
                vec2 radial = normDelta / max(dist, 0.001);
                // Gently bend/refract only the existing water reflection pixels outward
                rippleOffset.x += radial.x * slope * (0.0030 * perspScale) * waterMask;
                rippleOffset.y += radial.y * slope * (0.0020 * perspScale) * waterMask;
                // Whisper-subtle optical shading from the water's own brightness (no white overlay)
                rippleShade += slope * 0.075 * waterMask;
              }
            }
          }
        }

        sampleUv.x = vUv.x + shimmerX + rippleOffset.x;
        sampleUv.y = clamp(vUv.y + shimmerY + rippleOffset.y, 0.002, 0.480);
        waterSheen = (w1 * 0.40 + w3 * 0.35 + w5 * 0.25) * 0.014 * waveAmp;
      }

      vec2 tealUv = alignTealUv(sampleUv, uTealScale, uTealOffset);

      vec4 golden = sampleSeamlessPano(uTexGolden, sampleUv);
      vec4 teal = sampleSeamlessPano(uTexTeal, tealUv);

      // Direct, smooth 2-image crossfade: 0.0 Golden Hour -> 1.0 Teal
      float mixT = smoothstep(0.0, 1.0, clamp(uMix, 0.0, 1.0));

      // Very subtle, hue-preserving brightness shimmer along the natural rainbow arc
      float goldenWeight = 1.0 - mixT;
      if (goldenWeight > 0.001) {
        float uTex = fract(sampleUv.x) * (1.0 - SEAM_BLEND);
        float dyH = abs(sampleUv.y - 0.482);
        vec2 arcPos = vec2(uTex * 2.0 - 0.42, dyH);
        float arcDist = length(arcPos) - 0.445;
        float ad = arcDist / 0.042;
        float arcBand = exp(-(ad * ad));

        float spanMask =
          smoothstep(0.24, 0.32, uTex) *
          smoothstep(0.50, 0.44, uTex) *
          smoothstep(0.03, 0.11, dyH) *
          smoothstep(0.41, 0.29, dyH);

        float gLuma = dot(golden.rgb, vec3(0.2126, 0.7152, 0.0722));
        float lumaGate = smoothstep(0.04, 0.22, gLuma);
        float rbMask = arcBand * spanMask * lumaGate * goldenWeight;

        if (rbMask > 0.001) {
          float arcAngle = atan(arcPos.y, max(arcPos.x, 0.001));
          float breathA = 0.5 + 0.5 * sin(uTime * 0.31 + arcAngle * 2.1);
          float breathB = 0.5 + 0.5 * cos(uTime * 0.53 - arcAngle * 3.5);
          float rawShimmer = clamp(breathA * 0.58 + breathB * 0.42, 0.0, 1.0);
          // Occasional gentle swell & pause along the rainbow arc
          float shimmer = rawShimmer * rawShimmer;

          float reflScale = mix(1.0, 0.65, waterMask);
          float pulse = rbMask * shimmer * reflScale;
          // Pure hue-preserving luminance & gentle natural saturation lift (keeps blues/greens/violets intact)
          golden.rgb = max(vec3(0.0), mix(vec3(gLuma), golden.rgb, 1.0 + pulse * 0.20));
          golden.rgb *= (1.0 + pulse * 0.14);
        }
      }

      vec4 skyColor = mix(golden, teal, mixT);

      // Subtle mouse-reactive atmospheric light shift & gentle floating vignette
      vec2 screenUv = gl_FragCoord.xy / max(uResolution, vec2(1.0));
      float aspect = uResolution.x / max(uResolution.y, 1.0);
      vec2 d = screenUv - uCursor;
      d.x *= aspect;
      float cursorGlow = exp(-dot(d, d) * 3.0);

      vec3 goldenGlow = vec3(1.00, 0.80, 0.48);
      vec3 tealGlow = vec3(0.66, 0.96, 0.90);
      vec3 glowTint = mix(goldenGlow, tealGlow, mixT);

      vec2 vigCenter = mix(vec2(0.5), uCursor, 0.22);
      vec2 vd = screenUv - vigCenter;
      vd.x *= aspect * 0.72;
      float vignette = 1.0 - smoothstep(0.32, 1.18, length(vd)) * 0.14;

      // Whisper-subtle natural shading derived strictly from the water's own refracted color
      skyColor.rgb *= (1.0 + clamp(rippleShade, -0.10, 0.12));
      skyColor.rgb = skyColor.rgb * vignette + glowTint * (cursorGlow * 0.075);
      skyColor.rgb += glowTint * waterSheen;

      gl_FragColor = skyColor;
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
  uOpacity: { value: 0.55 },
  uAtmosphere: { value: 0.0 },
  uCursor: { value: sharedCursor },
  uResolution: { value: sharedResolution }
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
    uniform float uAtmosphere;
    uniform vec2 uCursor;
    uniform vec2 uResolution;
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

      // Direct 2-stop fog tint: warm Golden Hour mist -> cool Teal mist (no midpoint bump)
      vec3 goldenMist = vec3(0.95, 0.72, 0.42);
      vec3 tealMist = vec3(0.72, 0.92, 0.90);

      float mixT = smoothstep(0.0, 1.0, clamp(uAtmosphere, 0.0, 1.0));
      vec3 mistColor = mix(goldenMist, tealMist, mixT);

      // Soft colored light glow drifting with the mouse cursor, catching the mist
      vec2 screenUv = gl_FragCoord.xy / max(uResolution, vec2(1.0));
      float aspect = uResolution.x / max(uResolution.y, 1.0);
      vec2 d = screenUv - uCursor;
      d.x *= aspect;
      float cursorGlow = exp(-dot(d, d) * 4.2);

      vec3 goldenGlow = vec3(1.00, 0.78, 0.48);
      vec3 tealGlow = vec3(0.68, 0.98, 0.90);
      vec3 glowTint = mix(goldenGlow, tealGlow, mixT);

      vec3 litMist = mix(mistColor, mistColor * 1.15 + glowTint * 0.22, cursorGlow * 0.6);
      float alpha = clamp(density * uOpacity * (1.0 + cursorGlow * 0.24), 0.0, 1.0);

      gl_FragColor = vec4(litMist, alpha);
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

// Organic Mid-Ground Floating Mist Motes & Atmospheric Dust (driven by irregular wind gusts)
const MOTE_COUNT = 240;
const moteGeo = new THREE.BufferGeometry();
const motePositions = new Float32Array(MOTE_COUNT * 3);
const moteSizes = new Float32Array(MOTE_COUNT);
const motePhases = new Float32Array(MOTE_COUNT);
const moteAlphas = new Float32Array(MOTE_COUNT);

// Per-mote cylindrical state so drift stays seamlessly distributed around the 360° lake
const moteState = [];
for (let i = 0; i < MOTE_COUNT; i++) {
  const angle = Math.random() * Math.PI * 2;
  const radius = 8.0 + Math.random() * 19.0;
  const baseY = -4.2 + Math.random() * 12.2;
  const speedScale = 0.55 + Math.random() * 0.95;
  const verticalFreq = 0.18 + Math.random() * 0.34;
  const verticalAmp = 0.25 + Math.random() * 0.65;
  const phase = Math.random() * Math.PI * 2;

  moteState.push({ angle, radius, baseY, speedScale, verticalFreq, verticalAmp, phase });

  motePositions[i * 3] = Math.cos(angle) * radius;
  motePositions[i * 3 + 1] = baseY;
  motePositions[i * 3 + 2] = Math.sin(angle) * radius;

  // Soft, small, whisper-faint atmospheric mist wisps (avoiding bright speckled dust)
  const isWisp = Math.random() < 0.3;
  moteSizes[i] = isWisp ? 14 + Math.random() * 14 : 4.5 + Math.random() * 6.5;
  motePhases[i] = phase;
  moteAlphas[i] = isWisp ? 0.028 + Math.random() * 0.038 : 0.035 + Math.random() * 0.052;
}

moteGeo.setAttribute('position', new THREE.BufferAttribute(motePositions, 3));
moteGeo.setAttribute('aSize', new THREE.BufferAttribute(moteSizes, 1));
moteGeo.setAttribute('aPhase', new THREE.BufferAttribute(motePhases, 1));
moteGeo.setAttribute('aAlpha', new THREE.BufferAttribute(moteAlphas, 1));

const moteUniforms = {
  uTime: { value: 0.0 },
  uAtmosphere: { value: 0.0 },
  uFogOpacity: { value: fogUniforms.uOpacity.value },
  uPixelRatio: { value: renderer.getPixelRatio() },
  uCursor: { value: sharedCursor },
  uResolution: { value: sharedResolution }
};

const moteMat = new THREE.ShaderMaterial({
  uniforms: moteUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.NormalBlending,
  vertexShader: `
    attribute float aSize;
    attribute float aPhase;
    attribute float aAlpha;
    uniform float uTime;
    uniform float uPixelRatio;
    varying float vAlpha;

    void main() {
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      float dist = max(1.0, -mvPosition.z);

      // Gentle non-uniform twinkle/breathing per mote + smooth near/far distance fade
      float breath = 0.65 + 0.35 * sin(uTime * 0.43 + aPhase) * cos(uTime * 0.27 + aPhase * 1.7);
      float distFade = smoothstep(3.5, 8.0, dist) * smoothstep(31.0, 20.0, dist);
      vAlpha = aAlpha * breath * distFade;

      gl_PointSize = clamp((aSize * uPixelRatio) * (10.5 / dist), 1.5, 32.0);
      gl_Position = projectionMatrix * mvPosition;
    }
  `,
  fragmentShader: `
    uniform float uAtmosphere;
    uniform float uFogOpacity;
    uniform vec2 uCursor;
    uniform vec2 uResolution;
    varying float vAlpha;

    void main() {
      vec2 uv = gl_PointCoord - vec2(0.5);
      float r2 = dot(uv, uv);
      if (r2 > 0.25) discard;

      // Ultra-soft blurry mist wisp falloff (broad diffuse haze, no bright pinpoint core)
      float edge = smoothstep(0.25, 0.0, r2);
      float soft = edge * edge * exp(-r2 * 4.2);

      float mixT = smoothstep(0.0, 1.0, clamp(uAtmosphere, 0.0, 1.0));
      vec3 goldenMote = vec3(0.95, 0.78, 0.52);
      vec3 tealMote = vec3(0.70, 0.91, 0.89);
      vec3 moteColor = mix(goldenMote, tealMote, mixT);

      // Subtly catch the cursor's soft atmospheric glow when nearby
      vec2 screenUv = gl_FragCoord.xy / max(uResolution, vec2(1.0));
      float aspect = uResolution.x / max(uResolution.y, 1.0);
      vec2 d = screenUv - uCursor;
      d.x *= aspect;
      float cursorBoost = exp(-dot(d, d) * 3.8);

      vec3 finalColor = moteColor * (1.0 + cursorBoost * 0.18);
      float mistPresence = mix(0.55, 1.0, uFogOpacity);
      float alpha = clamp(vAlpha * soft * mistPresence * (1.0 + cursorBoost * 0.22), 0.0, 0.22);

      gl_FragColor = vec4(finalColor, alpha);
      #include <colorspace_fragment>
    }
  `
});

const mistMotes = new THREE.Points(moteGeo, moteMat);
mistMotes.renderOrder = 1;
scene.add(mistMotes);

// Irregular Wind Gust Envelope (swells, fades to calm lulls, and gently shifts horizontal drift)
const windState = {
  strength: 0.24,
  targetStrength: 0.38,
  direction: 1.0,
  targetDirection: 1.0,
  nextChangeIn: 3.2,
  fogAngle: 0.0
};

function updateWindEnvelope(dt) {
  windState.nextChangeIn -= dt;
  if (windState.nextChangeIn <= 0) {
    const enterCalm = Math.random() < 0.42;
    if (enterCalm) {
      // Quiet calm lull where motes drift almost weightlessly
      windState.targetStrength = 0.05 + Math.random() * 0.14;
      windState.nextChangeIn = 4.0 + Math.random() * 6.5;
    } else {
      // Soft organic gust swelling across the lake
      windState.targetStrength = 0.42 + Math.random() * 0.58;
      windState.nextChangeIn = 3.2 + Math.random() * 5.8;
      // Occasionally shift horizontal wind drift gently left or right
      if (Math.random() < 0.35) {
        windState.targetDirection = (Math.random() < 0.5 ? -1 : 1) * (0.65 + Math.random() * 0.55);
      } else {
        windState.targetDirection = Math.sign(windState.targetDirection || 1) * (0.7 + Math.random() * 0.5);
      }
    }
  }

  // Asymmetric ease: swells gently, decays even more gradually into stillness
  const rate = windState.targetStrength > windState.strength ? 0.55 : 0.28;
  windState.strength += (windState.targetStrength - windState.strength) * (1 - Math.exp(-rate * dt));
  windState.direction += (windState.targetDirection - windState.direction) * (1 - Math.exp(-0.22 * dt));
}

// Shader-Based UV Refraction Raindrop Spawner (0 = still glass lake, 100% = lively scattered pitter-patter)
const rippleSlots = Array.from({ length: MAX_RIPPLES }, () => ({
  active: false,
  age: 0,
  duration: 1.4,
  u: 0,
  v: 0.3,
  radius: 0.012
}));
let nextRippleCooldown = 0.2;

function getMaxActiveRipples(intensity) {
  if (intensity <= 0.005) return 0;
  return Math.max(1, Math.round(THREE.MathUtils.clamp(intensity, 0, 1) * MAX_RIPPLES));
}

function scheduleNextRippleInterval(intensity) {
  if (intensity <= 0.005) return Infinity;
  // Occasional gentle droplets at low rain, scaling smoothly to lively fine pitter-patter at 100%
  const meanInterval = THREE.MathUtils.lerp(2.2, 0.10, Math.pow(THREE.MathUtils.clamp(intensity, 0, 1), 0.75));
  return meanInterval * (0.35 + Math.random() * 1.25);
}

function spawnWaterRipple(viewTheta, maxAllowed) {
  let activeCount = 0;
  let freeSlot = null;
  for (let i = 0; i < MAX_RIPPLES; i++) {
    if (rippleSlots[i].active) {
      activeCount++;
    } else if (!freeSlot) {
      freeSlot = rippleSlots[i];
    }
  }
  if (!freeSlot || activeCount >= maxAllowed) return;

  // Map current viewing azimuth to panorama U coordinate (exact match for scale(-1,1,1) SphereGeometry)
  const viewU = ((viewTheta / (Math.PI * 2)) % 1 + 1) % 1;
  // Scatter mostly across the visible horizon water cone (~±75°), with occasional peripheral drops
  const uSpread = Math.random() < 0.85 ? (Math.random() - 0.5) * 0.44 : (Math.random() - 0.5);
  const dropU = ((viewU + uSpread) % 1 + 1) % 1;
  // Strictly below the horizon line (v in [0.13, 0.445])
  const dropV = 0.13 + Math.pow(Math.random(), 0.78) * 0.315;

  freeSlot.active = true;
  freeSlot.age = 0;
  freeSlot.duration = 0.85 + Math.random() * 0.75;
  freeSlot.u = dropU;
  freeSlot.v = dropV;
  // Tiny, delicate droplet UV footprint (~half the previous size)
  freeSlot.radius = 0.0045 + Math.random() * 0.0048;
}

function updateWaterRipples(dt, viewTheta) {
  const maxAllowed = getMaxActiveRipples(rainIntensity);

  if (maxAllowed > 0) {
    nextRippleCooldown -= dt;
    if (nextRippleCooldown <= 0) {
      spawnWaterRipple(viewTheta, maxAllowed);
      nextRippleCooldown = scheduleNextRippleInterval(rainIntensity);
    }
  }

  for (let i = 0; i < MAX_RIPPLES; i++) {
    const slot = rippleSlots[i];
    if (slot.active) {
      slot.age += maxAllowed === 0 ? dt * 2.5 : dt;
      if (slot.age >= slot.duration) {
        slot.active = false;
        rippleUniformArray[i].set(0, 0, -1, 0.012);
      } else {
        rippleUniformArray[i].set(slot.u, slot.v, slot.age / slot.duration, slot.radius);
      }
    }
  }
}

// Fine, Faint Falling Rain Streaks Across Sky & Mid-Ground (density & visibility scale with Rain Intensity)
const RAIN_STREAK_COUNT = 220;
const rainStreakGeo = new THREE.BufferGeometry();
const rainStreakPos = new Float32Array(RAIN_STREAK_COUNT * 2 * 3);
const rainStreakAlpha = new Float32Array(RAIN_STREAK_COUNT * 2);
const rainStreakState = [];

for (let i = 0; i < RAIN_STREAK_COUNT; i++) {
  const angle = Math.random() * Math.PI * 2;
  const radius = 6.5 + Math.random() * 17.5;
  const y = -8.0 + Math.random() * 26.0;
  const speed = 13.0 + Math.random() * 9.0;
  const length = 0.45 + Math.random() * 0.65;
  const weight = 0.45 + Math.random() * 0.55;
  rainStreakState.push({ angle, radius, y, speed, length, weight });

  // Taper each hairline streak from invisible tail (0) to soft tip (weight)
  rainStreakAlpha[i * 2] = 0.0;
  rainStreakAlpha[i * 2 + 1] = weight;
}

rainStreakGeo.setAttribute('position', new THREE.BufferAttribute(rainStreakPos, 3));
rainStreakGeo.setAttribute('aAlpha', new THREE.BufferAttribute(rainStreakAlpha, 1));

const rainStreakUniforms = {
  uOpacity: { value: 0.0 },
  uAtmosphere: { value: 0.0 }
};

const rainStreakMat = new THREE.ShaderMaterial({
  uniforms: rainStreakUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.NormalBlending,
  vertexShader: `
    attribute float aAlpha;
    varying float vAlpha;
    void main() {
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      float dist = max(1.0, -mvPosition.z);
      float distFade = smoothstep(3.0, 7.5, dist) * smoothstep(28.0, 16.0, dist);
      vAlpha = aAlpha * distFade;
      gl_Position = projectionMatrix * mvPosition;
    }
  `,
  fragmentShader: `
    uniform float uOpacity;
    uniform float uAtmosphere;
    varying float vAlpha;
    void main() {
      float mixT = smoothstep(0.0, 1.0, clamp(uAtmosphere, 0.0, 1.0));
      vec3 goldenRain = vec3(0.98, 0.88, 0.72);
      vec3 tealRain = vec3(0.76, 0.96, 0.94);
      vec3 col = mix(goldenRain, tealRain, mixT);
      gl_FragColor = vec4(col, vAlpha * uOpacity);
      #include <colorspace_fragment>
    }
  `
});

const rainStreaks = new THREE.LineSegments(rainStreakGeo, rainStreakMat);
rainStreaks.renderOrder = 2;
rainStreaks.frustumCulled = false;
scene.add(rainStreaks);

function updateRainStreaks(dt) {
  const intensity = THREE.MathUtils.clamp(rainIntensity, 0, 1);
  const activeStreaks = intensity <= 0.005 ? 0 : Math.max(8, Math.round(intensity * RAIN_STREAK_COUNT));
  rainStreaks.visible = activeStreaks > 0;
  if (!rainStreaks.visible) return;

  rainStreakGeo.setDrawRange(0, activeStreaks * 2);
  // Keep streaks ultra-fine and faint so they blend softly into the misty sky & mid-ground
  rainStreakUniforms.uOpacity.value = THREE.MathUtils.lerp(0.03, 0.16, Math.pow(intensity, 0.85));
  rainStreakUniforms.uAtmosphere.value = currentSkyMix;

  const slant = windState.direction * (0.08 + windState.strength * 0.22);
  // Subtly scale falling streak speed & length with Rain Intensity (gentle drizzle -> brisk rainfall)
  const speedScale = THREE.MathUtils.lerp(0.58, 1.38, intensity);
  const lengthScale = THREE.MathUtils.lerp(0.65, 1.25, intensity);
  const posAttr = rainStreakGeo.attributes.position;

  for (let i = 0; i < activeStreaks; i++) {
    const s = rainStreakState[i];
    s.y -= s.speed * speedScale * dt;
    s.angle += slant * 0.045 * dt;
    if (s.y < -8.5) {
      s.y = 14.5 + Math.random() * 5.0;
      s.angle = Math.random() * Math.PI * 2;
    }

    const len = s.length * lengthScale;
    const cx = Math.cos(s.angle) * s.radius;
    const cz = Math.sin(s.angle) * s.radius;
    // Slight tangent wind slant along the drop's falling vector
    const tx = -Math.sin(s.angle) * slant * len;
    const tz = Math.cos(s.angle) * slant * len;

    const idx = i * 2;
    posAttr.setXYZ(idx, cx - tx, s.y + len, cz - tz);
    posAttr.setXYZ(idx + 1, cx, s.y, cz);
  }
  posAttr.needsUpdate = true;
}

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

// Camera Look, Keyboard Navigation, Cursor Glow & Gentle Bounded Drift State
let isDragging = false;
let prevX = 0;
let prevY = 0;
let lon = -90;
let lat = 0;
let targetLon = -90;
let targetLat = 0;
let targetZoom = 0; // Range [-1 (wide/back), +1 (zoomed/forward)]
let currentZoom = 0;
let autoDrift = true;

// Smooth cursor glow target (screen UV: x in [0,1], y in [0,1] bottom-up)
let cursorTargetX = 0.56;
let cursorTargetY = 0.54;

// Smooth atmosphere crossfade target (prevents sudden jumps when clicking the slider track)
const skyMixSlider = document.getElementById('sky-mix');
let targetSkyMix = parseFloat(skyMixSlider?.value ?? '0');
let currentSkyMix = targetSkyMix;

const keysPressed = new Set();

function shouldIgnoreKeyForControl(key) {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    // Allow W/A/S/D even if a range slider was just adjusted; only yield Arrow keys to the slider
    return el.type === 'range' ? key.startsWith('Arrow') : true;
  }
  return false;
}

window.addEventListener('keydown', (e) => {
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (shouldIgnoreKeyForControl(key)) return;
  if (
    key === 'ArrowLeft' ||
    key === 'ArrowRight' ||
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'a' ||
    key === 'd' ||
    key === 'w' ||
    key === 's'
  ) {
    if (key.startsWith('Arrow')) e.preventDefault();
    keysPressed.add(key);
    if (rainMesh.visible && rainVideo.paused) {
      rainVideo.play().catch(() => {});
    }
  }
});

window.addEventListener('keyup', (e) => {
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  keysPressed.delete(key);
});

window.addEventListener('blur', () => {
  keysPressed.clear();
  isDragging = false;
});

container.addEventListener('pointerdown', (e) => {
  // Release focus from any HUD slider/button so arrow keys control the camera cleanly
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  isDragging = true;
  prevX = e.clientX;
  prevY = e.clientY;
  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
});

window.addEventListener('pointermove', (e) => {
  cursorTargetX = e.clientX / Math.max(1, window.innerWidth);
  cursorTargetY = 1.0 - e.clientY / Math.max(1, window.innerHeight);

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
skyMixSlider.addEventListener('input', (e) => {
  targetSkyMix = parseFloat(e.target.value);
});

const fogOpacitySlider = document.getElementById('fog-opacity');
fogOpacitySlider.addEventListener('input', (e) => {
  const val = parseFloat(e.target.value);
  fogUniforms.uOpacity.value = val;
  moteUniforms.uFogOpacity.value = val;
});

const RAIN_FILTER_MIN_HZ = 450;
const RAIN_FILTER_MAX_HZ = 6000;

function rainIntensityToCutoffHz(intensity) {
  const t = THREE.MathUtils.clamp(intensity, 0, 1);
  // Logarithmic sweep: deep, muffled calm water at 450 Hz -> bright, lively rain at 6000 Hz
  return RAIN_FILTER_MIN_HZ * Math.pow(RAIN_FILTER_MAX_HZ / RAIN_FILTER_MIN_HZ, t);
}

function rainIntensityToGain(intensity) {
  const t = THREE.MathUtils.clamp(intensity, 0, 1);
  // 0% cleanly silences rain/water audio; smoothly swells up to full lively rainfall at 100%
  if (t <= 0.005) return 0.0;
  return Math.pow(t, 0.9);
}

// Web Audio Frequency-Reactive Lake Water/Rain Setup
const audioPromptBtn = document.getElementById('audio-prompt');
const audioPromptLabel = document.getElementById('audio-prompt-label');
const audioToggleBtn = document.getElementById('toggle-audio');

let gestureListenersAttached = false;

function syncAudioUi(state) {
  if (audioToggleBtn) {
    if (state.isActive) {
      audioToggleBtn.textContent = 'On';
      audioToggleBtn.classList.add('active');
      audioToggleBtn.setAttribute('aria-pressed', 'true');
    } else if (state.userMuted) {
      audioToggleBtn.textContent = 'Muted';
      audioToggleBtn.classList.remove('active');
      audioToggleBtn.setAttribute('aria-pressed', 'false');
    } else if (state.isLoading) {
      audioToggleBtn.textContent = 'Starting…';
      audioToggleBtn.classList.remove('active');
      audioToggleBtn.setAttribute('aria-pressed', 'false');
    } else {
      const wasStarted = state.contextState !== 'uninitialized';
      audioToggleBtn.textContent = wasStarted ? 'Tap to resume' : 'Tap to enable';
      audioToggleBtn.classList.remove('active');
      audioToggleBtn.setAttribute('aria-pressed', 'false');
    }
  }

  if (audioPromptBtn && audioPromptLabel) {
    const shouldHidePrompt = state.isActive || state.userMuted;
    audioPromptBtn.classList.toggle('is-hidden', shouldHidePrompt);
    audioPromptBtn.setAttribute('aria-hidden', String(shouldHidePrompt));
    audioPromptBtn.tabIndex = shouldHidePrompt ? -1 : 0;
    if (!shouldHidePrompt) {
      if (state.isLoading) {
        audioPromptLabel.textContent = 'Starting sound…';
      } else if (state.contextState !== 'uninitialized') {
        audioPromptLabel.textContent = 'Tap anywhere to resume sound';
      } else {
        audioPromptLabel.textContent = 'Tap anywhere to enable sound';
      }
    }
  }

  // Re-arm gesture unlock if mobile OS (e.g. iOS Safari) suspends or interrupts AudioContext
  if (!state.userMuted && (!state.isRunning || !state.loaded)) {
    attachAudioUnlockListeners();
  } else if (state.isRunning && state.loaded) {
    detachAudioUnlockListeners();
  }
}

const audio = new AudioEngine(
  {
    rain: [
      './assets/environment/audio/lake_stage4_shore_water_loop_00001.flac',
      './assets/environment/audio/lake_stage4_shore_water_loop_00001.m4a'
    ]
  },
  {
    rain: rainIntensityToGain(rainIntensity)
  },
  {
    initialFilterFrequencies: {
      rain: rainIntensityToCutoffHz(rainIntensity)
    },
    onStateChange: syncAudioUi
  }
);

function unlockAudioOnGesture(e) {
  if (audio.userMuted) return;
  if (e?.target instanceof Element && e.target.closest('#toggle-audio, #audio-prompt')) return;

  // Calls AudioContext creation, 1-sample silent buffer, and resume() synchronously
  // inside this direct touchend / click / keydown handler before any await or fetch().
  audio.unlock(0.65);

  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
}

function attachAudioUnlockListeners() {
  if (gestureListenersAttached) return;
  gestureListenersAttached = true;
  window.addEventListener('touchend', unlockAudioOnGesture, true);
  window.addEventListener('click', unlockAudioOnGesture, true);
  window.addEventListener('keydown', unlockAudioOnGesture, true);
}

function detachAudioUnlockListeners() {
  if (!gestureListenersAttached) return;
  gestureListenersAttached = false;
  window.removeEventListener('touchend', unlockAudioOnGesture, true);
  window.removeEventListener('click', unlockAudioOnGesture, true);
  window.removeEventListener('keydown', unlockAudioOnGesture, true);
}

attachAudioUnlockListeners();
syncAudioUi(audio.getState());

// Clean tap/click binder for touchscreen buttons: triggers synchronously on touchend
// without 300ms delay or double-firing from the follow-up synthetic click.
function bindTouchAndClick(el, handler) {
  if (!el) return;
  let touchStartX = 0;
  let touchStartY = 0;
  let lastTouchHandledAt = 0;

  el.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      }
    },
    { passive: true }
  );

  el.addEventListener('touchend', (e) => {
    const touch = e.changedTouches && e.changedTouches[0];
    if (touch) {
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      if (dx * dx + dy * dy > 24 * 24) return;
    }
    if (e.cancelable) e.preventDefault();
    lastTouchHandledAt = performance.now();
    handler(e);
  });

  el.addEventListener('click', (e) => {
    if (performance.now() - lastTouchHandledAt < 500) return;
    handler(e);
  });
}

bindTouchAndClick(audioPromptBtn, () => {
  audio.userMuted = false;
  audio.unlock(0.65);
  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
});

bindTouchAndClick(audioToggleBtn, () => {
  audio.toggle(0.45, 0.25);
  if (rainMesh.visible && rainVideo.paused) {
    rainVideo.play().catch(() => {});
  }
});

function syncRainAudio(rampSeconds = 0.22) {
  const cutoffHz = rainIntensityToCutoffHz(rainIntensity);
  const gain = rainIntensityToGain(rainIntensity);
  audio.setStemFilterFrequency('rain', cutoffHz, rampSeconds);
  audio.setStemVolume('rain', gain, rampSeconds);
  console.log(
    `[Rain Audio] intensity=${Math.round(rainIntensity * 100)}% -> gain=${gain.toFixed(3)}, lowpass=${Math.round(cutoffHz)} Hz, ctx=${audio.ctx?.state ?? 'uninitialized'}`
  );
}

const rainIntensitySlider = document.getElementById('rain-intensity');
rainIntensitySlider.addEventListener('touchend', unlockAudioOnGesture);
rainIntensitySlider.addEventListener('click', unlockAudioOnGesture);
rainIntensitySlider.addEventListener('input', (e) => {
  const val = parseFloat(e.target.value);
  updateRainLayer(val);
  syncRainAudio(0.22);
  // Immediately update ripple timing when Rain Intensity changes (0 -> stops spawning, >0 -> wakes up cleanly)
  nextRippleCooldown = val <= 0.005 ? Infinity : Math.min(nextRippleCooldown, scheduleNextRippleInterval(val));
});

const driftBtn = document.getElementById('toggle-drift');
bindTouchAndClick(driftBtn, () => {
  autoDrift = !autoDrift;
  driftBtn.textContent = autoDrift ? 'On' : 'Off';
  driftBtn.classList.toggle('active', autoDrift);
});

// Resize & Render Loop
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  moteUniforms.uPixelRatio.value = renderer.getPixelRatio();
  syncResolutionUniform();
});

const clock = new THREE.Clock();
let smoothedRainIntensity = rainIntensity;
let waterChopPhase = 0.0;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.1);
  const elapsed = clock.elapsedTime;

  // Keyboard navigation: Left/Right (A/D) to pan horizon, Up/Down (W/S) to dolly & zoom
  const panDir =
    (keysPressed.has('ArrowRight') || keysPressed.has('d') ? 1 : 0) -
    (keysPressed.has('ArrowLeft') || keysPressed.has('a') ? 1 : 0);
  const zoomDir =
    (keysPressed.has('ArrowUp') || keysPressed.has('w') ? 1 : 0) -
    (keysPressed.has('ArrowDown') || keysPressed.has('s') ? 1 : 0);

  if (panDir !== 0) {
    targetLon += panDir * 44 * dt;
  } else if (autoDrift && !isDragging) {
    targetLon += 0.9 * dt; // Slow panoramic drift (~0.015 deg/frame at 60fps)
  }

  if (zoomDir !== 0) {
    targetZoom = THREE.MathUtils.clamp(targetZoom + zoomDir * 0.95 * dt, -1.0, 1.0);
  }

  // Smoothly crossfade atmosphere panorama & fog mist tint
  const mixEase = 1 - Math.exp(-5.0 * dt);
  currentSkyMix += (targetSkyMix - currentSkyMix) * mixEase;
  uniforms.uMix.value = currentSkyMix;
  fogUniforms.uAtmosphere.value = currentSkyMix;
  moteUniforms.uAtmosphere.value = currentSkyMix;

  // Update irregular organic wind gust envelope, rain-reactive water chop phase, & floating mist motes
  updateWindEnvelope(dt);
  smoothedRainIntensity += (rainIntensity - smoothedRainIntensity) * (1 - Math.exp(-5.0 * dt));
  waterChopPhase += dt * THREE.MathUtils.lerp(0.65, 2.35, THREE.MathUtils.clamp(smoothedRainIntensity, 0, 1));
  uniforms.uTime.value = elapsed;
  uniforms.uChopPhase.value = waterChopPhase;
  uniforms.uRainIntensity.value = smoothedRainIntensity;
  uniforms.uWindGust.value = windState.strength;
  moteUniforms.uTime.value = elapsed;

  const posAttr = moteGeo.attributes.position;
  for (let i = 0; i < MOTE_COUNT; i++) {
    const m = moteState[i];
    // Individual slow eddy + shared irregular gust swell
    const eddy = Math.sin(elapsed * 0.23 + m.phase) * 0.008;
    const angularVel = (windState.direction * (0.006 + windState.strength * 0.052) * m.speedScale + eddy) * dt;
    m.angle += angularVel;

    const bobY =
      m.baseY +
      Math.sin(elapsed * m.verticalFreq + m.phase) * m.verticalAmp +
      Math.cos(elapsed * 0.17 + m.phase * 1.3) * 0.28 * windState.strength;
    const radialBreath = m.radius + Math.sin(elapsed * 0.19 + m.phase) * 0.45;

    posAttr.setXYZ(i, Math.cos(m.angle) * radialBreath, bobY, Math.sin(m.angle) * radialBreath);
  }
  posAttr.needsUpdate = true;

  // Smooth cursor-reactive atmospheric glow with gentle ambient breathing
  const cursorEase = 1 - Math.exp(-3.2 * dt);
  const breathX = Math.sin(elapsed * 0.42) * 0.025;
  const breathY = Math.cos(elapsed * 0.35) * 0.02;
  sharedCursor.x += (cursorTargetX + breathX - sharedCursor.x) * cursorEase;
  sharedCursor.y += (cursorTargetY + breathY - sharedCursor.y) * cursorEase;

  // Gently drift the Stage 1B transparent fog sphere with the same irregular wind envelope
  windState.fogAngle += (0.0025 + windState.strength * 0.011 * windState.direction) * dt;
  fogSphere.rotation.y = windState.fogAngle;

  // Scroll rain texture horizontally with camera yaw for subtle 3D world-space feel
  rainTexture.offset.x = (lon / 360) * 1.5;

  const camEase = 1 - Math.exp(-5.5 * dt);
  lon += (targetLon - lon) * camEase;
  lat += (targetLat - lat) * camEase;
  currentZoom += (targetZoom - currentZoom) * camEase;

  // Smooth bounded FOV zoom so the panorama stays distortion-free
  const nextFov =
    currentZoom >= 0
      ? THREE.MathUtils.lerp(DEFAULT_FOV, MIN_FOV, currentZoom)
      : THREE.MathUtils.lerp(DEFAULT_FOV, MAX_FOV, -currentZoom);
  if (Math.abs(camera.fov - nextFov) > 0.005) {
    camera.fov = nextFov;
    camera.updateProjectionMatrix();
  }

  const phi = THREE.MathUtils.degToRad(90 - lat);
  const theta = THREE.MathUtils.degToRad(lon);

  // Advance & spawn UV refraction water ripples + fine falling rain streaks scaled by Rain Intensity
  updateWaterRipples(dt, theta);
  updateRainStreaks(dt);
  const lookX = Math.sin(phi) * Math.cos(theta);
  const lookY = Math.cos(phi);
  const lookZ = Math.sin(phi) * Math.sin(theta);

  // Bounded 2.5D camera translation + subtle horizontal dolly along the view direction
  const dollyDist = currentZoom * 4.0;
  camera.position.x = Math.cos(elapsed * 0.25) * 1.1 + Math.cos(theta) * dollyDist;
  camera.position.y = Math.sin(elapsed * 0.4) * 0.14;
  camera.position.z = Math.sin(elapsed * 0.2) * 1.1 + Math.sin(theta) * dollyDist;

  camera.lookAt(
    camera.position.x + lookX,
    camera.position.y + lookY,
    camera.position.z + lookZ
  );

  renderer.render(scene, camera);
}

animate();
