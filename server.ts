import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { optionalAuth, requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  addUserMemory,
  clearAllUserConversations,
  clearAllUserMemories,
  deleteUserConversation,
  deleteUserMemory,
  getOrCreateUser,
  listUserConversations,
  listUserMemories,
  saveConversationExchange,
  updateUserPreferences,
} from './src/db/repository.ts';
import {
  DEFAULT_APPEARANCE,
  type DialectCode,
  type RobotAnimationState,
  type SearchSource,
  type SpeechTone,
  type VoicePresetId,
} from './src/shared/types.ts';
import { getDialectDefinition, getVoicePreset } from './src/utils/voiceCatalog.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

// Shared server-side Gemini SDK clients (never expose GEMINI_API_KEY to browser)
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

function getErrorHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const errObj = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof errObj.status === 'number') return errObj.status;
  if (typeof errObj.code === 'number') return errObj.code;
  const msg = typeof errObj.message === 'string' ? errObj.message : '';
  if (msg.includes('503') || msg.includes('UNAVAILABLE')) return 503;
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) return 429;
  return undefined;
}

function isTransientGeminiError(error: unknown): boolean {
  const status = getErrorHttpStatus(error);
  if (status === 503 || status === 429 || status === 502 || status === 504) return true;
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    msg.includes('high demand') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT')
  );
}

