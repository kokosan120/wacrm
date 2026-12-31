import dns from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'
import { Agent, buildConnector, fetch as undiciFetch } from 'undici'
import { isPrivateOrReservedIp, normalizedHostSet, type DeliverableUrlOptions } from './ssrf'

export const BLOCKED_DESTINATION_CODE = 'ERR_BLOCKED_DESTINATION'

export class BlockedDestinationError extends Error {
  readonly code = BLOCKED_DESTINATION_CODE

  constructor(host: string) {
    super(`Refusing to connect to non-public destination ${host}`)
    this.name = 'BlockedDestinationError'
  }
}


export function isBlockedDestinationError(err: unknown): boolean {
  let current: unknown = err
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if ((current as { code?: unknown }).code === BLOCKED_DESTINATION_CODE) return true
    current = current.cause
  }
  return false
}

export interface PinnedFetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  redirect: 'manual'
  signal?: AbortSignal
}


function bareHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function pinnedLookup(allowed: Set<string>): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '')
        return
      }
      const isAllowed = allowed.has(bareHost(hostname))
      if (
        !isAllowed &&
        (addresses.length === 0 || addresses.some((a) => isPrivateOrReservedIp(a.address)))

      ) {
        callback(new BlockedDestinationError(hostname), '')
        return
      }
      if (options.all) {
        callback(null, addresses)
        return
      }
      callback(null, addresses[0].address, addresses[0].family)
    })
  }
}

function createPinnedAgent(allowed: Set<string>): Agent {
  const connector = buildConnector({ lookup: pinnedLookup(allowed) })
  return new Agent({

    connect: (options, callback) => {
      const host = bareHost(options.hostname)
      if (isIP(host) && !allowed.has(host) && isPrivateOrReservedIp(host)) {
        callback(new BlockedDestinationError(host), null)
        return
      }
      connector(options, callback)
    },
  })
}

const agents = new Map<string, Agent>()

function agentFor(options: DeliverableUrlOptions): Agent {
  const allowed = normalizedHostSet(options.allowPrivateHosts)
  const key = [...allowed].sort().join(',')

  let agent = agents.get(key)
  if (!agent) {
    agent = createPinnedAgent(allowed)
    agents.set(key, agent)
  }
  return agent
}

// ------------------------------------------------------------
// Cloudflare Workers branch.
//
// PROTECTION GIVEN UP: the connection is NOT pinned to the address
// that was checked. We resolve the host and reject private/reserved
// answers, then native fetch resolves it again on its own. A hostile
// DNS server can answer public the first time and private the second
// (DNS rebinding), and this branch will not catch it.

//
// WHY: undici's connector needs a TLS option (ALPNProtocols) that
// Workers does not implement, so every pinned HTTPS request fails,
// and native fetch has no hook to choose or inspect the address.
//
// Also note: workerd's lookup ignores a failed A or AAAA query if the
// other one answers, and each lookup costs two subrequests.
// ------------------------------------------------------------

function isWorkersRuntime(): boolean {
  return globalThis.navigator?.userAgent === 'Cloudflare-Workers'
}

async function assertPublicDestination(url: string, allowed: Set<string>): Promise<void> {
  const host = bareHost(new URL(url).hostname)
  if (isIP(host)) {

    if (!allowed.has(host) && isPrivateOrReservedIp(host)) throw new BlockedDestinationError(host)
    return
  }
  await new Promise<void>((resolve, reject) => {
    pinnedLookup(allowed)(host, { all: true }, (err) => (err ? reject(err) : resolve()))
  })
}

// The caller's timeout must cover the lookup too, as it does with undici.
function abortable(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()

  })
}

async function workersFetch(
  url: string,
  init: PinnedFetchInit,
  options: DeliverableUrlOptions,
): Promise<Response> {
  const check = assertPublicDestination(url, normalizedHostSet(options.allowPrivateHosts))
  try {
    await abortable(check, init.signal)
  } catch (err) {
    if (init.signal?.aborted) throw init.signal.reason
    // Same shape as undici: TypeError with the real error as its cause.
    throw new TypeError('fetch failed', { cause: err })
  }

  return fetch(url, init)
}

export async function pinnedFetch(
  url: string,
  init: PinnedFetchInit,
  options: DeliverableUrlOptions = {},
): Promise<Response> {
  if (isWorkersRuntime()) return workersFetch(url, init, options)
  const res = await undiciFetch(url, { ...init, dispatcher: agentFor(options) })
  return res as unknown as Response
}
