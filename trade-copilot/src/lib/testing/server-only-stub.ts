/**
 * Vitest stand-in for the `server-only` package.
 *
 * `server-only` throws on import outside a React Server Component, which is exactly what we want in
 * the app and exactly what breaks a plain Node test runner. Aliasing it here lets the server modules
 * be unit-tested; the real guard still applies at Next build time, where it matters.
 */
export {};
