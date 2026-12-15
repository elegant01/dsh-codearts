/**
 * Outgoing HTTP policy: CodeArts is always reached directly.
 *
 * Ported from opencode-codearts (MIT). A stale local proxy (Clash etc.) resets
 * the TLS handshake, so the plugin never consults OS proxy settings. Node's
 * fetch ignores proxy environment variables by default, but Bun and
 * NODE_USE_ENV_PROXY builds do not; pinning NO_PROXY keeps both direct.
 *
 * @module dsh-codearts/http
 */

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
] as const

/**
 * Ensure this process reaches CodeArts directly. Returns the proxy variables
 * that were present (for diagnostics); an empty array means nothing was set.
 */
export function installDirectNetworkPolicy(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const configured = PROXY_ENV_KEYS.filter(key => (env[key] ?? '').trim() !== '')
  if (configured.length === 0) return configured
  env.NO_PROXY = '*'
  env.no_proxy = '*'
  return configured
}