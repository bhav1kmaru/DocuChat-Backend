import type { AppConfig } from './config/env.js';
import { createPool, type Pool } from './infrastructure/db/pool.js';
import { OpenAIChatClient, type ChatClient } from './infrastructure/openai/chatClient.js';
import { OpenAIEmbeddingClient, type EmbeddingClient } from './infrastructure/openai/embeddingClient.js';
import { createIngestionQueue, type IngestionQueue } from './infrastructure/queue/ingestionQueue.js';
import { createRedis, type Redis } from './infrastructure/redis/client.js';
import { createStorage } from './infrastructure/storage/index.js';
import type { StorageProvider } from './infrastructure/storage/StorageProvider.js';
import { ChatService } from './modules/chat/chat.service.js';
import { AuthService } from './modules/auth/auth.service.js';
import { createArgon2Hasher, type PasswordHasher } from './modules/auth/password.js';
import { TokenService } from './modules/auth/tokens.js';
import { DeletionService } from './modules/documents/deletion.service.js';
import { DocumentsService } from './modules/documents/documents.service.js';
import { VersionActivationService } from './modules/documents/versionActivation.service.js';
import { getTokenizer, type Tokenizer } from './modules/ingestion/chunking/tokenizer.js';
import { DocumentProcessor } from './modules/ingestion/documentProcessor.js';
import { Embedder } from './modules/ingestion/embedder.js';
import { DocumentExtractor } from './modules/ingestion/extractor.js';
import { IngestionPipeline } from './modules/ingestion/ingestion.pipeline.js';
import type { VersionProcessor } from './modules/ingestion/processor.js';
import { Reconciler } from './modules/maintenance/reconciler.js';
import { QueryRewriter } from './modules/rag/queryRewriter.js';
import { RetrievalRepository } from './modules/rag/retrieval.repository.js';
import { RetrievalService } from './modules/rag/retrieval.service.js';
import { StorageCleanup } from './modules/maintenance/storageCleanup.js';
import { createLogger, type Logger } from './shared/logger.js';

/**
 * Composition root: the single place where infrastructure, repositories and services are
 * instantiated and wired together (manual constructor injection — no DI framework).
 */
export interface Container {
  config: AppConfig;
  logger: Logger;
  pool: Pool;
  redis: Redis;
  storage: StorageProvider;
  ingestionQueue: IngestionQueue;
  embeddingClient: EmbeddingClient;
  chatClient: ChatClient;
  tokenizer: Tokenizer;
  tokens: TokenService;
  authService: AuthService;
  documentsService: DocumentsService;
  deletionService: DeletionService;
  storageCleanup: StorageCleanup;
  versionActivation: VersionActivationService;
  extractor: DocumentExtractor;
  ingestionPipeline: IngestionPipeline;
  reconciler: Reconciler;
  retrievalService: RetrievalService;
  chatService: ChatService;
  close(): Promise<void>;
}

/** Test seams: swap infrastructure adapters without touching wiring. */
export interface ContainerOverrides {
  logger?: Logger;
  hasher?: PasswordHasher;
  storage?: StorageProvider;
  ingestionQueue?: IngestionQueue;
  embeddingClient?: EmbeddingClient;
  chatClient?: ChatClient;
  processor?: VersionProcessor;
}

