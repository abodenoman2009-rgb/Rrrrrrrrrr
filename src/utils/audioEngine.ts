export class RobotAudioEngine {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private dataArray: Uint8Array<ArrayBuffer> | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private scheduledSources: Set<AudioBufferSourceNode> = new Set();
  private nextStartTime = 0;
  private rafId = 0;
  private isPlayingFlag = false;
  private onSpeakingChange?: (speaking: boolean) => void;
  private mouthLevelRef: { current: number };

  constructor(
    mouthLevelRef: { current: number },
    onSpeakingChange?: (speaking: boolean) => void,
  ) {
    this.mouthLevelRef = mouthLevelRef;
    this.onSpeakingChange = onSpeakingChange;
  }

  private ensureContext(sampleRate = 24000): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      try {
        this.ctx = new AudioCtx({ sampleRate });
      } catch {
        this.ctx = new AudioCtx();
      }
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.45;
      this.analyser.connect(this.ctx.destination);
      const buf = new ArrayBuffer(this.analyser.frequencyBinCount);
      this.dataArray = new Uint8Array(buf);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private startLipSyncMeter() {
    cancelAnimationFrame(this.rafId);
    const update = () => {
      if (!this.isPlayingFlag || !this.analyser || !this.dataArray) {
        this.mouthLevelRef.current = 0;
        return;
      }
      this.analyser.getByteTimeDomainData(this.dataArray);
      let sum = 0;
      for (let i = 0; i < this.dataArray.length; i++) {
        const v = (this.dataArray[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / this.dataArray.length);
      this.mouthLevelRef.current = Math.min(1, rms * 4.5);
      this.rafId = requestAnimationFrame(update);
    };
    this.rafId = requestAnimationFrame(update);
  }

  private setSpeaking(active: boolean) {
    if (this.isPlayingFlag === active) return;
    this.isPlayingFlag = active;
    this.onSpeakingChange?.(active);
    if (active) {
      this.startLipSyncMeter();
    } else {
      cancelAnimationFrame(this.rafId);
      this.mouthLevelRef.current = 0;
    }
  }

  public stop() {
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        // Ignore already stopped
      }
      this.currentSource = null;
    }
    for (const src of this.scheduledSources) {
      try {
        src.stop();
      } catch {
        // Ignore already stopped
      }
    }
    this.scheduledSources.clear();
    this.nextStartTime = 0;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    this.setSpeaking(false);
  }

  public dispose() {
    this.stop();
    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.analyser = null;
    this.dataArray = null;
  }

  public async playWavBase64(
    base64Wav: string,
    options?: { rate?: number; pitch?: number },
  ): Promise<void> {
    this.stop();
    const ctx = this.ensureContext(24000);
    const binary = atob(base64Wav);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    const audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    if (options?.rate) {
      source.playbackRate.value = Math.max(0.65, Math.min(1.6, options.rate));
    }
    if (options?.pitch && options.pitch !== 1) {
      // Subtle detune cents (-400..+400) for fine user pitch control
      const semitones = Math.log2(Math.max(0.7, Math.min(1.5, options.pitch))) * 12;
      source.detune.value = semitones * 45;
    }

    source.connect(this.analyser!);
    this.currentSource = source;
    this.setSpeaking(true);

    return new Promise((resolve) => {
      source.onended = () => {
        if (this.currentSource === source) {
          this.currentSource = null;
          this.setSpeaking(false);
        }
        resolve();
      };
      source.start(0);
    });
  }

  public enqueuePcm24k(base64Pcm: string, rate = 1.0) {
    const ctx = this.ensureContext(24000);
    const binary = atob(base64Pcm);
    const byteLen = binary.length;
    const bytes = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const int16 = new Int16Array(bytes.buffer);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768;
    }

    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = Math.max(0.75, Math.min(1.45, rate));
    source.connect(this.analyser!);

    const now = ctx.currentTime;
    if (this.nextStartTime < now + 0.02) {
      this.nextStartTime = now + 0.03;
    }
    const startAt = this.nextStartTime;
    this.nextStartTime += buffer.duration / source.playbackRate.value;

    this.scheduledSources.add(source);
    this.setSpeaking(true);

    source.onended = () => {
      this.scheduledSources.delete(source);
      if (this.scheduledSources.size === 0 && !this.currentSource) {
        this.setSpeaking(false);
      }
    };

    source.start(startAt);
  }

  public speakBrowserFallback(
    text: string,
    lang: string,
    rate = 1.0,
    pitch = 1.1,
  ): Promise<void> {
    this.stop();
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang;
      utter.rate = Math.max(0.6, Math.min(1.8, rate));
      utter.pitch = Math.max(0.6, Math.min(1.8, pitch));

      let simTimer = 0;
      utter.onstart = () => {
        this.setSpeaking(true);
        simTimer = window.setInterval(() => {
          this.mouthLevelRef.current = 0.25 + Math.random() * 0.55;
        }, 70);
      };
      const done = () => {
        clearInterval(simTimer);
        this.setSpeaking(false);
        resolve();
      };
      utter.onend = done;
      utter.onerror = done;
      window.speechSynthesis.speak(utter);
    });
  }
}
