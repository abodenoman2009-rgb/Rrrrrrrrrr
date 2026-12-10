import { and, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import { conversations, memories, messages, users } from './schema.ts';
import {
  DEFAULT_APPEARANCE,
  type ChatMessageItem,
  type ConversationSummary,
  type RobotAnimationState,
  type RobotAppearance,
  type SearchSource,
  type UserMemoryItem,
  type UserPreferences,
} from '../shared/types.ts';

export async function getOrCreateUser(uid: string, email: string, displayName?: string | null) {
  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
        displayName: displayName ?? null,
        robotAppearance: DEFAULT_APPEARANCE,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          ...(displayName ? { displayName } : {}),
          updatedAt: new Date(),
        },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Failed to sync user profile.', { cause: error });
  }
}

export async function updateUserPreferences(
  uid: string,
  patch: Partial<UserPreferences>,
) {
  try {
    const updatePayload: Record<string, unknown> = {
      updatedAt: new Date(),
    };
    if (typeof patch.saveConversations === 'boolean') {
      updatePayload.saveConversations = patch.saveConversations;
    }
    if (patch.voicePreset) updatePayload.voicePreset = patch.voicePreset;
    if (typeof patch.speechRate === 'number') updatePayload.speechRate = patch.speechRate;
    if (typeof patch.speechPitch === 'number') updatePayload.speechPitch = patch.speechPitch;
    if (patch.speechTone) updatePayload.speechTone = patch.speechTone;
    if (patch.languageCode) updatePayload.languageCode = patch.languageCode;
    if (patch.dialectCode) updatePayload.dialectCode = patch.dialectCode;
    if (patch.robotAppearance) {
      updatePayload.robotAppearance = patch.robotAppearance as RobotAppearance;
    }

    const result = await db
      .update(users)
      .set(updatePayload)
      .where(eq(users.uid, uid))
      .returning();
    return result[0] ?? null;
  } catch (error) {
    console.error('Failed to update user preferences:', error);
    throw new Error('Failed to update user settings.', { cause: error });
  }
}

export async function listUserConversations(uid: string): Promise<ConversationSummary[]> {
  try {
    const [user] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!user) return [];

    const convRows = await db
      .select()
      .from(conversations)
      .where(eq(conversations.userId, user.id))
      .orderBy(desc(conversations.updatedAt))
      .limit(40);

    const results: ConversationSummary[] = [];
    for (const conv of convRows) {
      const msgRows = await db
        .select()
        .from(messages)
        .where(and(eq(messages.conversationId, conv.id), eq(messages.userId, user.id)))
        .orderBy(messages.createdAt);

      results.push({
        id: conv.id,
        title: conv.title,
        dialect: conv.dialect,
        createdAt: conv.createdAt.toISOString(),
        updatedAt: conv.updatedAt.toISOString(),
        messages: msgRows.map((m): ChatMessageItem => ({
          id: String(m.id),
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
          animation: (m.animation as RobotAnimationState | null) ?? undefined,
          sources: m.sources ?? undefined,
          dialectUsed: m.dialectUsed ?? undefined,
          createdAt: m.createdAt.toISOString(),
        })),
      });
    }
    return results;
  } catch (error) {
    console.error('Failed to list conversations:', error);
    throw new Error('Failed to load conversations.', { cause: error });
  }
}

