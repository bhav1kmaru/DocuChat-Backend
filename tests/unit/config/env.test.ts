import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../../src/config/env.js';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
  OPENAI_API_KEY: 'sk-test',
};

describe('loadConfig', () => {
  it('applies defaults and coerces types', () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.openai.embeddingModel).toBe('text-embedding-3-small');
    expect(c.openai.embeddingDimensions).toBe(1536);
    expect(c.chunking).toEqual({
      chunkSizeTokens: 700,
      chunkOverlapTokens: 100,
      tableMaxTokens: 1000,
      maxChunksPerVersion: 5000,
    });
    expect(c.openai).toMatchObject({ embedBatchSize: 100, embedTimeoutMs: 30_000, embedMaxRetries: 3 });
    expect(c.rag.minSimilarity).toBe(0.3);
    expect(c.corsOrigins).toEqual(['http://localhost:5173']);
    expect(Object.isFrozen(c)).toBe(true);
  });

  it('parses csv, booleans and numbers from strings', () => {
    const c = loadConfig({
      ...base,
      CORS_ORIGINS: 'http://a.com, http://b.com',
      LOG_PRETTY: 'true',
      PORT: '8080',
    });
    expect(c.corsOrigins).toEqual(['http://a.com', 'http://b.com']);
    expect(c.log.pretty).toBe(true);
    expect(c.port).toBe(8080);
  });

  it('rejects a short JWT secret', () => {
    expect(() => loadConfig({ ...base, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('requires DATABASE_URL and REDIS_URL', () => {
    const { DATABASE_URL: _d, REDIS_URL: _r, ...rest } = base;
    expect(() => loadConfig(rest)).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
  });

  it('requires OPENAI_API_KEY outside tests', () => {
    expect(() => loadConfig({ ...base, OPENAI_API_KEY: '' })).toThrow(/OPENAI_API_KEY/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'test', OPENAI_API_KEY: '' })).not.toThrow();
  });

  it('rejects embedding dimensions that do not match the schema', () => {
    expect(() => loadConfig({ ...base, EMBEDDING_DIMENSIONS: '3072' })).toThrow(/EMBEDDING_DIMENSIONS/);
  });

  it('rejects overlap >= chunk size', () => {
    expect(() => loadConfig({ ...base, CHUNK_SIZE_TOKENS: '200', CHUNK_OVERLAP_TOKENS: '200' })).toThrow(
      /CHUNK_OVERLAP_TOKENS/,
    );
  });

  it('bounds chunk and table sizes well below the embedding input limit', () => {
    expect(() => loadConfig({ ...base, CHUNK_SIZE_TOKENS: '5000' })).toThrow(/CHUNK_SIZE_TOKENS/);
    expect(() => loadConfig({ ...base, CHUNK_SIZE_TOKENS: '50' })).toThrow(/CHUNK_SIZE_TOKENS/);
    expect(() => loadConfig({ ...base, TABLE_MAX_TOKENS: '9000' })).toThrow(/TABLE_MAX_TOKENS/);
  });

  it('requires secure cookies in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/COOKIE_SECURE/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true' })).not.toThrow();
  });

  it('rejects dev-only settings in production', () => {
    const prod = { ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true' };
    expect(() => loadConfig({ ...prod, LOG_PRETTY: 'true' })).toThrow(/LOG_PRETTY/);
    expect(() => loadConfig({ ...prod, JWT_SECRET: 'replace-with-at-least-32-random-characters' })).toThrow(
      /JWT_SECRET/,
    );
    expect(() =>
      loadConfig({ ...base, JWT_SECRET: 'replace-with-at-least-32-random-characters' }),
    ).not.toThrow();
  });
});
