// Copies non-TypeScript runtime assets (e.g. worker-thread .mjs files) from src/ into dist/.
import { cpSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const SRC = 'src';
const OUT = 'dist';
const EXTENSIONS = new Set(['.mjs']);

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (EXTENSIONS.has(path.extname(name))) {
      const dest = path.join(OUT, path.relative(SRC, full));
      cpSync(full, dest);
      console.log(`copied ${full} -> ${dest}`);
    }
  }
}
walk(SRC);
