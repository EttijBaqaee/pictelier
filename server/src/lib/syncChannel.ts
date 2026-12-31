import http from 'node:http'
import https from 'node:https'
import http2, { type ServerHttp2Stream } from 'node:http2'
import tls from 'node:tls'
import { constants } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Readable } from 'node:stream'
import type { Socket } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MediaReadError, sourceHomeUrl } from './instanceTransfer.js'
import { channelIssue } from './syncInbox.js'
import { AutoBlocked, policySchema, SourceBusy, WindowClosed } from './syncSchedule.js'
import { answerSchema, channelProof, controlType, grantSecret, identity, invalid, invalidCode, marker, pairAnswer, pairKey, SyncCooldown,
  protocol, rejected, SourcePaused, SourceSyncDisabled, syncVersion, transferType, type ReceiverConfig, type Context, type createPairing, type Grant, type Ticket } from './syncPairing.js'

const upgrade = 'pictelier-sync-v2'
const options = { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
  ciphers: 'TLS_AES_128_GCM_SHA256', secureOptions: constants.SSL_OP_NO_TICKET } as const
const networkError = '同步连接中断，请检查来源地址、证书和网络'
const socketOptions = { agent: false, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 300 } as const
const dnsError = '来源域名解析失败，请检查 DNS'
const certificateError = '来源 HTTPS 证书验证失败'
const handshakeTimeout = '同步握手超时，请检查网络和反向代理'
function connectionError(error: NodeJS.ErrnoException) {
  const code = error.code ?? ''
  return invalid(/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/.test(code) ? certificateError
    : /ENOTFOUND|EAI_AGAIN/.test(code) ? dnsError : /TIMEOUT|TIMEDOUT|ABORT/.test(code) ? handshakeTimeout : networkError)
}
const discoveryError = '未能确认来源主页的同步状态，请检查主页地址、反向代理，并将两端升级至 0.3.66.30 或更高版本'
const enabledHeader = 'x-pictelier-sync-enabled'
const saltHeader = 'x-pictelier-sync-salt'
const passHeader = 'x-pictelier-sync-pass'
const unsupported = '来源不支持专用加密通道，请检查版本、反向代理和局域网权限'
const busy = '来源正在维护、已停止或会话过期'
// Only admission can be temporarily unavailable while the previous TLS leg
// drains. Never turn a 409 for a session, media index or control into a retry.
export class AdmissionBusy extends Error {
  readonly statusCode = 400
  constructor() { super('来源正在同步或维护，暂时无法建立新连接') }
}
export function transportLost(error: unknown) {
  return error instanceof Error && ([networkError, handshakeTimeout].includes(error.message) ||
    ['ERR_HTTP2_INVALID_SESSION', 'ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_STREAM_CANCEL', 'ECONNRESET', 'EPIPE'].includes((error as NodeJS.ErrnoException).code ?? ''))
}
export class ChannelUnavailable extends Error {
  readonly statusCode = 400
  constructor() { super('主页验证已通过，但无法访问同步服务。已关闭此槽位的定时同步，请检查来源端同步路径和反向代理。') }
}
export function sourceUnavailable(error: unknown) {
  return error instanceof Error && [discoveryError, unsupported, networkError, dnsError, certificateError, handshakeTimeout].includes(error.message)
}
export function syncPaths(config: Pick<FastifyInstance['config'], 'basePath' | 'syncServerBasePath'>) {
  return { homePath: `${config.basePath}/`, syncServerPath: `${config.syncServerBasePath}/syncserver` }
}
const maxControl = 16384
type Pairing = ReturnType<typeof createPairing>
type Handler = (path: string, data: unknown, stream: ServerHttp2Stream) => Promise<void>
type Accept = (grant: Grant, socket: tls.TLSSocket) => Handler