export async function saveConversationExchange(params: {
  uid: string;
  email: string;
  conversationId?: number | null;
  title: string;
  dialect: string;
  userText: string;
  assistantText: string;
  animation: RobotAnimationState;
  sources?: SearchSource[];
  dialectUsed?: string;
}): Promise<{ conversationId: number } | null> {
  try {
    const user = await getOrCreateUser(params.uid, params.email);
    if (!user.saveConversations) {
      return null;
    }

    let convId = params.conversationId ?? null;
    if (convId) {
      const [existing] = await db
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, convId), eq(conversations.userId, user.id)))
        .limit(1);
      if (!existing) {
        convId = null;
      } else {
        await db
          .update(conversations)
          .set({ updatedAt: new Date(), dialect: params.dialect })
          .where(and(eq(conversations.id, convId), eq(conversations.userId, user.id)));
      }
    }

    if (!convId) {
      const [created] = await db
        .insert(conversations)
        .values({
          userId: user.id,
          title: params.title.slice(0, 120) || 'New Conversation',
          dialect: params.dialect,
        })
        .returning();
      convId = created.id;
    }

    await db.insert(messages).values([
      {
        conversationId: convId,
        userId: user.id,
        role: 'user',
        content: params.userText,
        dialectUsed: params.dialectUsed ?? null,
      },
      {
        conversationId: convId,
        userId: user.id,
        role: 'assistant',
        content: params.assistantText,
        animation: params.animation,
        sources: params.sources ?? null,
        dialectUsed: params.dialectUsed ?? null,
      },
    ]);

    return { conversationId: convId };
  } catch (error) {
    console.error('Failed to save conversation exchange:', error);
    throw new Error('Failed to save conversation.', { cause: error });
  }
}

export async function deleteUserConversation(uid: string, conversationId: number): Promise<boolean> {
  try {
    const [user] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!user) return false;

    const deleted = await db
      .delete(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, user.id)))
      .returning({ id: conversations.id });

    return deleted.length > 0;
  } catch (error) {
    console.error('Failed to delete conversation:', error);
    throw new Error('Failed to delete conversation.', { cause: error });
  }
}

export async function clearAllUserConversations(uid: string): Promise<void> {
  try {
    const [user] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!user) return;
    await db.delete(conversations).where(eq(conversations.userId, user.id));
  } catch (error) {
    console.error('Failed to clear conversations:', error);
    throw new Error('Failed to clear conversation history.', { cause: error });
  }
}

export async function listUserMemories(uid: string): Promise<UserMemoryItem[]> {
  try {
    const [user] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!user) return [];

    const rows = await db
      .select()
      .from(memories)
      .where(eq(memories.userId, user.id))
      .orderBy(desc(memories.createdAt))
      .limit(30);

    return rows.map((r) => ({
      id: r.id,
      fact: r.fact,
      createdAt: r.createdAt.toISOString(),
    }));
  } catch (error) {
    console.error('Failed to list memories:', error);
    throw new Error('Failed to load memories.', { cause: error });
  }
}

export async function addUserMemory(uid: string, email: string, fact: string): Promise<UserMemoryItem | null> {
  try {
    const clean = fact.trim();
    if (!clean) return null;
    const user = await getOrCreateUser(uid, email);
    if (!user.saveConversations) return null;

    const [created] = await db
      .insert(memories)
      .values({ userId: user.id, fact: clean.slice(0, 300) })
      .returning();

    return {
      id: created.id,
      fact: created.fact,
      createdAt: created.createdAt.toISOString(),
    };
  } catch (error) {
    console.error('Failed to save memory:', error);
    throw new Error('Failed to save memory.', { cause: error });
  }
}

export async function deleteUserMemory(uid: string, memoryId: number): Promise<boolean> {
  try {
    const [user] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!user) return false;

    const deleted = await db
      .delete(memories)
      .where(and(eq(memories.id, memoryId), eq(memories.userId, user.id)))
      .returning({ id: memories.id });
    return deleted.length > 0;
  } catch (error) {
    console.error('Failed to delete memory:', error);
    throw new Error('Failed to delete memory.', { cause: error });
  }
}

export async function clearAllUserMemories(uid: string): Promise<void> {
  try {
    const [user] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (!user) return;
    await db.delete(memories).where(eq(memories.userId, user.id));
  } catch (error) {
    console.error('Failed to clear memories:', error);
    throw new Error('Failed to clear memories.', { cause: error });
  }
}
