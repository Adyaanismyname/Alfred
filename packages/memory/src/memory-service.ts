import {
  type MemoryKind,
  type MemorySource,
  type MemoryStatus,
  type PrismaClient,
  type Memory,
} from '@alfred/database';
import { toVectorLiteral, type EmbeddingProvider } from './embeddings.js';

export interface NewMemory {
  kind: MemoryKind;
  key?: string | undefined;
  content: string;
  source: MemorySource;
  sourceRef?: string | undefined;
  confidence?: number | undefined;
  expiresAt?: Date | undefined;
}

export type MemoryView = Pick<
  Memory,
  | 'id'
  | 'kind'
  | 'key'
  | 'content'
  | 'status'
  | 'source'
  | 'sourceRef'
  | 'confidence'
  | 'expiresAt'
  | 'createdAt'
  | 'updatedAt'
>;

const SELECT = {
  id: true,
  kind: true,
  key: true,
  content: true,
  status: true,
  source: true,
  sourceRef: true,
  confidence: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export class SensitiveContentError extends Error {
  constructor() {
    super('refusing to store content that looks like a secret or credential');
    this.name = 'SensitiveContentError';
  }
}

/** Heuristic guard, not a guarantee: keeps obvious credentials out of long-lived memory. */
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|gsk|ghp|xox[abp]|AKIA)[-_A-Za-z0-9]{16,}/,
  /\b(?:password|passwd|pwd|secret|api[_ -]?key|token)\s*(?:is|=|:)\s*\S{6,}/i,
  /\b(?:\d[ -]?){13,19}\b/, // card-number-like
];
export const looksSensitive = (text: string) => SECRET_PATTERNS.some((r) => r.test(text));

/** LLM inference is never a confirmed fact; user-stated and system-sourced facts are. */
export function initialStatus(source: MemorySource): { status: MemoryStatus; confidence: number } {
  return source === 'LLM_INFERRED'
    ? { status: 'PROPOSED', confidence: 0.5 }
    : { status: 'CONFIRMED', confidence: 1 };
}

export interface MemoryServiceOptions {
  embedder?: EmbeddingProvider | undefined;
  /** Bounded growth: oldest PROPOSED memories are evicted first; CONFIRMED are never auto-deleted. */
  maxMemoriesPerUser?: number;
  onWarn?: (msg: string, ctx?: Record<string, unknown>) => void;
}