async function readControl(stream: Readable) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > maxControl) throw invalid(unsupported)
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown
}
function respond(stream: ServerHttp2Stream, status: number, value: object = {}, waitMs?: number) {
  if (stream.destroyed || stream.closed || stream.headersSent) return
  stream.respond({ ':status': status, 'content-type': controlType, 'cache-control': 'no-store', [marker]: protocol,
    ...(waitMs ? { 'retry-after': String(Math.ceil(waitMs / 1000)) } : {}) })
  stream.end(JSON.stringify(value))
}

const notFound = '<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n<center><h1>404 Not Found</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n'
function conceal(reply: FastifyReply) {
  return reply.code(404).header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(notFound)
}

// Register before CORS, body parsing, static files and the SPA fallback. The
// application homepage still serves normal browsers. Only an actual Upgrade
// can ask it for a pairing/authorization handshake, never a data session.
export function createSyncGateway(app: FastifyInstance) {
  const { homePath, syncServerPath } = syncPaths(app.config)
  type Dispatch = (req: FastifyRequest, reply: FastifyReply, home: boolean) => void
  let dispatch: Dispatch | undefined
  app.addHook('onRequest', async (req, reply) => {
    const home = req.url === homePath
    if (home) {
      if (req.method !== 'HEAD' && !req.headers.upgrade) return
    } else if (req.url !== syncServerPath) {
      if (req.url.startsWith(syncServerPath + '?') || req.url.startsWith(syncServerPath + '/')) return conceal(reply)
      return
    }
    if (!dispatch) return conceal(reply)
    dispatch(req, reply, home)
    return reply
  })
  app.head(homePath, async (_req, reply) => conceal(reply))
  app.get(syncServerPath, { exposeHeadRoute: false }, async (_req, reply) => conceal(reply))
  return { app, syncServerPath, homePath, bind(handler: Dispatch) { dispatch = handler } }
}
export type SyncGateway = ReturnType<typeof createSyncGateway>

