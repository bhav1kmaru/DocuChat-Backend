import { z } from 'zod';

/**
 * The only module that reads process.env. Everything else receives a typed, frozen `AppConfig`.
 * Invalid configuration fails fast at boot with a readable list of problems.
 */

const csv = z.string().transform((s) =>
  s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean),
);

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);
const num = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().min(min).max(max).default(def);
const bool = (def: boolean) => z.stringbool().default(def);

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: int(3000, 1),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    LOG_PRETTY: bool(false),
    LOG_LLM_PAYLOADS: bool(false),
    CORS_ORIGINS: csv.default(['http://localhost:5173']),
    TRUST_PROXY: z.string().default('false'),

    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: int(10, 1),
    REDIS_URL: z.string().min(1),

    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_ISSUER: z.string().default('docuchat-api'),
    JWT_AUDIENCE: z.string().default('docuchat-web'),
    ACCESS_TOKEN_TTL_SECONDS: int(900, 60),
    REFRESH_TOKEN_TTL_DAYS: int(7, 1),
    COOKIE_SECURE: bool(false),

    OPENAI_API_KEY: z.string().default(''),
    OPENAI_CHAT_MODEL: z.string().default('gpt-4.1-mini'),
    OPENAI_REWRITE_MODEL: z.string().default('gpt-4.1-mini'),
    OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
    EMBEDDING_DIMENSIONS: z.coerce.number().int().default(1536),
    OPENAI_CHAT_TIMEOUT_MS: int(60_000, 1000),
    OPENAI_EMBED_BATCH_SIZE: int(100, 1, 2048),
    OPENAI_EMBED_TIMEOUT_MS: int(30_000, 1000),
    OPENAI_EMBED_MAX_RETRIES: int(3, 0, 10),

    STORAGE_DRIVER: z.enum(['local']).default('local'),
    STORAGE_ROOT: z.string().default('./data/uploads'),
    UPLOAD_TMP_DIR: z.string().default('./data/tmp'),
    MAX_UPLOAD_BYTES: int(25 * 1024 * 1024, 1),
    MAX_PDF_PAGES: int(500, 1),
    MIN_EXTRACTED_CHARS: int(50, 0),
    PDF_PARSE_TIMEOUT_MS: int(120_000, 100),
    PDF_PARSE_MAX_MEMORY_MB: int(512, 64),

    // Upper bounds keep every chunk (plus its contextual header) far below the embedding model's
    // 8191-token input limit.
    CHUNK_SIZE_TOKENS: int(700, 200, 2000),
    CHUNK_OVERLAP_TOKENS: int(100, 0),
    TABLE_MAX_TOKENS: int(1000, 200, 4000),
    /** Cost and time guard: a version producing more chunks fails with DOCUMENT_TOO_COMPLEX. */
    MAX_CHUNKS_PER_VERSION: int(5000, 1),

    INGESTION_CONCURRENCY: int(2, 1),
    INGESTION_TIMEOUT_MS: int(600_000, 1000),
    INGESTION_MAX_ATTEMPTS: int(3, 1),
    INGESTION_BACKOFF_MS: int(10_000, 0),
    RECONCILE_INTERVAL_MS: int(300_000, 1000),
    PENDING_REENQUEUE_AFTER_MS: int(120_000, 0),
    STREAMING_STALE_AFTER_MS: int(300_000, 1000),

    RAG_CANDIDATE_K: int(20, 1),
    RAG_MAX_CONTEXT_CHUNKS: int(8, 1),
    RAG_CONTEXT_MAX_TOKENS: int(4000, 500),
    RAG_MIN_SIMILARITY: num(0.3, 0, 1),
    RAG_MIN_CHUNK_SIMILARITY: num(0.2, 0, 1),
    RAG_MAX_CHUNKS_PER_DOC: int(4, 1),
    HISTORY_MAX_TURNS: int(6, 0),
    HISTORY_MAX_TOKENS: int(1500, 0),
    LLM_MAX_OUTPUT_TOKENS: int(800, 50),

    RATE_LIMIT_AUTH_PER_MIN: int(10, 1),
    RATE_LIMIT_CHAT_PER_MIN: int(30, 1),
    RATE_LIMIT_UPLOAD_PER_HOUR: int(20, 1),
    RATE_LIMIT_GLOBAL_PER_MIN: int(300, 1),
  })
  .superRefine((env, ctx) => {
    if (env.EMBEDDING_DIMENSIONS !== 1536) {
      ctx.addIssue({
        code: 'custom',
        path: ['EMBEDDING_DIMENSIONS'],
        message: 'must be 1536 to match the vector(1536) column in the migrations',
      });
    }
    if (env.CHUNK_OVERLAP_TOKENS >= env.CHUNK_SIZE_TOKENS) {
      ctx.addIssue({
        code: 'custom',
        path: ['CHUNK_OVERLAP_TOKENS'],
        message: 'must be smaller than CHUNK_SIZE_TOKENS',
      });
    }
    if (env.RAG_MIN_CHUNK_SIMILARITY > env.RAG_MIN_SIMILARITY) {
      ctx.addIssue({
        code: 'custom',
        path: ['RAG_MIN_CHUNK_SIMILARITY'],
        message: 'must be <= RAG_MIN_SIMILARITY',
      });
    }
    if (env.NODE_ENV !== 'test' && !env.OPENAI_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['OPENAI_API_KEY'], message: 'is required' });
    }
    if (env.NODE_ENV === 'production') {
      if (!env.COOKIE_SECURE) {
        ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true in production' });
      }
      if (env.LOG_PRETTY) {
        // pino-pretty is a dev dependency and is not installed in the production image.
        ctx.addIssue({ code: 'custom', path: ['LOG_PRETTY'], message: 'must be false in production' });
      }
      if (env.JWT_SECRET.startsWith('replace-with')) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'is still the .env.example placeholder; generate a random secret',
        });
      }
    }
  });

