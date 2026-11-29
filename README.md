# Ambient Lake World

An interactive 360° ambient lake experience built with vanilla ES modules, Three.js, and the Web Audio API—no build step required, ready to deploy as static files.

## Features
- **360° Equirectangular Panorama Crossfade:** Smooth shader crossfade between foggy dawn and teal midday skies.
- **2.5D Depth Parallax:** Grayscale depth-map vertex displacement with seam-locked UV blending and gentle camera drift.
- **Drifting Alpha Fog Layer:** Counter-rotating inner fog shell with live opacity control.
- **Mist & Rain Video Overlay:** Muted looping `THREE.VideoTexture` with `THREE.AdditiveBlending` and yaw-synced horizontal scrolling.
- **Web Audio Soundscape:** Seamless looping Rain and Wind FLAC tracks with click-free 1.5s linear fade-in, automatic makeup gain, and soft master limiting.

## Run Locally
Serve the project folder with any static HTTP server (ES modules and Web Audio `fetch` require HTTP rather than `file://`):

```bash
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open **http://localhost:8000** in Chrome.