// Derive a different one-use pass on each authenticated TLS connection. No
// grant secret, code, static verifier or pass ever appears in a URL.
function channelPass(socket: tls.TLSSocket, path: string) {
  return socket.exportKeyingMaterial(32, 'EXPORTER-Pictelier-Sync-2-entry', Buffer.from(path)).toString('hex')
}
export function registerChannel(gateway: SyncGateway, pairing: Pairing, requireLan: (r: FastifyRequest, reply: FastifyReply) => void,
  available: () => boolean, accept: Accept) {
  const { app, homePath, syncServerPath } = gateway
  const sockets = new Set<Socket>()
  const passes = new Map<string, { id: string; expires: number; timer: NodeJS.Timeout }>()
  function issuePass(socket: tls.TLSSocket, grant: Grant, recovering: boolean) {
    // A later authenticated hello supersedes a lost report for this same grant.
    for (const [key, entry] of passes) if (entry.id === grant.id) {
      clearTimeout(entry.timer)
      passes.delete(key)
    }
    if (passes.size >= 256) throw invalid(busy)
    const pass = channelPass(socket, syncServerPath)
    function report(failed?: boolean) {
      clearTimeout(timer)
      passes.delete(pass)
      if (failed !== undefined && pairing.ticket(grant.id)) channelIssue(app, grant, 'channel-source', failed)
    }
    // If the authenticated home connection also drops before the report,
    // an unused pass still tells the source that the follow-up never arrived.
    const timer = setTimeout(() => {
      try { report(recovering ? undefined : true) } catch { app.log.warn('同步通道通知写入失败') }
    }, 45_000).unref()
    passes.set(pass, { id: grant.id, expires: performance.now() + 25_000, timer })
    return report
  }
  function takePass(value: string | string[] | undefined) {
    if (typeof value !== 'string') return null
    const entry = passes.get(value)
    if (!entry) return null
    if (entry.expires <= performance.now()) return null
    passes.delete(value)
    clearTimeout(entry.timer)
    // A grant could have been revoked or replaced since the homepage hello.
    return pairing.ticket(entry.id)
  }
  function serve(socket: tls.TLSSocket, ticket: Ticket, home: boolean) {
    let handle: Handler | undefined, started = false
    const inner = http2.createServer({ settings: { maxConcurrentStreams: 6, enablePush: false }, maxSessionMemory: 12 })
    const release = () => socket.destroy()
    socket.on('error', release)
    socket.once('end', release)
    const deadline = setTimeout(release, home ? 50_000 : 30_000).unref()
    socket.once('close', () => clearTimeout(deadline))
    inner.on('sessionError', release)
    inner.on('session', session => session.once('close', release))
    inner.on('stream', (incoming, headers) => {
      const stream = incoming as ServerHttp2Stream
      stream.on('error', () => {})
      stream.setTimeout(10_000, () => stream.close(http2.constants.NGHTTP2_CANCEL))
      const path = headers[':path']
      const first = !started
      started = true
      const run = async () => {
        if (!path || headers[':method'] !== 'POST' || headers[marker] !== protocol || headers['content-type'] !== controlType
          || headers.cookie !== undefined || headers.authorization !== undefined || headers.origin !== undefined) return respond(stream, 403)
        const data = await readControl(stream)
        stream.setTimeout(0)
        if (stream.destroyed || stream.closed) return
        if (first) {
          if (path !== '/hello' || !available()) return respond(stream, 409)
          const { grant, answer } = pairing.authorize(ticket, socket, data)
          if (home) {
            const policy = pairing.policy(grant)
            // A policy poll is an authenticated read, never a pass, lease or sync attempt.
            if (headers['x-pictelier-policy'] === 'read' && !ticket.pendingId) return respond(stream, 200, { answer, policy, syncServerPath: null })
            // authorize() has consumed the code or verified a saved grant and
            // its signed identity. This is the only peer-facing path disclosure.
            const report = issuePass(socket, grant, headers['x-pictelier-recovery'] === 'resume' && !ticket.pendingId)
            // A verified receiver may report only its own second hop.
            // Never accept a slot, identity or error message from the caller.
            handle = async name => {
              if (name !== '/channel-unreachable' && name !== '/channel-reached' && name !== '/channel-retry') throw invalid(unsupported)
              handle = undefined
              report(name === '/channel-retry' ? undefined : name === '/channel-unreachable')
            }
            // Optional capability outside the strict, versioned grant payload.
            respond(stream, 200, { answer, syncServerPath, policy, resume: true, failureCodes: true })
          } else {
            handle = accept(grant, socket)
            respond(stream, 200, answer)
          }
          return
        }
        if (!handle) return respond(stream, 403)
        await handle(path, data, stream)
        if (path === '/session') {
          clearTimeout(deadline)
          socket.setTimeout(120_000, release)
        }
        respond(stream, 200)
      }
      void run().catch(error => {
        if (stream.headersSent) stream.destroy()
        else if (error instanceof MediaReadError) {
          stream.respond({ ':status': 422, [marker]: protocol, 'x-media-error': error.kind, 'x-media-index': String(error.ordinal) })
          stream.end()
        }
        else if (error?.statusCode === 410) respond(stream, 410)
        else if (error instanceof WindowClosed) respond(stream, 423, {}, error.waitMs)
        else if (error instanceof SourceBusy) respond(stream, 425)
        else if (error instanceof SourcePaused) respond(stream, 428)
        else if (error instanceof AutoBlocked) respond(stream, 412)
        else if (error instanceof SyncCooldown) respond(stream, 429, {}, error.waitMs)
        else respond(stream, error?.statusCode === 409 ? 409 : 403)
      })
    })
    inner.emit('connection', socket)
  }
  const onUpgrade = (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
    const h = req.headers
    if (req.method !== 'GET' || (req.url !== syncServerPath && req.url !== homePath) || h.upgrade?.toLowerCase() !== upgrade || h[marker] !== protocol
      || h.cookie !== undefined || h.authorization !== undefined || h.origin !== undefined || h['transfer-encoding'] !== undefined
      || h['content-length'] !== undefined || head.length || sockets.size >= 64) {
      socket.on('error', () => socket.destroy())
      socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(notFound)}\r\n\r\n${notFound}`)
      return
    }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    const res = new http.ServerResponse(req)
    res.assignSocket(socket)
    res.shouldKeepAlive = false
    res.once('finish', () => socket.end())
    app.routing(req, res)
  }
  app.server.on('upgrade', onUpgrade)
  app.addHook('preClose', async () => {
    app.server.off('upgrade', onUpgrade)
    for (const entry of passes.values()) clearTimeout(entry.timer)
    passes.clear()
    for (const socket of sockets) socket.destroy()
  })
  gateway.bind((req, reply, home) => {
    const socket = req.raw.socket
    if (home && req.method === 'HEAD') {
      reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8')
      try { requireLan(req, reply) } catch { return reply.code(200).send() }
      return reply.header(marker, protocol).header(enabledHeader, app.config.allowSyncSource ? 'yes' : 'no').send()
    }
    if (req.method !== 'GET') return conceal(reply)
    let admission: Ticket | null = null
    try {
      requireLan(req, reply)
      if (!home) {
        admission = takePass(req.headers[passHeader])
        if (!admission) return conceal(reply)
      }
    } catch { return conceal(reply) }
    if (!sockets.has(socket)) {
      if (home || req.headers[marker] !== protocol || req.headers.upgrade) return conceal(reply)
      return reply.header(marker, protocol).header('Cache-Control', 'no-store').send({ sourceEnabled: app.config.allowSyncSource })
    }
    if (!app.config.allowSyncSource) return reply.code(428).header(marker, protocol).header('Cache-Control', 'no-store').send()
    if (!available()) return reply.code(409).header(marker, protocol).send()
    reply.hijack()
    reply.raw.detachSocket(socket)
    const salt = home ? pairing.challenge() : undefined
    const challenge = salt ? `${saltHeader}: ${salt}\r\n` : ''
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${upgrade}\r\n${marker}: ${protocol}\r\n${challenge}Cache-Control: no-store\r\n\r\n`)
    // Configure a TLS server for this upgrade only, so the original Socket is
    // available even if negotiation fails before it authenticates a peer.
    let ticket: Ticket | null = null
    const server = tls.createServer({ ...options, ALPNProtocols: ['h2'], handshakeTimeout: 8000,
      pskCallback(_secure, name) {
        if (ticket) return null
        try {
          ticket = home ? pairing.ticket(name, salt) : admission?.name === name ? admission : null
          return ticket?.key ?? null
        } catch { return null }
      },
    }, secure => {
      secure.once('close', () => socket.destroy())
      if (!ticket || !secure.isSessionReused() || secure.alpnProtocol !== 'h2') return secure.destroy()
      serve(secure, ticket, home)
    })
    server.on('tlsClientError', (_err, secure) => {
      if (ticket) pairing.failed(ticket)
      secure.destroy()
      socket.destroy()
    })
    server.emit('connection', socket)
  })
}

