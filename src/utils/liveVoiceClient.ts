import type { DialectCode, SpeechTone, VoicePresetId } from '../shared/types.ts';
import type { RobotAudioEngine } from './audioEngine.ts';

export interface LiveSessionCallbacks {
  onReady?: () => void;
  onInputTranscript?: (text: string) => void;
  onOutputTranscript?: (text: string) => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  onError?: (err: string) => void;
  onClose?: () => void;
}

function floatTo16BitPcmBase64(float32: Float32Array): string {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class LiveVoiceClient {
  private ws: WebSocket | null = null;
  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private audioEngine: RobotAudioEngine;
  private speechRate = 1.0;

  constructor(audioEngine: RobotAudioEngine) {
    this.audioEngine = audioEngine;
  }

  public async connect(
    params: {
      voicePreset: VoicePresetId;
      dialectCode: DialectCode;
      speechTone: SpeechTone;
      languageCode: string;
      speechRate: number;
    },
    callbacks: LiveSessionCallbacks,
  ) {
    this.disconnect();
    this.speechRate = params.speechRate;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams({
      voice: params.voicePreset,
      dialect: params.dialectCode,
      tone: params.speechTone,
      lang: params.languageCode,
    });

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.micStream = stream;

    const ws = new WebSocket(`${proto}//${window.location.host}/ws/live?${qs.toString()}`);
    this.ws = ws;

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string) as {
          ready?: boolean;
          audio?: string;
          inputTranscript?: string;
          outputTranscript?: string;
          interrupted?: boolean;
          turnComplete?: boolean;
          error?: string;
          closed?: boolean;
        };

        if (msg.ready) callbacks.onReady?.();
        if (msg.inputTranscript) callbacks.onInputTranscript?.(msg.inputTranscript);
        if (msg.outputTranscript) callbacks.onOutputTranscript?.(msg.outputTranscript);
        if (msg.audio) {
          this.audioEngine.enqueuePcm24k(msg.audio, this.speechRate);
        }
        if (msg.interrupted) {
          this.audioEngine.stop();
          callbacks.onInterrupted?.();
        }
        if (msg.turnComplete) callbacks.onTurnComplete?.();
        if (msg.error) callbacks.onError?.(msg.error);
        if (msg.closed) {
          this.disconnect();
          callbacks.onClose?.();
        }
      } catch {
        // Ignore malformed message
      }
    };

    ws.onerror = () => {
      callbacks.onError?.('Live voice WebSocket error.');
    };

    ws.onclose = () => {
      callbacks.onClose?.();
    };

    ws.onopen = () => {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const micCtx = new AudioCtx({ sampleRate: 16000 });
      this.micCtx = micCtx;
      const source = micCtx.createMediaStreamSource(stream);
      this.sourceNode = source;
      const processor = micCtx.createScriptProcessor(4096, 1, 1);
      this.processor = processor;

      processor.onaudioprocess = (e) => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const pcmBase64 = floatTo16BitPcmBase64(e.inputBuffer.getChannelData(0));
        this.ws.send(JSON.stringify({ audio: pcmBase64 }));
      };

      source.connect(processor);
      processor.connect(micCtx.destination);
    };
  }

  public disconnect() {
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.micCtx && this.micCtx.state !== 'closed') {
      void this.micCtx.close();
      this.micCtx = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }
}
