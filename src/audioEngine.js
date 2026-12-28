export class AudioEngine {
  constructor(stemUrls, initialVolumes = {}, options = {}) {
    this.stemUrls = stemUrls;
    this.ctx = null;
    this.masterGain = null;
    this.stems = {};
    this.volumes = {
      rain: 0.75,
      ...initialVolumes
    };
    this.filterFrequencies = {
      ...(options.initialFilterFrequencies || {})
    };
    this.isPlaying = false;
    this.loaded = false;
    this.initPromise = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();

      this.ctx.addEventListener('statechange', () => {
        console.log(`[AudioEngine] AudioContext state -> ${this.ctx.state}`);
        if (this.ctx.state === 'running' && this.loaded && !this.isPlaying) {
          this.fadeInMaster(0.65);
        }
      });

      this.masterGain = this.ctx.createGain();
      // Start at 0.0 so buffer loop startup is click-free, then ramp smoothly to 1.0 on unlock
      this.masterGain.gain.setValueAtTime(0.0, this.ctx.currentTime);
      this.masterGain.connect(this.ctx.destination);

      console.log(`[AudioEngine] Created AudioContext (initial state: ${this.ctx.state})`);
    }
  }

  fadeInMaster(fadeInSeconds = 0.65) {
    if (!this.ctx || !this.masterGain) return;
    this.isPlaying = true;
    const now = this.ctx.currentTime;
    const gain = this.masterGain.gain;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(1.0, now + fadeInSeconds);

    const rain = this.stems.rain;
    console.log(
      `[AudioEngine] Master active (state=${this.ctx.state}, masterGain->1.0, rainGain=${(this.volumes.rain ?? 0).toFixed(3)}, filter=${Math.round(this.filterFrequencies.rain ?? 20000)} Hz, sourceStarted=${Boolean(rain?.source)})`
    );
  }

  // Compute safe makeup gain for very quiet ambient recordings (never attenuates normal files)
  computeMakeupGain(audioBuffer) {
    let sumSq = 0;
    let peak = 0;
    let totalSamples = 0;

    for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < data.length; i += 8) {
        const s = Math.abs(data[i]);
        if (s > peak) peak = s;
        sumSq += s * s;
        totalSamples++;
      }
    }

    const rms = Math.sqrt(sumSq / Math.max(1, totalSamples));
    if (rms < 1e-6 || peak < 1e-6) return 1.0;

    // Aim for a comfortable ambient bed around -26 dBFS RMS (0.05), keeping peaks below 0.95
    const targetRms = 0.05;
    if (rms >= targetRms || peak >= 0.85) return 1.0;

    const rmsBoost = targetRms / rms;
    const peakCeilingBoost = 0.95 / peak;
    return Math.max(1.0, Math.min(rmsBoost, peakCeilingBoost, 25.0));
  }

  async init() {
    if (this.loaded) return;
    if (this.initPromise) return this.initPromise;

    this.ensureContext();

    this.initPromise = Promise.all(
      Object.entries(this.stemUrls).map(async ([name, urls]) => {
        const now = this.ctx.currentTime;

        // Clean chain: source -> makeupNode -> BiquadFilterNode -> gainNode -> masterGain -> destination
        const makeupNode = this.ctx.createGain();
        const filterNode = this.ctx.createBiquadFilter();
        const gainNode = this.ctx.createGain();

        makeupNode.gain.setValueAtTime(1.0, now);
        filterNode.type = 'lowpass';
        filterNode.Q.setValueAtTime(0.7, now);
        filterNode.frequency.setValueAtTime(this.filterFrequencies[name] ?? 20000, now);
        gainNode.gain.setValueAtTime(this.volumes[name] ?? 0.5, now);

        makeupNode.connect(filterNode);
        filterNode.connect(gainNode);
        gainNode.connect(this.masterGain);

        this.stems[name] = {
          makeupNode,
          filterNode,
          gainNode,
          source: null,
          loaded: false
        };

        const candidates = Array.isArray(urls) ? urls : [urls];
        let loadedBuffer = null;
        let loadedUrl = null;

        for (const url of candidates) {
          try {
            const res = await fetch(url);
            if (!res.ok) {
              console.warn(`[AudioEngine] HTTP ${res.status} fetching "${url}" for stem "${name}"`);
              continue;
            }
            const arrayBuffer = await res.arrayBuffer();
            loadedBuffer = await this.ctx.decodeAudioData(arrayBuffer);
            loadedUrl = url;
            break;
          } catch (err) {
            console.error(`[AudioEngine] Failed to load/decode "${url}" for stem "${name}":`, err);
          }
        }

        if (loadedBuffer) {
          const t = this.ctx.currentTime;
          const makeup = this.computeMakeupGain(loadedBuffer);
          makeupNode.gain.setValueAtTime(makeup, t);
          // Re-apply latest target volume & filter cutoff in case slider moved while decoding
          gainNode.gain.setValueAtTime(this.volumes[name] ?? 0.5, t);
          filterNode.frequency.setValueAtTime(this.filterFrequencies[name] ?? 20000, t);

          const source = this.ctx.createBufferSource();
          source.buffer = loadedBuffer;
          source.loop = true;
          source.connect(makeupNode);
          source.start(0);

          this.stems[name].source = source;
          this.stems[name].loaded = true;

          console.log(
            `[AudioEngine] Decoded & started "${name}" from ${loadedUrl} (${loadedBuffer.duration.toFixed(1)}s, ${loadedBuffer.numberOfChannels}ch ${loadedBuffer.sampleRate}Hz, makeup=${makeup.toFixed(2)}x, gain=${(this.volumes[name] ?? 0).toFixed(3)}, filter=${Math.round(this.filterFrequencies[name] ?? 20000)} Hz)`
          );
        }
      })
    ).then(() => {
      this.loaded = true;
    });

    return this.initPromise;
  }

  getLoadedStems() {
    return Object.entries(this.stems)
      .filter(([, stem]) => Boolean(stem.loaded || stem.source))
      .map(([name]) => name);
  }

  async unlock(fadeInSeconds = 0.65) {
    // Always create & attempt resume synchronously inside every user gesture until truly running
    this.ensureContext();
    if (this.ctx.state !== 'running') {
      try {
        await this.ctx.resume();
      } catch (err) {
        console.warn('[AudioEngine] AudioContext.resume() waiting for gesture:', err);
      }
    }

    if (!this.loaded) {
      await this.init();
    }

    if (this.ctx.state === 'running' && this.loaded) {
      if (!this.isPlaying) {
        this.fadeInMaster(fadeInSeconds);
      }
      return true;
    }

    return false;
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

  setStemFilterFrequency(name, freqHz, rampSeconds = 0.22) {
    const clamped = Math.max(40, Math.min(20000, freqHz));
    this.filterFrequencies[name] = clamped;
    const stem = this.stems[name];
    if (stem?.filterNode && this.ctx) {
      const now = this.ctx.currentTime;
      const freq = stem.filterNode.frequency;
      freq.cancelScheduledValues(now);
      freq.setValueAtTime(Math.max(40, freq.value), now);
      freq.exponentialRampToValueAtTime(clamped, now + rampSeconds);
    }
  }
}