// Status never needs a code or an endpoint. Do not follow redirections or
// return arbitrary headers or content to the local admin client.
export function checkSource(address: string) {
  const url = sourceHomeUrl(address)
  const transport = url.protocol === 'https:' ? https : http
  return new Promise<{ sourceEnabled: boolean }>((resolve, reject) => {
    const request = transport.request(url, { method: 'HEAD', ...socketOptions, signal: AbortSignal.timeout(12_000), headers: { 'Cache-Control': 'no-cache' } }, response => {
      const value = response.headers[enabledHeader]
      response.destroy()
      if (response.statusCode !== 200 || response.headers[marker] !== protocol || (value !== 'yes' && value !== 'no')) return reject(invalid(discoveryError))
      resolve({ sourceEnabled: value === 'yes' })
    })
    request.once('error', error => reject(connectionError(error)))
    request.once('upgrade', (_res, socket) => { socket.destroy(); reject(invalid(unsupported)) })
    request.end()
  })
}
function tunnel(url: URL, signal: AbortSignal, pass?: string) {
  const transport = url.protocol === 'https:' ? https : http
  return new Promise<{ raw: Socket; salt: string }>((resolve, reject) => {
    signal.throwIfAborted()
    const request = transport.get(url, { ...socketOptions, headers: { Connection: 'Upgrade', Upgrade: upgrade, [marker]: protocol,
      ...(pass ? { [passHeader]: pass } : {}) } })
    const abort = () => request.destroy(invalid(handshakeTimeout))
    const detach = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    request.once('close', detach)
    request.on('error', error => reject(signal.aborted ? invalid(handshakeTimeout) : connectionError(error)))
    request.once('response', response => {
      const disabled = response.statusCode === 428 && response.headers[marker] === protocol
      response.destroy()
      reject(disabled ? new SourceSyncDisabled() : response.statusCode === 409 && response.headers[marker] === protocol ? new AdmissionBusy() : invalid(unsupported))
    })
    request.once('upgrade', (res, socket, head) => {
      detach()
      if (res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== upgrade || res.headers[marker] !== protocol || head.length) {
        socket.destroy(); reject(invalid(unsupported)); return
      }
      const salt = res.headers[saltHeader]
      if (!pass && (typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt))) {
        socket.destroy(); reject(invalid(discoveryError)); return
      }
      resolve({ raw: socket as Socket, salt: typeof salt === 'string' ? salt : '' })
    })
  })
}

