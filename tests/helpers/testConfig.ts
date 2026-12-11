import { loadConfig, type AppConfig } from '../../src/config/env.js';

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...process.env, ...overrides });
}