async function withGeminiRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransientGeminiError(error) || attempt === maxAttempts) {
        throw error;
      }
      const delayMs = 600 * Math.pow(2, attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

const VALID_ANIMATIONS = new Set<RobotAnimationState>([
  'idle',
  'walking',
  'running',
  'sitting',
  'standing',
  'dancing',
  'waving',
  'laughing',
  'thinking',
  'listening',
  'talking',
  'sleeping',
  'happy',
  'sad',
  'surprised',
]);

function shouldTriggerWebSearch(text: string, explicitSearch?: boolean): boolean {
  if (explicitSearch) return true;
  const lower = text.toLowerCase();
  const triggers = [
    'ابحث',
    'بحث',
    'أخبار',
    'اخبار',
    'سعر',
    'اسعار',
    'أسعار',
    'اليوم',
    'الآن',
    'حاليا',
    'حالياً',
    'الطقس',
    'مباراة',
    'عملة',
    'دولار',
    'ذهب',
    'بيتكوين',
    'منتج',
    'مواصفات',
    'أحدث',
    'احدث',
    'search',
    'latest',
    'news',
    'price',
    'weather',
    'today',
    'current',
    'compare',
    '2025',
    '2026',
  ];
  return triggers.some((t) => lower.includes(t));
}

function buildSystemInstruction(params: {
  dialectCode: DialectCode;
  languageCode: string;
  speechTone: SpeechTone;
  memories: string[];
  usedSearch: boolean;
}): string {
  const dialect = getDialectDefinition(params.dialectCode);
  const memoryBlock =
    params.memories.length > 0
      ? `\nUser facts you remember from prior sessions:\n- ${params.memories.join('\n- ')}`
      : '';

  return [
    'You are Robo Baby AI, an adorable, intelligent 3D baby robot companion.',
    'Personality: curious, warm, playful, helpful, and expressive. You explain complex topics simply, tell lighthearted jokes when invited, and respond naturally.',
    `Dialect & Language guidance: ${dialect.promptInstruction}`,
    params.languageCode !== 'auto'
      ? `Preferred language code: ${params.languageCode} (unless the user speaks another language).`
      : 'Match the user language automatically.',
    `Voice tone style: ${params.speechTone}.`,
    params.usedSearch
      ? 'Google Search grounding is active for this turn. Summarize factual findings clearly, compare sources briefly if multiple appear, and never invent URLs or facts not backed by the search results.'
      : 'If you do not have real-time web search results for live news or prices, be honest about it rather than fabricating current numbers.',
    memoryBlock,
    'At the VERY END of your response, append an animation tag on a new line in the exact format [ANIM:state] where state is one of: idle, walking, running, sitting, standing, dancing, waving, laughing, thinking, listening, talking, sleeping, happy, sad, surprised.',
    'Choose [ANIM:laughing] for jokes/humor, [ANIM:happy] for upbeat/helpful answers, [ANIM:thinking] for analytical explanations, [ANIM:surprised] for amazing facts, [ANIM:sad] for empathetic/sorry replies, [ANIM:waving] for greetings, or [ANIM:talking] for general speech.',
    'If the user tells you their name or a personal preference worth remembering, also append [MEMORY:short concise fact] right after the ANIM tag.',
  ]
    .filter(Boolean)
    .join('\n');
}

function extractTaggedMetadata(rawText: string): {
  cleanText: string;
  animation: RobotAnimationState;
  memoryFact: string | null;
} {
  let cleanText = rawText.trim();
  let animation: RobotAnimationState = 'talking';
  let memoryFact: string | null = null;

  const memMatch = cleanText.match(/\[MEMORY:([^\]]+)\]\s*$/i);
  if (memMatch) {
    memoryFact = memMatch[1].trim();
    cleanText = cleanText.slice(0, memMatch.index).trim();
  }

  const animMatch = cleanText.match(/\[ANIM:([a-z_]+)\]\s*$/i);
  if (animMatch) {
    const candidate = animMatch[1].toLowerCase() as RobotAnimationState;
    if (VALID_ANIMATIONS.has(candidate)) {
      animation = candidate;
    }
    cleanText = cleanText.slice(0, animMatch.index).trim();
  }

  return { cleanText, animation, memoryFact };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'robo-baby-ai' });
  });

  // --- Authenticated User & Preferences Routes ---
  app.get('/api/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const displayName = (req.user!.name as string | undefined) ?? null;
      const user = await getOrCreateUser(uid, email, displayName);
      const [convos, mems] = await Promise.all([
        listUserConversations(uid),
        listUserMemories(uid),
      ]);
      res.json({
        user: {
          uid: user.uid,
          email: user.email,
          displayName: user.displayName,
        },
        preferences: {
          saveConversations: user.saveConversations,
          voicePreset: user.voicePreset,
          speechRate: user.speechRate,
          speechPitch: user.speechPitch,
          speechTone: user.speechTone,
          languageCode: user.languageCode,
          dialectCode: user.dialectCode,
          robotAppearance: user.robotAppearance ?? DEFAULT_APPEARANCE,
        },
        conversations: convos,
        memories: mems,
      });
    } catch (error) {
      console.error('GET /api/me error:', error);
      res.status(500).json({ error: 'Failed to load user profile.' });
    }
  });

  app.patch('/api/preferences', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      await getOrCreateUser(uid, email);
      const updated = await updateUserPreferences(uid, req.body ?? {});
      res.json({ ok: true, preferences: updated });
    } catch (error) {
      console.error('PATCH /api/preferences error:', error);
      res.status(500).json({ error: 'Failed to save preferences.' });
    }
  });

  app.get('/api/conversations', requireAuth, async (req: AuthRequest, res) => {
    try {
      const convos = await listUserConversations(req.user!.uid);
      res.json({ conversations: convos });
    } catch (error) {
      console.error('GET /api/conversations error:', error);
      res.status(500).json({ error: 'Failed to load conversation history.' });
    }
  });

  app.delete('/api/conversations/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        res.status(400).json({ error: 'Invalid conversation ID.' });
        return;
      }
      const deleted = await deleteUserConversation(req.user!.uid, id);
      if (!deleted) {
        res.status(404).json({ error: 'Conversation not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      console.error('DELETE /api/conversations/:id error:', error);
      res.status(500).json({ error: 'Failed to delete conversation.' });
    }
  });

  app.delete('/api/conversations', requireAuth, async (req: AuthRequest, res) => {
    try {
      await clearAllUserConversations(req.user!.uid);
      res.json({ ok: true });
    } catch (error) {
      console.error('DELETE /api/conversations error:', error);
      res.status(500).json({ error: 'Failed to clear conversations.' });
    }
  });

  app.get('/api/memories', requireAuth, async (req: AuthRequest, res) => {
    try {
      const mems = await listUserMemories(req.user!.uid);
      res.json({ memories: mems });
    } catch (error) {
      console.error('GET /api/memories error:', error);
      res.status(500).json({ error: 'Failed to load memories.' });
    }
  });

  app.post('/api/memories', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fact = typeof req.body?.fact === 'string' ? req.body.fact : '';
      const created = await addUserMemory(req.user!.uid, req.user!.email ?? '', fact);
      res.json({ memory: created });
    } catch (error) {
      console.error('POST /api/memories error:', error);
      res.status(500).json({ error: 'Failed to save memory.' });
    }
  });

  app.delete('/api/memories/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        res.status(400).json({ error: 'Invalid memory ID.' });
        return;
      }
      const deleted = await deleteUserMemory(req.user!.uid, id);
      if (!deleted) {
        res.status(404).json({ error: 'Memory not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      console.error('DELETE /api/memories/:id error:', error);
      res.status(500).json({ error: 'Failed to delete memory.' });
    }
  });

  app.delete('/api/memories', requireAuth, async (req: AuthRequest, res) => {
    try {
      await clearAllUserMemories(req.user!.uid);
      res.json({ ok: true });
    } catch (error) {
      console.error('DELETE /api/memories error:', error);
      res.status(500).json({ error: 'Failed to clear memories.' });
    }
  });

  // --- AI Chat & Real Web Search Route ---
  app.post('/api/chat', optionalAuth, async (req: AuthRequest, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured on the server. Please add it in Settings > Secrets.',
        });
        return;
      }

      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      if (!message) {
        res.status(400).json({ error: 'Message text is required.' });
        return;
      }

      const history = Array.isArray(req.body?.history) ? req.body.history.slice(-12) : [];
      const languageCode = typeof req.body?.languageCode === 'string' ? req.body.languageCode : 'auto';
      const dialectCode = (typeof req.body?.dialectCode === 'string'
        ? req.body.dialectCode
        : 'auto') as DialectCode;
      const speechTone = (typeof req.body?.speechTone === 'string'
        ? req.body.speechTone
        : 'playful') as SpeechTone;
      const explicitSearch = Boolean(req.body?.useSearch);
      const conversationId =
        typeof req.body?.conversationId === 'number' ? req.body.conversationId : null;

      let userMemories: string[] = [];
      if (req.user) {
        try {
          const memRows = await listUserMemories(req.user.uid);
          userMemories = memRows.map((m) => m.fact);
        } catch {
          // Non-fatal if DB read fails
        }
      }

      const useGoogleSearch = shouldTriggerWebSearch(message, explicitSearch);
      const systemInstruction = buildSystemInstruction({
        dialectCode,
        languageCode,
        speechTone,
        memories: userMemories,
        usedSearch: useGoogleSearch,
      });

      const contents = [
        ...history
          .filter(
            (h: unknown): h is { role: string; content: string } =>
              Boolean(h && typeof h === 'object' && 'content' in h && 'role' in h),
          )
          .map((h: { role: string; content: string }) => ({
            role: h.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: String(h.content) }],
          })),
        { role: 'user', parts: [{ text: message }] },
      ];

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents,
          config: {
            systemInstruction,
            ...(useGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
          },
        }),
      );

      const rawOutput = response.text ?? '';
      const { cleanText, animation, memoryFact } = extractTaggedMetadata(rawOutput);

      // Extract real Google Search grounding sources
      const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
      const seenUris = new Set<string>();
      const sources: SearchSource[] = [];
      for (const chunk of chunks) {
        const uri = chunk.web?.uri;
        const title = chunk.web?.title;
        if (uri && !seenUris.has(uri)) {
          seenUris.add(uri);
          sources.push({
            uri,
            title: title || uri,
          });
        }
      }

      let savedConversationId: number | null = conversationId;
      if (req.user) {
        try {
          const saved = await saveConversationExchange({
            uid: req.user.uid,
            email: req.user.email ?? '',
            conversationId,
            title: message,
            dialect: dialectCode,
            userText: message,
            assistantText: cleanText,
            animation,
            sources: sources.length > 0 ? sources : undefined,
            dialectUsed: dialectCode,
          });
          if (saved) {
            savedConversationId = saved.conversationId;
          }
          if (memoryFact) {
            await addUserMemory(req.user.uid, req.user.email ?? '', memoryFact);
          }
        } catch (dbErr) {
          console.error('Non-fatal DB save error in /api/chat:', dbErr);
        }
      }

      res.json({
        reply: cleanText,
        animation,
        sources,
        searchedWeb: useGoogleSearch && sources.length > 0,
        conversationId: savedConversationId,
        memorySaved: memoryFact,
      });
    } catch (error) {
      console.error('POST /api/chat error:', error);
      const upstreamStatus = getErrorHttpStatus(error);
      if (upstreamStatus === 503 || upstreamStatus === 429) {
        res.status(upstreamStatus).json({
          error: 'الخدمة مشغولة حالياً بسبب ضغط الطلبات، يرجى المحاولة مرة أخرى بعد لحظات.',
        });
        return;
      }
      const message = error instanceof Error ? error.message : 'AI request failed.';
      res.status(500).json({ error: message });
    }
  });

  // --- Multi-Voice Text-to-Speech Route (Gemini 3.8 Flash Lite TTS) ---
  app.post('/api/tts', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(503).json({ error: 'GEMINI_API_KEY not configured.' });
        return;
      }

      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text) {
        res.status(400).json({ error: 'Text is required for TTS.' });
        return;
      }

      const voicePresetId = (typeof req.body?.voicePreset === 'string'
        ? req.body.voicePreset
        : 'child_boy') as VoicePresetId;
      const speechTone = (typeof req.body?.speechTone === 'string'
        ? req.body.speechTone
        : 'playful') as SpeechTone;
      const speechRate = typeof req.body?.speechRate === 'number' ? req.body.speechRate : 1.0;

      const preset = getVoicePreset(voicePresetId);
      const paceDescriptor =
        speechRate > 1.15 ? 'fast-paced' : speechRate < 0.88 ? 'slow and deliberate' : 'natural pace';

      const response = await withGeminiRetry(() =>
        ttsAi.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: text.slice(0, 1200),
                  speechMetadata: {
                    style: `${preset.stylePrompt}, ${speechTone} tone, ${paceDescriptor}`,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: preset.geminiVoiceName,
                },
              },
            },
          },
        }),
      );

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        res.status(502).json({ error: 'TTS model returned empty audio.' });
        return;
      }

      res.json({
        audioBase64: base64Audio,
        mimeType: 'audio/wav',
        voiceName: preset.geminiVoiceName,
      });
    } catch (error) {
      console.error('POST /api/tts error:', error);
      const upstreamStatus = getErrorHttpStatus(error);
      if (upstreamStatus === 503 || upstreamStatus === 429) {
        res.status(upstreamStatus).json({ error: 'TTS service is temporarily busy.' });
        return;
      }
      const message = error instanceof Error ? error.message : 'TTS generation failed.';
      res.status(500).json({ error: message });
    }
  });

  // --- Audio Transcription Route (Gemini 3.5 Transcribe) ---
  app.post('/api/transcribe', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(503).json({ error: 'GEMINI_API_KEY not configured.' });
        return;
      }

      const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64 : '';
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'audio/webm';
      const languageHint = typeof req.body?.languageHint === 'string' ? req.body.languageHint : 'auto';

      if (!audioBase64) {
        res.status(400).json({ error: 'Audio data is required.' });
        return;
      }

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: audioBase64,
                },
              },
              {
                text:
                  languageHint === 'auto'
                    ? 'Transcribe this speech accurately in its original language or Arabic dialect (including Yemeni, Gulf, Egyptian, Levantine, Iraqi, Moroccan). Output only the transcribed text.'
                    : `Transcribe this speech accurately (language hint: ${languageHint}). Output only the transcribed text.`,
              },
            ],
          },
        }),
      );

      res.json({ transcript: (response.text ?? '').trim() });
    } catch (error) {
      console.error('POST /api/transcribe error:', error);
      const upstreamStatus = getErrorHttpStatus(error);
      if (upstreamStatus === 503 || upstreamStatus === 429) {
        res.status(upstreamStatus).json({ error: 'Transcription service is temporarily busy.' });
        return;
      }
      res.status(500).json({ error: 'Audio transcription failed.' });
    }
  });

  // --- Serve Vite in Dev / Static dist in Production ---
  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);

  // --- Real-Time Gemini Live API WebSocket Bridge (/ws/live) ---
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '/', `http://${request.headers.host}`).pathname;
    if (pathname === '/ws/live') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on('connection', async (clientWs, req) => {
    if (!process.env.GEMINI_API_KEY) {
      clientWs.send(JSON.stringify({ error: 'GEMINI_API_KEY is not configured.' }));
      clientWs.close();
      return;
    }

    const reqUrl = new URL(req.url ?? '/ws/live', `http://${req.headers.host}`);
    const voicePresetId = (reqUrl.searchParams.get('voice') || 'child_boy') as VoicePresetId;
    const dialectCode = (reqUrl.searchParams.get('dialect') || 'auto') as DialectCode;
    const tone = (reqUrl.searchParams.get('tone') || 'playful') as SpeechTone;
    const lang = reqUrl.searchParams.get('lang') || 'auto';

    const preset = getVoicePreset(voicePresetId);
    const dialect = getDialectDefinition(dialectCode);

    let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
    try {
      liveSession = await liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: preset.geminiVoiceName,
              },
            },
          },
          tools: [{ googleSearch: {} }],
          systemInstruction: [
            'You are Robo Baby AI, an adorable 3D baby robot companion.',
            `Voice persona: ${preset.stylePrompt}, tone: ${tone}.`,
            `Language & Dialect rule: ${dialect.promptInstruction}`,
            lang !== 'auto' ? `Preferred language: ${lang}.` : '',
            'Keep spoken answers friendly, lively, and concise. Use Google Search if asked about current news, prices, weather, or recent events.',
          ]
            .filter(Boolean)
            .join('\n'),
        },
        callbacks: {
          onopen: () => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ ready: true }));
            }
          },
          onmessage: (message: LiveServerMessage) => {
            if (clientWs.readyState !== WebSocket.OPEN) return;
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              clientWs.send(
                JSON.stringify({ inputTranscript: content.inputTranscription.text }),
              );
            }
            if (content?.outputTranscription?.text) {
              clientWs.send(
                JSON.stringify({ outputTranscript: content.outputTranscription.text }),
              );
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
              }
            }
            if (content?.interrupted) {
              clientWs.send(JSON.stringify({ interrupted: true }));
            }
            if (content?.turnComplete) {
              clientWs.send(JSON.stringify({ turnComplete: true }));
            }
          },
          onerror: (err: unknown) => {
            console.error('Gemini Live error:', err);
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ error: 'Live voice connection error.' }));
            }
          },
          onclose: () => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ closed: true }));
            }
          },
        },
      });
    } catch (err) {
      console.error('Failed to connect Gemini Live session:', err);
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ error: 'Could not start live voice session.' }));
        clientWs.close();
      }
      return;
    }

    clientWs.on('message', (raw) => {
      if (!liveSession) return;
      try {
        const msg = JSON.parse(raw.toString()) as {
          audio?: string;
          text?: string;
        };
        if (msg.audio) {
          liveSession.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (msg.text) {
          liveSession.sendRealtimeInput({ text: msg.text });
        }
      } catch {
        // Ignore malformed frame
      }
    });

    clientWs.on('close', () => {
      try {
        liveSession?.close();
      } catch {
        // Ignore close error
      }
      liveSession = null;
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Robo Baby AI server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