function makeClient(socket: tls.TLSSocket, denied: string) {
  const session = http2.connect('https://pictelier-sync.invalid', { createConnection: () => socket,
    settings: { enablePush: false, initialWindowSize: 2 * 1024 * 1024 } })
  session.once('connect', () => { if (!session.destroyed && !session.closed) session.setLocalWindowSize(8 * 1024 * 1024) })
  session.on('error', () => socket.destroy())
  const close = () => { session.destroy(); socket.destroy() }
  async function call(name: string, data: object, signal: AbortSignal, timeout = 15_000, mode: boolean | 'resume' = false): Promise<Response> {
    signal.throwIfAborted()
    if (session.closed || session.destroyed) throw invalid(networkError)
    const stream = session.request({ ':method': 'POST', ':path': '/' + name, [marker]: protocol, 'content-type': controlType,
      ...(mode === true ? { 'x-pictelier-policy': 'read' } : mode === 'resume' ? { 'x-pictelier-recovery': 'resume' } : {}) })
    stream.on('error', () => {})
    const cancel = () => { if (!stream.closed && !stream.destroyed) stream.close(http2.constants.NGHTTP2_CANCEL) }
    const timer = setTimeout(cancel, timeout).unref()
    signal.addEventListener('abort', cancel, { once: true })
    stream.once('close', () => signal.removeEventListener('abort', cancel))
    try {
      const headers = new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
        stream.once('response', resolve)
        stream.once('close', () => reject(invalid(networkError)))
      })
      stream.end(JSON.stringify(data))
      const h = await headers
      const status = Number(h[':status'])
      if (h[marker] !== protocol || status !== 200) {
        cancel()
        if (status === 422 && name === 'media' && h[marker] === protocol) throw MediaReadError.fromWire(h['x-media-error'], Number(h['x-media-index']))
        if (status === 410 && h[marker] === protocol) throw invalid('发送端管理员已中止发送或撤销授权')
        if (status === 409 && name === 'hello' && h[marker] === protocol) throw new AdmissionBusy()
        if (status === 423 && name === 'session' && h[marker] === protocol) throw new WindowClosed(Number(h['retry-after']) * 1000)
        if (status === 425 && name === 'session' && h[marker] === protocol) throw new SourceBusy()
        if (status === 412 && name === 'session' && h[marker] === protocol) throw new AutoBlocked()
        if (status === 428 && name === 'session' && h[marker] === protocol) throw new SourcePaused()
        if (status === 429 && name === 'session' && h[marker] === protocol) throw new SyncCooldown(Number(h['retry-after']) * 1000)
        throw invalid(status === 403 ? denied : status === 409 ? busy : unsupported)
      }
      if (name === 'snapshot' || name === 'media') {
        if (h['content-type'] !== transferType) { cancel(); throw invalid(unsupported) }
        // Count bytes, not chunks. Never buffer an entire gallery behind a slow disk.
        const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1024 * 1024, size: chunk => chunk.byteLength } })
        return new Response(body as ReadableStream<Uint8Array>, { headers: { 'Content-Type': transferType } })
      }
      if (h['content-type'] !== controlType) { cancel(); throw invalid(unsupported) }
      const value = await readControl(stream).catch(() => { throw invalid(networkError) })
      return Response.json(value)
    } finally { clearTimeout(timer) }
  }
  return { call, close, disconnected: () => session.destroyed || session.closed || socket.destroyed }
}