type Env = z.infer<typeof EnvSchema>;

function parseTrustProxy(v: string): boolean | number | string {
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  const n = Number(v);
  return Number.isInteger(n) ? n : v;
}

export function loadConfig(source: Record<string, string | undefined> = process.env) {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
  }
  const e: Env = result.data;

  return Object.freeze({
    env: e.NODE_ENV,
    isProduction: e.NODE_ENV === 'production',
    isTest: e.NODE_ENV === 'test',
    port: e.PORT,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    corsOrigins: e.CORS_ORIGINS,
    log: { level: e.LOG_LEVEL, pretty: e.LOG_PRETTY, llmPayloads: e.LOG_LLM_PAYLOADS },
    db: { url: e.DATABASE_URL, poolMax: e.DB_POOL_MAX },
    redis: { url: e.REDIS_URL },
    auth: {
      jwtSecret: e.JWT_SECRET,
      jwtIssuer: e.JWT_ISSUER,
      jwtAudience: e.JWT_AUDIENCE,
      accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlDays: e.REFRESH_TOKEN_TTL_DAYS,
      cookieSecure: e.COOKIE_SECURE,
    },
    openai: {
      apiKey: e.OPENAI_API_KEY,
      chatModel: e.OPENAI_CHAT_MODEL,
      rewriteModel: e.OPENAI_REWRITE_MODEL,
      embeddingModel: e.OPENAI_EMBEDDING_MODEL,
      embeddingDimensions: e.EMBEDDING_DIMENSIONS,
      chatTimeoutMs: e.OPENAI_CHAT_TIMEOUT_MS,
      embedBatchSize: e.OPENAI_EMBED_BATCH_SIZE,
      embedTimeoutMs: e.OPENAI_EMBED_TIMEOUT_MS,
      embedMaxRetries: e.OPENAI_EMBED_MAX_RETRIES,
    },
    storage: { driver: e.STORAGE_DRIVER, root: e.STORAGE_ROOT, uploadTmpDir: e.UPLOAD_TMP_DIR },
    upload: {
      maxBytes: e.MAX_UPLOAD_BYTES,
      maxPdfPages: e.MAX_PDF_PAGES,
      minExtractedChars: e.MIN_EXTRACTED_CHARS,
    },
    parsing: { pdfTimeoutMs: e.PDF_PARSE_TIMEOUT_MS, pdfMaxMemoryMb: e.PDF_PARSE_MAX_MEMORY_MB },
    chunking: {
      chunkSizeTokens: e.CHUNK_SIZE_TOKENS,
      chunkOverlapTokens: e.CHUNK_OVERLAP_TOKENS,
      tableMaxTokens: e.TABLE_MAX_TOKENS,
      maxChunksPerVersion: e.MAX_CHUNKS_PER_VERSION,
    },
    ingestion: {
      concurrency: e.INGESTION_CONCURRENCY,
      timeoutMs: e.INGESTION_TIMEOUT_MS,
      maxAttempts: e.INGESTION_MAX_ATTEMPTS,
      backoffMs: e.INGESTION_BACKOFF_MS,
    },
    maintenance: {
      reconcileIntervalMs: e.RECONCILE_INTERVAL_MS,
      pendingReenqueueAfterMs: e.PENDING_REENQUEUE_AFTER_MS,
      streamingStaleAfterMs: e.STREAMING_STALE_AFTER_MS,
    },
    rag: {
      candidateK: e.RAG_CANDIDATE_K,
      maxContextChunks: e.RAG_MAX_CONTEXT_CHUNKS,
      contextMaxTokens: e.RAG_CONTEXT_MAX_TOKENS,
      minSimilarity: e.RAG_MIN_SIMILARITY,
      minChunkSimilarity: e.RAG_MIN_CHUNK_SIMILARITY,
      maxChunksPerDoc: e.RAG_MAX_CHUNKS_PER_DOC,
      historyMaxTurns: e.HISTORY_MAX_TURNS,
      historyMaxTokens: e.HISTORY_MAX_TOKENS,
      maxOutputTokens: e.LLM_MAX_OUTPUT_TOKENS,
    },
    rateLimit: {
      authPerMin: e.RATE_LIMIT_AUTH_PER_MIN,
      chatPerMin: e.RATE_LIMIT_CHAT_PER_MIN,
      uploadPerHour: e.RATE_LIMIT_UPLOAD_PER_HOUR,
      globalPerMin: e.RATE_LIMIT_GLOBAL_PER_MIN,
    },
  });
}

export type AppConfig = ReturnType<typeof loadConfig>;
