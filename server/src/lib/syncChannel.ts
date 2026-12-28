import http from 'node:http'
import https from 'node:https'
import http2, { type ServerHttp2Stream } from 'node:http2'
import tls from 'node:tls'
import { constants } from 'node:crypto'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import type { Socket } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { transferUrl } from './instanceTransfer.js'
import { SourceBusy, WindowClosed } from './syncSchedule.js'
import { answerSchema, channelProof, controlType, grantSecret, identity, invalid, invalidCode, marker, pairAnswer, pairKey,
  peer, protocol, rejected, SourcePaused, SourceSyncDisabled, syncVersion, transferType, type ReceiverConfig, type Context, type createPairing, type Grant, type Ticket } from './syncPairing.js'

const upgrade = 'pictelier-sync-v2'
const options = { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
  ciphers: 'TLS_AES_128_GCM_SHA256', secureOptions: constants.SSL_OP_NO_TICKET } as const
const networkError = '同步连接中断，请检查来源地址、证书和网络'
const unsupported = '来源不支持专用加密通道，请检查版本、反向代理和局域网权限'
const busy = '来源正在维护、已停止或会话过期'
export function sourceUnavailable(error: unknown) {
  return error instanceof Error && (error.message === unsupported || error.message === networkError)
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

// Only the Upgrade request traverses Fastify (including its trusted-proxy/LAN
// checks). The inner TLS endpoint has no listener or access to website routes.
export function registerChannel(app: FastifyInstance, pairing: Pairing, requireLan: (r: FastifyRequest, reply: FastifyReply) => void,
  available: () => boolean, accept: Accept) {
  const sockets = new Set<Socket>()
  function serve(socket: tls.TLSSocket, ticket: Ticket) {
    let handle: Handler | undefined, started = false
    const inner = http2.createServer({ settings: { maxConcurrentStreams: 4, enablePush: false }, maxSessionMemory: 4 })
    const release = () => socket.destroy()
    socket.on('error', release)
    socket.once('end', release)
    const deadline = setTimeout(release, 10_000).unref()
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
          if (!ticket.pendingId) handle = accept(grant, socket)
          respond(stream, 200, answer)
          return
        }
        if (!handle) return respond(stream, 403)
        await handle(path, data, stream)
        if (path === '/session') {
          clearTimeout(deadline)
          socket.setTimeout(40_000, release)
        }
        respond(stream, 200)
      }
      void run().catch(error => {
        if (stream.headersSent) stream.destroy()
        else if (error instanceof WindowClosed) respond(stream, 423, {}, error.waitMs)
        else if (error instanceof SourceBusy) respond(stream, 425)
        else if (error instanceof SourcePaused) respond(stream, 428)
        else respond(stream, error?.statusCode === 409 ? 409 : 403)
      })
    })
    inner.emit('connection', socket)
  }
  const path = app.config.apiBasePath + peer
  const onUpgrade = (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
    const h = req.headers
    if (req.method !== 'GET' || req.url !== path || h.upgrade?.toLowerCase() !== upgrade || h[marker] !== protocol
      || h.cookie !== undefined || h.authorization !== undefined || h.origin !== undefined || h['transfer-encoding'] !== undefined
      || h['content-length'] !== undefined || head.length || sockets.size >= 64) { socket.destroy(); return }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    const res = new http.ServerResponse(req)
    res.assignSocket(socket)
    res.shouldKeepAlive = false
    app.routing(req, res)
  }
  app.server.on('upgrade', onUpgrade)
  app.addHook('preClose', async () => {
    app.server.off('upgrade', onUpgrade)
    for (const socket of sockets) socket.destroy()
  })
  app.get(peer, { exposeHeadRoute: false }, async (req, reply) => {
    const socket = req.raw.socket
    if (!sockets.has(socket)) return reply.code(404).send()
    requireLan(req, reply)
    if (!app.config.allowSyncSource) return reply.code(428).header(marker, protocol).header('Cache-Control', 'no-store').send()
    if (!available()) return reply.code(409).send()
    reply.hijack()
    reply.raw.detachSocket(socket)
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${upgrade}\r\n${marker}: ${protocol}\r\nCache-Control: no-store\r\n\r\n`)
    // Configure a TLS server for this upgrade only, so the original Socket is
    // available even if negotiation fails before it authenticates a peer.
    let ticket: Ticket | null = null
    const server = tls.createServer({ ...options, ALPNProtocols: ['h2'], handshakeTimeout: 8000,
      pskCallback(_secure, name) {
        if (ticket) return null
        try {
          ticket = pairing.ticket(name)
          return ticket?.key ?? null
        } catch { return null }
      },
    }, secure => {
      secure.once('close', () => socket.destroy())
      if (!ticket || !secure.isSessionReused() || secure.alpnProtocol !== 'h2') return secure.destroy()
      serve(secure, ticket)
    })
    server.on('tlsClientError', (_err, secure) => {
      if (ticket) pairing.failed(ticket)
      secure.destroy()
      socket.destroy()
    })
    server.emit('connection', socket)
  })
}

function tunnel(config: ReceiverConfig, signal: AbortSignal) {
  const url = transferUrl(config.address)
  const transport = url.protocol === 'https:' ? https : http
  return new Promise<Socket>((resolve, reject) => {
    const request = transport.get(url, { agent: false, signal, headers: { Connection: 'Upgrade', Upgrade: upgrade, [marker]: protocol } })
    request.on('error', () => reject(invalid(networkError)))
    request.once('response', response => {
      const disabled = response.statusCode === 428 && response.headers[marker] === protocol
      response.destroy()
      reject(disabled ? new SourceSyncDisabled() : invalid(response.statusCode === 409 ? busy : unsupported))
    })
    request.once('upgrade', (res, socket, head) => {
      if (res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== upgrade || res.headers[marker] !== protocol || head.length) {
        socket.destroy(); reject(invalid(unsupported)); return
      }
      resolve(socket as Socket)
    })
  })
}

function makeClient(socket: tls.TLSSocket, denied: string) {
  const session = http2.connect('https://pictelier-sync.invalid', { createConnection: () => socket, settings: { enablePush: false } })
  session.on('error', () => socket.destroy())
  const close = () => { session.destroy(); socket.destroy() }
  async function call(name: string, data: object, signal: AbortSignal, timeout = 8000): Promise<Response> {
    signal.throwIfAborted()
    if (session.closed || session.destroyed) throw invalid(networkError)
    const stream = session.request({ ':method': 'POST', ':path': '/' + name, [marker]: protocol, 'content-type': controlType })
    stream.on('error', () => {})
    const cancel = () => stream.close(http2.constants.NGHTTP2_CANCEL)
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
        if (status === 423 && name === 'session' && h[marker] === protocol) throw new WindowClosed(Number(h['retry-after']) * 1000)
        if (status === 425 && name === 'session' && h[marker] === protocol) throw new SourceBusy()
        if (status === 428 && name === 'session' && h[marker] === protocol) throw new SourcePaused()
        throw invalid(status === 403 ? denied : status === 409 ? busy : unsupported)
      }
      if (name === 'snapshot' || name === 'media') {
        if (h['content-type'] !== transferType) { cancel(); throw invalid(unsupported) }
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { headers: { 'Content-Type': transferType } })
      }
      if (h['content-type'] !== controlType) { cancel(); throw invalid(unsupported) }
      const value = await readControl(stream).catch(() => { throw invalid(networkError) })
      return Response.json(value)
    } finally { clearTimeout(timer) }
  }
  return { call, close }
}

export async function connectChannel(app: Context, config: ReceiverConfig, credential: string | Grant, signal: AbortSignal) {
  const local = identity(app)
  const saved = typeof credential !== 'string' ? credential : null
  if (saved && saved.receiver !== local.fingerprint) throw invalid(rejected)
  const name = saved?.id ?? 'pair'
  const key = typeof credential === 'string' ? pairKey(credential) : Buffer.from(credential.secret, 'hex')
  const denied = saved ? rejected : invalidCode
  const limit = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const raw = await tunnel(config, limit)
  let client: ReturnType<typeof makeClient> | undefined
  try {
    const socket = tls.connect({ ...options, ALPNProtocols: ['h2'], socket: raw, pskCallback: () => ({ identity: name, psk: key }) })
    socket.on('error', () => socket.destroy())
    await once(socket, 'secureConnect', { signal: limit }).catch(error => {
      throw invalid(/PSK|HANDSHAKE_FAILURE|DECRYPT_ERROR/.test(error?.code ?? '') ? denied : networkError)
    })
    if (!socket.authorized || !socket.isSessionReused() || socket.getPeerCertificate()?.raw || socket.alpnProtocol !== 'h2') throw invalid(denied)
    const channel = channelProof(socket, config, name)
    client = makeClient(socket, denied)
    const response = await client.call('hello', { config, proof: channel.sign(local, undefined, undefined, undefined, syncVersion), appVersion: syncVersion }, limit)
    const rawAnswer: unknown = await response.json()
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
    return { ...client, grant, sourceVersion: parsed.data.appVersion }
  } catch (error) {
    client?.close()
    raw.destroy()
    throw error instanceof Error && 'statusCode' in error ? error : invalid(networkError)
  }
}