async function authenticate(app: Context, config: ReceiverConfig, credential: string | Grant, limit: AbortSignal, url: URL, pass?: string, mode: boolean | 'resume' = false) {
  const local = identity(app)
  const saved = typeof credential !== 'string' ? credential : null
  if (saved && saved.receiver !== local.fingerprint) throw invalid(rejected)
  const name = saved?.id ?? 'pair'
  const denied = saved ? rejected : invalidCode
  const { raw, salt } = await tunnel(url, limit, pass)
  let client: ReturnType<typeof makeClient> | undefined
  try {
    const key = typeof credential === 'string' ? pairKey(credential, salt) : Buffer.from(credential.secret, 'hex')
    const socket = tls.connect({ ...options, ALPNProtocols: ['h2'], socket: raw, pskCallback: () => ({ identity: name, psk: key }) })
    socket.on('error', () => socket.destroy())
    await once(socket, 'secureConnect', { signal: limit }).catch(error => {
      throw invalid(limit.aborted ? handshakeTimeout : /PSK|HANDSHAKE_FAILURE|DECRYPT_ERROR/.test(error?.code ?? '') ? denied : networkError)
    })
    if (!socket.authorized || !socket.isSessionReused() || socket.getPeerCertificate()?.raw || socket.alpnProtocol !== 'h2') throw invalid(denied)
    const channel = channelProof(socket, config, name)
    client = makeClient(socket, denied)
    const response = await client.call('hello', { config, proof: channel.sign(local, undefined, undefined, undefined, syncVersion), appVersion: syncVersion }, limit, 15_000, mode)
    const body: unknown = await response.json()
    const envelope = !pass && body && typeof body === 'object' && 'answer' in body && 'syncServerPath' in body ? body : null
    if (!pass && !envelope) throw invalid(unsupported)
    const rawAnswer = envelope ? envelope.answer : body
    const parsed = saved ? answerSchema.safeParse(rawAnswer) : pairAnswer.safeParse(rawAnswer)
    if (!parsed.success) throw invalid(denied)
    const { id, proof, schedule } = parsed.data
    let agreed = saved?.config
    if (!agreed) {
      if (!('includeUsers' in parsed.data) || typeof parsed.data.includeUsers !== 'boolean') throw invalid(denied)
      agreed = { ...config, includeUsers: parsed.data.includeUsers }
    }
    const source = channelProof(socket, agreed, name).verify(proof, id, local.fingerprint, schedule, parsed.data.appVersion)
    if (source === local.fingerprint || (saved && (id !== saved.id || source !== saved.source))) throw invalid(rejected)
    if (saved && JSON.stringify(saved.schedule) !== JSON.stringify(schedule)) throw invalid(rejected)
    const grant: Grant = saved ?? { id, secret: grantSecret(socket), receiver: local.fingerprint, source, config: agreed, schedule, scopeBySource: true }
    // Never allow the peer to change scheme, authority, port or query. Do not
    // use the advertised route until both the proof and grant have matched.
    const path = envelope?.syncServerPath
    const policy = envelope && 'policy' in envelope ? policySchema.parse(envelope.policy) : undefined
    if (envelope && !(mode === true && policy && path === null) && (typeof path !== 'string' || !/^(?:\/[A-Za-z0-9_-]+)*\/syncserver$/.test(path))) throw invalid(unsupported)
    const access = typeof path === 'string' ? { path, pass: channelPass(socket, path) } : undefined
    const resume = Boolean(envelope && 'resume' in envelope && envelope.resume === true)
    const failureCodes = Boolean(envelope && 'failureCodes' in envelope && envelope.failureCodes === true)
    return { ...client, grant, sourceVersion: parsed.data.appVersion, access, policy, resume, failureCodes }
  } catch (error) {
    client?.close()
    raw.destroy()
    throw error instanceof Error && 'statusCode' in error ? error : invalid(networkError)
  }
}

