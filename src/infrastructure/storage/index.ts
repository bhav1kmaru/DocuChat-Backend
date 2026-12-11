import type { AppConfig } from '../../config/env.js';
import { LocalStorageProvider } from './LocalStorageProvider.js';
import type { StorageProvider } from './StorageProvider.js';

export function createStorage(config: AppConfig): StorageProvider {
  switch (config.storage.driver) {
    case 'local':
      return new LocalStorageProvider(config.storage.root);
  }
}
