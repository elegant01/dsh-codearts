/**
 * Shared loopback gates for the plugin's local HTTP surfaces: the loopback
 * shim and the same-origin web-status route. Both are only ever meant to be
 * addressed through the machine's loopback interface.
 *
 * The 127.0.0.1 bind alone is not a trust boundary (any local process or a
 * DNS-rebinding page can reach 127.0.0.1), so both surfaces also check the
 * Host and Origin headers.
 *
 * @module dsh-codearts/loopback
 */

/**
 * Loopback hostnames a local plugin surface may be addressed by.
 *
 * `0.0.0.0` and `::` are deliberately absent: they are wildcard *bind*
 * addresses, not loopback identities, and accepting them in a Host header
 * would let a request that never went through the loopback interface pass.
 */
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Strip the optional :port from a Host header value, IPv6-bracket aware. */
export function hostnameOfHost(host: string): string {
  let hostname = host.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  // Only `name:port` with a single colon is a port; anything with more colons
  // is an (unbracketed) IPv6 literal and must not be truncated.
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && !hostname.slice(0, colon).includes(':') && /^\d+$/.test(hostname.slice(colon + 1))) {
    hostname = hostname.slice(0, colon)
  }
  return hostname
}

/**
 * The request's Host header must name the loopback interface. A DNS-rebinding
 * page (attacker domain re-resolved to 127.0.0.1) sends its own domain in
 * Host, so this check drops those before any routing happens.
 */
export function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}

/** 归一化地址用于比较：去方括号、去 zone、IPv4-mapped IPv6 还原成 IPv4。 */
function addressKey(value: string): string {
  let address = value.trim().toLowerCase()
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
  const zone = address.indexOf('%')
  if (zone !== -1) address = address.slice(0, zone)
  if (address.startsWith('::ffff:') && address.slice(7).includes('.')) address = address.slice(7)
  return address
}

/**
 * Host 是否就是这条连接实际落到的本机地址（`socket.localAddress`）。
 *
 * DSH webserver 绑定局域网 IP 时（`--host <内网IP>`，没监听回环），浏览器发的
 * Host 只能是那个 IP，以前的「只认回环 Host」把整组路由拦成 403（issue #25）。
 * 信任连接的本机地址不是放宽成「信任任意 Host」：DNS-rebinding 页面发的是自己的
 * 域名，永远对不上连接实际落到的地址。
 */
export function hostMatchesLocalAddress(host: string | undefined, localAddress: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  if (localAddress === undefined || localAddress.trim() === '') return false
  return addressKey(hostnameOfHost(host)) === addressKey(localAddress)
}

/** 回环或连接本机地址都算可信 Host（web-status 路由用）。 */
export function hostIsTrusted(host: string | undefined, localAddress?: string): boolean {
  return hostIsLoopback(host) || hostMatchesLocalAddress(host, localAddress)
}

/**
 * A browser-sent Origin (present header) must be loopback. Non-browser
 * clients (the plugin's own fetch calls) send no Origin at all and pass.
 */
export function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * 浏览器 Origin 必须是回环或**与连接本机地址同源**（web-status 路由用）。
 * 缺 Origin 的非浏览器客户端照旧放行；跨站页面的 Origin 对不上本机地址，
 * 依旧被拦下。
 */
export function originIsTrusted(origin: string | undefined, localAddress?: string): boolean {
  if (origin === undefined || origin.trim() === '') return true
  if (localAddress === undefined || localAddress.trim() === '') return originIsLoopback(origin)
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1' || hostMatchesLocalAddress(hostname, localAddress)
  } catch {
    return false
  }
}
