/**
 * Minimal ESM resolve hook so plain Node can run the repository's TypeScript
 * sources, which use extensionless relative imports (Metro/bundler resolution).
 * Node's ESM loader requires an explicit extension; this appends the one that
 * actually exists. No dependency, no build step, and nothing app code uses.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CANDIDATE_SUFFIXES = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
const HAS_EXTENSION = /\.[cm]?[jt]sx?$|\.json$/u;

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && !HAS_EXTENSION.test(specifier)) {
    const base = new URL(specifier, context.parentURL);
    for (const suffix of CANDIDATE_SUFFIXES) {
      const candidate = new URL(`${base.href}${suffix}`);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(candidate.href, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
