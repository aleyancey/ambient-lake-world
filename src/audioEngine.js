export class AudioEngine {
  constructor(stemUrls, initialVolumes = {}) {
    this.stemUrls = stemUrls;
    this.ctx = null;
    this.compressor = null;
    this.masterGain = null;
    this.stems = {};
    this.volumes = {
      rain: 0.75,
      wind: 0.65,
      ...initialVolumes
    };
    this.isPlaying = false;
    this.loaded = false;
    this.initPromise = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();

      // Gentle master soft-limiter prevents clipping if quiet ambient loops get makeup gain
      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.setValueAtTime(-12, this.ctx.currentTime);
      this.compressor.knee.setValueAtTime(18, this.ctx.currentTime);
      this.compressor.ratio.setValueAtTime(4, this.ctx.currentTime);
      this.compressor.attack.setValueAtTime(0.01, this.ctx.currentTime);
      this.compressor.release.setValueAtTime(0.2, this.ctx.currentTime);

      this.masterGain = this.ctx.createGain();
      // Start strictly at 0.0 so starting buffer loops never clicks or pops
      this.masterGain.gain.setValueAtTime(0.0, this.ctx.currentTime);

      this.compressor.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);
    }
  }

  // Compute safe makeup gain for very quiet ambient recordings (never attenuates normal files)
  computeMakeupGain(audioBuffer) {
    let sumSq = 0;
    let peak = 0;
    let totalSamples = 0;

    for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      // Stride by 8 samples for fast loudness estimation across the whole loop
      for (let i = 0; i < data.length; i += 8) {
        const s = Math.abs(data[i]);
        if (s > peak) peak = s;
        sumSq += s * s;
        totalSamples++;
      }
    }

    const rms = Math.sqrt(sumSq / Math.max(1, totalSamples));
    if (rms < 1e-6 || peak < 1e-6) return 1.0;

    // Aim for a comfortable ambient bed around -26 dBFS RMS (0.05), keeping peaks safe
    const targetRms = 0.05;
    if (rms >= targetRms || peak >= 0.85) return 1.0;

    const rmsBoost = targetRms / rms;
    const peakCeilingBoost = 1.4 / peak;
    return Math.max(1.0, Math.min(rmsBoost, peakCeilingBoost, 35.0));
  }

  async init() {
    if (this.loaded) return;
    if (this.initPromise) return this.initPromise;

    this.ensureContext();

    this.initPromise = Promise.all(
      Object.entries(this.stemUrls).map(async ([name, urls]) => {
        const gainNode = this.ctx.createGain();
        const makeupNode = this.ctx.createGain();
        gainNode.gain.setValueAtTime(this.volumes[name] ?? 0.5, this.ctx.currentTime);
        makeupNode.gain.setValueAtTime(1.0, this.ctx.currentTime);

        makeupNode.connect(gainNode);
        gainNode.connect(this.compressor);
        this.stems[name] = { gainNode, makeupNode, source: null };

        const candidates = Array.isArray(urls) ? urls : [urls];
        let loadedBuffer = null;

        for (const url of candidates) {
          try {
            const res = await fetch(url);
            if (!res.ok) continue;
            const arrayBuffer = await res.arrayBuffer();
            loadedBuffer = await this.ctx.decodeAudioData(arrayBuffer);
            break;
          } catch (err) {
            console.warn(`Could not decode audio candidate "${url}" for stem "${name}":`, err);
          }
        }

        if (loadedBuffer) {
          const makeup = this.computeMakeupGain(loadedBuffer);
          makeupNode.gain.setValueAtTime(makeup, this.ctx.currentTime);

          const source = this.ctx.createBufferSource();
          source.buffer = loadedBuffer;
          source.loop = true;
          source.connect(makeupNode);
          source.start(0);
          this.stems[name].source = source;
          console.info(`Loaded audio stem "${name}" (${loadedBuffer.duration.toFixed(1)}s, makeup ${makeup.toFixed(1)}x).`);
        } else {
          console.info(`Audio stem "${name}" skipped until ${candidates[0]} is added.`);
        }
      })
    ).then(() => {
      this.loaded = true;
    });

    return this.initPromise;
  }

  getLoadedStems() {
    return Object.entries(this.stems)
      .filter(([, stem]) => Boolean(stem.source))
      .map(([name]) => name);
  }

  async toggle() {
    // Create & unlock AudioContext synchronously within the click gesture
    this.ensureContext();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    if (!this.loaded) {
      await this.init();
    }

    this.isPlaying = !this.isPlaying;
    const now = this.ctx.currentTime;
    const gain = this.masterGain.gain;

    // Anchor the current gain before ramping to guarantee zero click/pop
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);

    if (this.isPlaying) {
      gain.linearRampToValueAtTime(1.0, now + 1.5);
    } else {
      gain.linearRampToValueAtTime(0.0, now + 0.35);
    }

    return this.isPlaying;
  }

  setStemVolume(name, value, rampSeconds = 0.15) {
    this.volumes[name] = value;
    const stem = this.stems[name];
    if (stem && this.ctx) {
      const now = this.ctx.currentTime;
      const gain = stem.gainNode.gain;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(value, now + rampSeconds);
    }
  }
}