export async function connectChannel(app: Context, config: ReceiverConfig, credential: string | Grant, signal: AbortSignal, mode: boolean | 'resume' = false) {
  const pairing = typeof credential === 'string'
  const policyOnly = mode === true
  const limit = () => AbortSignal.any([signal, AbortSignal.timeout(18_000)])
  let verified: Awaited<ReturnType<typeof authenticate>> | undefined
  for (let attempt = 0; ; attempt++) {
    const url = sourceHomeUrl(config.address)
    const again = attempt === 0 && !signal.aborted && !policyOnly
    let home: Awaited<ReturnType<typeof authenticate>>
    try {
      home = await authenticate(app, config, credential, limit(), url, undefined, mode)
    } catch (error) {
      // Never spend a pairing code twice or retry a denial. No /session is replayed.
      if (again && !pairing && sourceUnavailable(error)) { await delay(450, undefined, { signal }); continue }
      // The retry failed at the homepage. Preserve the paired identity; do not
      // classify a single failed data hop as a persistent route outage.
      if (pairing && verified && sourceUnavailable(error)) return { ...verified, channelUnavailable: false }
      throw error
    }
    verified = home
    const { access, policy } = home
    const report = (result: string) => home.call(result, {}, AbortSignal.timeout(1500), 1500).catch(() => undefined)
    try {
      if (policyOnly && policy && !access) return { ...home, channelUnavailable: false }
      if (!access) throw invalid(unsupported)
      url.pathname = access.path
      const transfer = await authenticate(app, home.grant.config, home.grant, limit(), url, access.pass)
      await report('channel-reached')
      if (!pairing && !policyOnly) return { ...transfer, policy, resume: home.resume, failureCodes: home.failureCodes, channelUnavailable: false }
      transfer.close()
      return { ...home, channelUnavailable: false }
    } catch (error) {
      if (!sourceUnavailable(error) || signal.aborted) {
        await report('channel-retry')
        if (pairing && (error instanceof SourceSyncDisabled || error instanceof AdmissionBusy || (error instanceof Error && error.message === busy))) return { ...home, channelUnavailable: false }
        throw error
      }
      if (again) {
        // The second hop always gets a new pass, even on an ambiguous failure.
        await report('channel-retry')
        credential = home.grant
        config = home.grant.config
        await delay(450, undefined, { signal })
        continue
      }
      // A live transfer is retrying; no schedule was disabled by this attempt.
      await report(mode === 'resume' ? 'channel-retry' : 'channel-unreachable')
      if (pairing) return { ...home, channelUnavailable: true }
      throw new ChannelUnavailable()
    } finally { home.close() }
  }
}