export function createContainer(
  config: AppConfig,
  role: 'api' | 'worker',
  overrides: ContainerOverrides = {},
): Container {
  const logger =
    overrides.logger ??
    createLogger({ level: config.log.level, pretty: config.log.pretty, name: `docuchat-${role}` });
  const pool = createPool({
    url: config.db.url,
    max: config.db.poolMax,
    logger,
    applicationName: `docuchat-${role}`,
  });
  const redis = createRedis(config.redis.url, logger, `docuchat-${role}`);

  const storage = overrides.storage ?? createStorage(config);
  const ingestionQueue =
    overrides.ingestionQueue ??
    createIngestionQueue(redis, {
      attempts: config.ingestion.maxAttempts,
      backoffMs: config.ingestion.backoffMs,
    });

  const embeddingClient =
    overrides.embeddingClient ??
    new OpenAIEmbeddingClient({
      apiKey: config.openai.apiKey,
      model: config.openai.embeddingModel,
      dimensions: config.openai.embeddingDimensions,
      timeoutMs: config.openai.embedTimeoutMs,
      maxRetries: config.openai.embedMaxRetries,
    });
  const chatClient =
    overrides.chatClient ??
    new OpenAIChatClient({
      apiKey: config.openai.apiKey,
      timeoutMs: config.openai.chatTimeoutMs,
      maxRetries: 2,
    });
  const tokenizer = getTokenizer();

  const tokens = new TokenService(config.auth);
  const authService = new AuthService(pool, overrides.hasher ?? createArgon2Hasher(), tokens, logger);
  const storageCleanup = new StorageCleanup(pool, storage, logger);
  const documentsService = new DocumentsService(pool, storage, ingestionQueue, logger);
  const deletionService = new DeletionService(pool, storageCleanup, ingestionQueue, logger);
  const versionActivation = new VersionActivationService(pool, storageCleanup, logger);
  const extractor = new DocumentExtractor(storage, {
    maxPdfPages: config.upload.maxPdfPages,
    minExtractedChars: config.upload.minExtractedChars,
    pdfParseTimeoutMs: config.parsing.pdfTimeoutMs,
    pdfParseMaxMemoryMb: config.parsing.pdfMaxMemoryMb,
  });
  const processor =
    overrides.processor ??
    new DocumentProcessor(
      extractor,
      tokenizer,
      new Embedder(embeddingClient, { batchSize: config.openai.embedBatchSize }),
      config.chunking,
    );
  const ingestionPipeline = new IngestionPipeline(pool, processor, versionActivation, logger, {
    timeoutMs: config.ingestion.timeoutMs,
  });
  const { timeoutMs, maxAttempts, backoffMs } = config.ingestion;
  const reconciler = new Reconciler(pool, ingestionQueue, storageCleanup, logger, {
    pendingReenqueueAfterMs: config.maintenance.pendingReenqueueAfterMs,
    processingStaleAfterMs: timeoutMs + 5 * 60_000,
    processingHardLimitMs: timeoutMs * maxAttempts + backoffMs * 2 ** maxAttempts + 10 * 60_000,
    streamingStaleAfterMs: config.maintenance.streamingStaleAfterMs,
  });

  const retrievalService = new RetrievalService(
    new RetrievalRepository(pool),
    embeddingClient,
    new QueryRewriter(
      chatClient,
      tokenizer,
      {
        model: config.openai.rewriteModel,
        maxTurns: config.rag.historyMaxTurns,
        maxTokens: config.rag.historyMaxTokens,
      },
      logger,
    ),
    tokenizer,
    config.rag,
    logger,
  );

  const chatService = new ChatService(
    pool,
    retrievalService,
    chatClient,
    tokenizer,
    {
      model: config.openai.chatModel,
      maxOutputTokens: config.rag.maxOutputTokens,
      temperature: 0.1,
      historyMaxTurns: config.rag.historyMaxTurns,
      historyMaxTokens: config.rag.historyMaxTokens,
      // Covers retrieval plus a slow stream; well below the reconciler's stale-stream sweep.
      generationTimeoutMs: config.openai.chatTimeoutMs * 2,
    },
    logger,
  );

  return {
    config,
    logger,
    pool,
    redis,
    storage,
    ingestionQueue,
    embeddingClient,
    chatClient,
    tokenizer,
    tokens,
    authService,
    documentsService,
    deletionService,
    storageCleanup,
    versionActivation,
    extractor,
    ingestionPipeline,
    reconciler,
    retrievalService,
    chatService,
    async close() {
      await ingestionQueue.close().catch(() => undefined);
      await Promise.allSettled([pool.end(), redis.quit()]);
    },
  };
}
