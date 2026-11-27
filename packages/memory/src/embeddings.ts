/** Provider-independent embeddings. Groq has no embeddings endpoint, so this is configured separately. */
export interface EmbeddingProvider {
  /** Stored with each vector so vectors from different models/dimensions are never compared. */
  readonly model: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

/**
 * Any OpenAI-compatible `/embeddings` endpoint (OpenAI, Ollama, vLLM, Together, ...).
 * Text is sent to whatever host you configure, so this is opt-in via env and never a default.
 */
export class OpenAiCompatibleEmbeddings implements EmbeddingProvider {
  readonly model: string;
  constructor(
    private readonly o: { baseUrl: string; apiKey?: string; model: string; timeoutMs?: number },
  ) {
    this.model = o.model;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 20_000);
    const res = await fetch(`${this.o.baseUrl.replace(/\/$/, '')}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.o.model, input: texts }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw new Error(`embedding provider returned HTTP ${res.status}`);
    const json = (await res.json()) as { data?: Array<{ index?: number; embedding: number[] }> };
    const data = json.data;
    if (!Array.isArray(data) || data.length !== texts.length)
      throw new Error('embedding provider returned an unexpected shape');
    return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
  }
}

/** pgvector text literal, e.g. `[0.1,0.2]`. Validates numbers so nothing odd reaches SQL. */
export function toVectorLiteral(v: number[]): string {
  if (v.length === 0 || v.some((x) => !Number.isFinite(x))) throw new Error('invalid embedding');
  return `[${v.join(',')}]`;
}
