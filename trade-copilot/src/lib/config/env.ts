import 'server-only';

/**
 * Server-only environment access.
 *
 * Two guarantees enforced here:
 *  1. `import 'server-only'` makes any client component that imports this file a build error.
 *  2. `assertNoClientExposedSecrets()` fails loudly at startup if a secret was named with the
 *     NEXT_PUBLIC_ prefix, which would inline it into the browser bundle.
 */

export interface AppEnv {
  anthropicApiKey: string | null;
  anthropicModel: string;
  alpacaKey: string | null;
  alpacaSecret: string | null;
  alpacaDataUrl: string;
  newsApiKey: string | null;
  cronSecret: string | null;
  kvUrl: string | null;
  kvToken: string | null;
}

const SECRET_SUFFIXES = ['KEY', 'SECRET', 'TOKEN', 'PASSWORD'];

/**
 * Throws when a variable that looks like a credential is exposed to the client bundle.
 * Called by the health route and by `getEnv()`, so a misconfigured deploy fails on first request
 * rather than silently shipping a key to browsers.
 */
export function assertNoClientExposedSecrets(
  source: Record<string, string | undefined> = process.env,
): void {
  const leaked = Object.keys(source).filter((name) => {
    if (!name.startsWith('NEXT_PUBLIC_')) return false;
    return SECRET_SUFFIXES.some((suffix) => name.endsWith(`_${suffix}`) || name.endsWith(suffix));
  });
  if (leaked.length > 0) {
    throw new Error(
      `Refusing to start: ${leaked.join(', ')} would be inlined into the client bundle. ` +
        'Provider and Anthropic credentials must never carry the NEXT_PUBLIC_ prefix.',
    );
  }
}

function read(name: string): string | null {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : null;
}

export function getEnv(): AppEnv {
  assertNoClientExposedSecrets();
  return {
    anthropicApiKey: read('ANTHROPIC_API_KEY'),
    anthropicModel: read('ANTHROPIC_MODEL') ?? 'claude-sonnet-4-5',
    alpacaKey: read('ALPACA_KEY'),
    alpacaSecret: read('ALPACA_SECRET'),
    alpacaDataUrl: read('ALPACA_DATA_URL') ?? 'https://data.alpaca.markets',
    newsApiKey: read('NEWS_API_KEY'),
    cronSecret: read('CRON_SECRET'),
    kvUrl: read('KV_REST_API_URL') ?? read('UPSTASH_REDIS_REST_URL'),
    kvToken: read('KV_REST_API_TOKEN') ?? read('UPSTASH_REDIS_REST_TOKEN'),
  };
}

export function missingKeys(env: AppEnv): string[] {
  const missing: string[] = [];
  if (!env.anthropicApiKey) missing.push('ANTHROPIC_API_KEY');
  if (!env.alpacaKey) missing.push('ALPACA_KEY');
  if (!env.alpacaSecret) missing.push('ALPACA_SECRET');
  return missing;
}
