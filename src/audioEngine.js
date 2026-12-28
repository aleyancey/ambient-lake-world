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
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this.isPlaying = false;
    this.userMuted = false;
    this.loaded = false;
    this.isLoading = false;
    this.silentBufferUnlocked = false;
    this.initPromise = null;
  }

  getState() {
    const contextState = this.ctx ? this.ctx.state : 'uninitialized';
    const isRunning = contextState === 'running';
    const isActive = Boolean(isRunning && this.isPlaying && !this.userMuted);
    return {
      contextState,
      isRunning,
      isPlaying: this.isPlaying,
      userMuted: this.userMuted,
      loaded: this.loaded,
      isLoading: this.isLoading,
      isActive
    };
  }

  notifyStateChange() {
    if (this.onStateChange) {
      this.onStateChange(this.getState());
    }
  }

  ensureContext() {
    if (!this.ctx) {
      // Allow Web Audio playback even when iOS hardware Silent switch is toggled (Safari 16.4+)
      try {
        if (typeof navigator !== 'undefined' && 'audioSession' in navigator && navigator.audioSession) {
          navigator.audioSession.type = 'playback';
        }
      } catch {
        // Ignore on browsers that don't support setting audioSession.type
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();

      this.ctx.addEventListener('statechange', () => {
        console.log(`[AudioEngine] AudioContext state -> ${this.ctx.state}`);
        if (this.ctx.state === 'running' && this.loaded && !this.isPlaying && !this.userMuted) {
          this.fadeInMaster(0.65);
        } else if (this.ctx.state !== 'running' && this.isPlaying) {
          this.isPlaying = false;
        }
        this.notifyStateChange();
      });

      this.masterGain = this.ctx.createGain();
      // Start at 0.0 so buffer loop startup is click-free, then ramp smoothly to 1.0 on unlock
      this.masterGain.gain.setValueAtTime(0.0, this.ctx.currentTime);
      this.masterGain.connect(this.ctx.destination);

      console.log(`[AudioEngine] Created AudioContext (initial state: ${this.ctx.state})`);
    }
  }

  /**
   * Plays a 1-sample silent buffer synchronously inside a user gesture to satisfy
   * iOS Safari's Web Audio hardware unlock requirement.
   */
  playSilentUnlockBuffer() {
    if (!this.ctx || this.silentBufferUnlocked) return;
    try {
      const sampleRate = this.ctx.sampleRate || 22050;
      const silentBuffer = this.ctx.createBuffer(1, 1, sampleRate);
      const source = this.ctx.createBufferSource();
      source.buffer = silentBuffer;
      source.connect(this.ctx.destination);
      source.onended = () => {
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors
        }
        if (this.ctx && this.ctx.state === 'running') {
          this.silentBufferUnlocked = true;
        }
      };
      source.start(0);
    } catch (err) {
      console.warn('[AudioEngine] 1-sample silent buffer unlock failed:', err);
    }
  }

  /**
   * Synchronously creates/resumes the AudioContext and triggers the iOS 1-sample silent
   * buffer unlock. Must be called directly inside a user gesture (touchend / click)
   * before any async/await, fetch(), or setTimeout calls.
   */
  unlockSync() {
    this.ensureContext();
    this.playSilentUnlockBuffer();

    let resumePromise = null;
    if (this.ctx.state !== 'running') {
      try {
        resumePromise = this.ctx.resume();
      } catch (err) {
        console.warn('[AudioEngine] AudioContext.resume() threw synchronously:', err);
      }
    }
    return resumePromise;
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
    this.notifyStateChange();
  }

  fadeOutMaster(fadeOutSeconds = 0.25) {
    if (!this.ctx || !this.masterGain) return;
    this.isPlaying = false;
    const now = this.ctx.currentTime;
    const gain = this.masterGain.gain;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(0.0, now + fadeOutSeconds);
    this.notifyStateChange();
  }

  // Wrapper supporting both Promise-returning and callback-only decodeAudioData (WebKit/Safari safe)
  decodeAudio(arrayBuffer) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onSuccess = (decoded) => {
        if (!settled) {
          settled = true;
          resolve(decoded);
        }
      };
      const onError = (err) => {
        if (!settled) {
          settled = true;
          reject(err || new Error('decodeAudioData failed'));
        }
      };
      try {
        const maybePromise = this.ctx.decodeAudioData(arrayBuffer, onSuccess, onError);
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(onSuccess, onError);
        }
      } catch (err) {
        onError(err);
      }
    });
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
    this.isLoading = true;
    this.notifyStateChange();

    this.initPromise = Promise.all(
      Object.entries(this.stemUrls).map(async ([name, urls]) => {
        let stem = this.stems[name];
        if (!stem) {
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

          stem = {
            makeupNode,
            filterNode,
            gainNode,
            source: null,
            loaded: false
          };
          this.stems[name] = stem;
        }

        if (stem.loaded) return;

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
            loadedBuffer = await this.decodeAudio(arrayBuffer);
            loadedUrl = url;
            break;
          } catch (err) {
            console.warn(`[AudioEngine] Failed to load/decode "${url}" for stem "${name}":`, err);
          }
        }

        if (loadedBuffer) {
          const t = this.ctx.currentTime;
          const makeup = this.computeMakeupGain(loadedBuffer);
          stem.makeupNode.gain.setValueAtTime(makeup, t);
          // Re-apply latest target volume & filter cutoff in case slider moved while decoding
          stem.gainNode.gain.setValueAtTime(this.volumes[name] ?? 0.5, t);
          stem.filterNode.frequency.setValueAtTime(this.filterFrequencies[name] ?? 20000, t);

          const source = this.ctx.createBufferSource();
          source.buffer = loadedBuffer;
          source.loop = true;
          source.connect(stem.makeupNode);
          source.start(0);

          stem.source = source;
          stem.loaded = true;

          console.log(
            `[AudioEngine] Decoded & started "${name}" from ${loadedUrl} (${loadedBuffer.duration.toFixed(1)}s, ${loadedBuffer.numberOfChannels}ch ${loadedBuffer.sampleRate}Hz, makeup=${makeup.toFixed(2)}x, gain=${(this.volumes[name] ?? 0).toFixed(3)}, filter=${Math.round(this.filterFrequencies[name] ?? 20000)} Hz)`
          );
        }
      })
    ).finally(() => {
      this.isLoading = false;
      if (this.getLoadedStems().length > 0) {
        this.loaded = true;
      } else {
        // Allow retry on next user gesture if fetch/decode failed transiently
        this.initPromise = null;
      }
      this.notifyStateChange();
    });

    return this.initPromise;
  }

  getLoadedStems() {
    return Object.entries(this.stems)
      .filter(([, stem]) => Boolean(stem.loaded || stem.source))
      .map(([name]) => name);
  }

  async unlock(fadeInSeconds = 0.65) {
    // Run AudioContext creation, 1-sample silent unlock, and resume() synchronously
    // inside the direct user gesture before any await or fetch().
    const resumePromise = this.unlockSync();
    const loadPromise = this.loaded ? null : this.init();

    if (resumePromise) {
      try {
        await resumePromise;
      } catch (err) {
        console.warn('[AudioEngine] AudioContext.resume() waiting for gesture:', err);
      }
    }

    if (loadPromise) {
      await loadPromise;
    }

    if (this.ctx.state === 'running' && this.loaded) {
      if (!this.userMuted && !this.isPlaying) {
        this.fadeInMaster(fadeInSeconds);
      } else {
        this.notifyStateChange();
      }
      return !this.userMuted;
    }

    this.notifyStateChange();
    return false;
  }

  async toggle(fadeInSeconds = 0.45, fadeOutSeconds = 0.25) {
    // Always perform synchronous unlock inside the gesture before any await/fetch
    const resumePromise = this.unlockSync();

    if (this.ctx.state === 'running' && this.isPlaying && !this.userMuted) {
      this.userMuted = true;
      this.fadeOutMaster(fadeOutSeconds);
      return false;
    }

    this.userMuted = false;
    const loadPromise = this.loaded ? null : this.init();
    this.notifyStateChange();

    if (resumePromise) {
      try {
        await resumePromise;
      } catch (err) {
        console.warn('[AudioEngine] AudioContext.resume() waiting for gesture:', err);
      }
    }

    if (loadPromise) {
      await loadPromise;
    }

    if (this.ctx.state === 'running' && this.loaded && !this.userMuted) {
      if (!this.isPlaying) {
        this.fadeInMaster(fadeInSeconds);
      }
      return true;
    }

    this.notifyStateChange();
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
