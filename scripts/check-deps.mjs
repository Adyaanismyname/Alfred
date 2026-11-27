// Fails if a workspace package imports a dependency it does not declare. pnpm's isolated installs
// (and Docker builds) break on these, but hoisting can hide them on a developer machine.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { exit } from 'node:process';

const BUILTIN = new Set([
  'fs',
  'path',
  'os',
  'crypto',
  'http',
  'https',
  'net',
  'stream',
  'url',
  'util',
  'events',
  'child_process',
  'readline',
  'assert',
  'buffer',
  'timers',
  'zlib',
  'module',
  'perf_hooks',
  'worker_threads',
  'async_hooks',
]);
const walk = (dir) =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === 'generated' || f === 'node_modules' || f === 'dist') return [];
    return statSync(p).isDirectory()
      ? walk(p)
      : p.endsWith('.ts') && !p.endsWith('.test.ts')
        ? [p]
        : [];
  });

// Words like "from 'fast'" inside comments are not imports.
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');

let bad = 0;
for (const group of ['apps', 'packages']) {
  for (const name of readdirSync(group)) {
    const pj = join(group, name, 'package.json');
    if (!existsSync(pj) || !existsSync(join(group, name, 'src'))) continue;
    const meta = JSON.parse(readFileSync(pj, 'utf8'));
    const declared = new Set([
      ...Object.keys(meta.dependencies ?? {}),
      ...Object.keys(meta.devDependencies ?? {}),
      meta.name,
    ]);
    for (const file of walk(join(group, name, 'src'))) {
      for (const m of stripComments(readFileSync(file, 'utf8')).matchAll(
        /(?:from|import)\s+['"]([^'".][^'"]*)['"]/g,
      )) {
        const spec = m[1];
        if (spec.startsWith('node:')) continue;
        const pkg = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0];
        if (BUILTIN.has(pkg) || declared.has(pkg)) continue;
        console.error(`${meta.name}: imports "${pkg}" (${file}) but does not declare it`);
        bad++;
      }
    }
  }
}
if (bad) exit(1);
console.log('all workspace imports are declared');