export class MemoryService {
  private readonly max: number;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly o: MemoryServiceOptions = {},
  ) {
    this.max = o.maxMemoriesPerUser ?? 2000;
  }

  async create(userId: string, m: NewMemory): Promise<{ memory: MemoryView; created: boolean }> {
    const content = m.content.trim();
    if (!content || content.length > 2000) throw new Error('memory content must be 1-2000 chars');
    if (looksSensitive(content)) throw new SensitiveContentError();
    const base = initialStatus(m.source);
    const confidence =
      m.source === 'LLM_INFERRED'
        ? Math.min(0.9, Math.max(0, m.confidence ?? base.confidence))
        : base.confidence;

    if (m.key) {
      const existing = await this.prisma.memory.findUnique({
        where: { userId_key: { userId, key: m.key } },
        select: SELECT,
      });
      if (existing) {
        // A model proposal can never overwrite something the user confirmed.
        if (existing.status === 'CONFIRMED' && base.status === 'PROPOSED')
          return { memory: existing, created: false };
        const updated = await this.prisma.memory.update({
          where: { id: existing.id },
          data: {
            content,
            kind: m.kind,
            ...base,
            confidence,
            source: m.source,
            sourceRef: m.sourceRef,
          },
          select: SELECT,
        });
        await this.embedBestEffort(updated.id, content);
        return { memory: updated, created: false };
      }
    }

    await this.enforceCap(userId);
    const created = await this.prisma.memory.create({
      data: {
        userId,
        kind: m.kind,
        key: m.key,
        content,
        source: m.source,
        sourceRef: m.sourceRef,
        expiresAt: m.expiresAt,
        status: base.status,
        confidence,
      },
      select: SELECT,
    });
    await this.embedBestEffort(created.id, content);
    return { memory: created, created: true };
  }

  /** A human edit: becomes user-confirmed. */
  async edit(
    userId: string,
    id: string,
    patch: { content?: string; kind?: MemoryKind; key?: string | null },
  ) {
    if (patch.content !== undefined) {
      if (!patch.content.trim() || patch.content.length > 2000) throw new Error('invalid content');
      if (looksSensitive(patch.content)) throw new SensitiveContentError();
    }
    const r = await this.prisma.memory.updateMany({
      where: { id, userId },
      data: {
        ...patch,
        content: patch.content?.trim(),
        status: 'CONFIRMED',
        source: 'USER_CONFIRMED',
        confidence: 1,
      },
    });
    if (r.count === 0) return null;
    if (patch.content) await this.embedBestEffort(id, patch.content.trim());
    return this.prisma.memory.findUnique({ where: { id }, select: SELECT });
  }

  async confirm(userId: string, id: string) {
    const r = await this.prisma.memory.updateMany({
      where: { id, userId },
      data: { status: 'CONFIRMED', source: 'USER_CONFIRMED', confidence: 1 },
    });
    return r.count === 1;
  }

  async delete(userId: string, id: string) {
    return (await this.prisma.memory.deleteMany({ where: { id, userId } })).count === 1;
  }

  async list(userId: string, f: { status?: MemoryStatus; kind?: MemoryKind; limit?: number } = {}) {
    return this.prisma.memory.findMany({
      where: { userId, status: f.status, kind: f.kind, OR: notExpired() },
      orderBy: { updatedAt: 'desc' },
      take: Math.min(f.limit ?? 50, 200),
      select: SELECT,
    });
  }

  /** Relational lookup; the right tool for anything with a known key/kind. */
  async searchText(userId: string, q: string, limit = 10) {
    return this.prisma.memory.findMany({
      where: {
        userId,
        OR: [
          { content: { contains: q, mode: 'insensitive' } },
          { key: { contains: q, mode: 'insensitive' } },
        ],
        AND: [{ OR: notExpired() }],
      },
      orderBy: [{ status: 'desc' }, { updatedAt: 'desc' }],
      take: limit,
      select: SELECT,
    });
  }

  async searchSemantic(
    userId: string,
    q: string,
    limit = 10,
  ): Promise<Array<MemoryView & { score: number }>> {
    const e = this.o.embedder;
    if (!e) return [];
    const [vec] = await e.embed([q]);
    if (!vec) return [];
    const lit = toVectorLiteral(vec);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; score: number }>>`
      SELECT id::text AS id, (1 - (embedding <=> ${lit}::vector))::float8 AS score
      FROM memories
      WHERE "userId" = ${userId}::uuid AND "embeddingModel" = ${e.model} AND embedding IS NOT NULL
        AND ("expiresAt" IS NULL OR "expiresAt" > now())
      ORDER BY embedding <=> ${lit}::vector
      LIMIT ${limit}`;
    if (!rows.length) return [];
    const found = await this.prisma.memory.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
      select: SELECT,
    });
    const byId = new Map(found.map((f) => [f.id, f]));
    return rows.flatMap((r) => {
      const m = byId.get(r.id);
      return m ? [{ ...m, score: r.score }] : [];
    });
  }

  /** Text matches first, then semantic matches; deduplicated. Semantic failures degrade to text only. */
  async search(
    userId: string,
    q: string,
    limit = 10,
  ): Promise<Array<MemoryView & { via: 'text' | 'semantic' }>> {
    const text = (await this.searchText(userId, q, limit)).map((m) => ({
      ...m,
      via: 'text' as const,
    }));
    let sem: Array<MemoryView & { via: 'semantic' }> = [];
    try {
      sem = (await this.searchSemantic(userId, q, limit)).map(({ score: _s, ...m }) => ({
        ...m,
        via: 'semantic' as const,
      }));
    } catch (e) {
      this.o.onWarn?.('semantic search failed; using text results only', { err: String(e) });
    }
    const seen = new Set(text.map((m) => m.id));
    return [...text, ...sem.filter((m) => !seen.has(m.id))].slice(0, limit);
  }

  /** Confirmed items only: what is safe to place in the system prompt as "known about the user". */
  async confirmedContext(userId: string, limit = 25) {
    return this.prisma.memory.findMany({
      where: {
        userId,
        status: 'CONFIRMED',
        kind: { in: ['PREFERENCE', 'COMMUNICATION', 'RULE', 'ROUTINE', 'RESPONSIBILITY'] },
        OR: notExpired(),
      },
      orderBy: { updatedAt: 'desc' },
      take: limit,
      select: SELECT,
    });
  }

  async purgeExpired(now = new Date()): Promise<number> {
    return (await this.prisma.memory.deleteMany({ where: { expiresAt: { lt: now } } })).count;
  }

  private async enforceCap(userId: string) {
    const count = await this.prisma.memory.count({ where: { userId } });
    if (count < this.max) return;
    const victim = await this.prisma.memory.findFirst({
      where: { userId, status: 'PROPOSED' },
      orderBy: { updatedAt: 'asc' },
      select: { id: true },
    });
    if (!victim) throw new Error('memory limit reached and nothing unconfirmed can be evicted');
    await this.prisma.memory.delete({ where: { id: victim.id } });
  }

  private async embedBestEffort(id: string, content: string) {
    const e = this.o.embedder;
    if (!e) return;
    try {
      const [vec] = await e.embed([content]);
      if (!vec) return;
      const lit = toVectorLiteral(vec);
      await this.prisma
        .$executeRaw`UPDATE memories SET embedding = ${lit}::vector, "embeddingModel" = ${e.model} WHERE id = ${id}::uuid`;
    } catch (err) {
      // The memory is still stored and found by text search; embedding can be backfilled.
      this.o.onWarn?.('embedding failed; stored without vector', { id, err: String(err) });
    }
  }
}

const notExpired = () => [{ expiresAt: null }, { expiresAt: { gt: new Date() } }];
