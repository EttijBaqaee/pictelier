// Build the server first. Only synthetic records, disposable directories and loopback sockets.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Transform } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AppDatabase } from '../../server/dist/lib/db.js'
import { hashSecret } from '../../server/dist/lib/auth.js'
import { encryptText } from '../../server/dist/lib/crypto.js'
import { stageDelta, transferType } from '../../server/dist/lib/instanceTransfer.js'

const project = fileURLToPath(new URL('../../', import.meta.url))
const parent = await realpath(tmpdir()), work = await mkdtemp(path.join(parent, 'pictelier-sync-'))
const sha = x => createHash('sha256').update(x).digest('hex')
const local = '127.0.0.1', api = '/api/admin/instance-sync/', children = [], sockets = new Set()
const proxy = http.createServer(), count = 529
let glitch = true, slow = 0, hops = 0, cut = false
const deadline = AbortSignal.timeout(168000)
async function listen(server, host = local) {
  server.listen(0, host); await once(server, 'listening'); return server.address().port
}
async function until(check, ms = 12000) {
  const end = Date.now() + ms
  do {
    deadline.throwIfAborted()
    const result = await check()
    if (result) return result
    await delay(100)
  } while (Date.now() < end)
  throw Error('Timed out: ' + check.toString().slice(0, 130))
}
function image(i) {
  const buf = Buffer.alloc(i === 0 ? 625 * 1024 : i === 1 ? 10 * 1024 * 1024 : 49152, i % 251)
  buf.writeUInt32BE(i); return buf
}
function insert(db, id, owner, size, digest) {
  const now = new Date().toISOString()
  db.sqlite.prepare(`INSERT INTO tasks(id,prompt,status,progress_percent,current_step,params_json,created_at,updated_at,owner_kind,owner_usage_code_id)
    VALUES (?,?,'succeeded',100,'succeeded','{}',?,?,?,?)`).run(id, 'synthetic ' + id, now, now, owner ? 'usage_code' : 'admin', owner)
  db.sqlite.prepare(`INSERT INTO task_images(id,task_id,kind,file_path,mime_type,bytes,sha256,created_at,sort_order)
    VALUES (?,?,'output',?,'image/png',?,?,?,0)`).run('im-' + id, id, 'outputs/' + id + '.png', size, digest, now)
}
async function instance(name, host) {
  const data = path.join(work, name), media = path.join(data, 'media', 'outputs')
  await mkdir(media, { recursive: true })
  const secret = randomUUID(), password = randomUUID(), code = randomUUID()
  const db = new AppDatabase(path.join(data, 'app.db'))
  try {
    db.setDistributionSettings({ ...db.getDistributionSettings(), enabled: true })
    db.createUsageCode({ id: 'owner', name: 'tester', codeHash: hashSecret(code, secret), codeEncrypted: encryptText(code, secret), imageQuota: null })
    for (const id of ['mine','private']) {
      const bytes = Buffer.from(id)
      insert(db, name + id, id === 'mine' ? 'owner' : null, bytes.length, sha(bytes))
      await writeFile(path.join(media, name + id + '.png'), bytes)
    }
    if (name === 'from') {
      for (let i = 0; i < count; i++) {
        const bytes = image(i === 4 ? 3 : i)
        insert(db, 'art' + i, null, bytes.length, sha(bytes))
        if (i !== 528) await writeFile(path.join(media, `art${i}.png`), bytes)
      }
    } else db.setAppSetting('pause_submissions', true)
  } finally { db.sqlite.close() }
  const picker = net.createServer(), port = await listen(picker, host)
  await new Promise(resolve => picker.close(resolve))
  const endpoint = `http://${host === '::1' ? '[::1]' : host}:${port}`
  const proc = spawn(process.execPath, [path.join(project, 'server/dist/index.js')], {
    cwd: work, stdio: ['ignore','ignore','inherit'], windowsHide: true, signal: deadline, env: {
      PATH: process.env.PATH, TEMP: work, TMP: work, TMPDIR: work, HOST: host, PORT: String(port), DATA_DIR: data,
      WEB_DIST_DIR: path.join(project,'dist'), APP_SECRET: secret, ADMIN_PASSWORD: password, APP_BASE_PATH: 'gallery',
      ALLOW_SYNC_SOURCE: 'yes', SYNCSERVER_BASE_PATH: 'transfer', NODE_ENV: 'production',
    },
  })
  children.push(proc); proc.on('error', () => {})
  proc.on('exit', code => { if (code) console.error('Isolated service exit', name, code) })
  const request = (route, body, cookie, signal) => fetch(endpoint + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: JSON.stringify(body), signal: AbortSignal.any([deadline, signal ?? AbortSignal.timeout(90000)]) })
  await until(async () => {
    if (proc.exitCode !== null) throw Error('Isolated server exited ' + proc.exitCode)
    return request('/health', undefined, '', AbortSignal.timeout(1200)).then(r => r.ok, () => false)
  })
  async function signIn(user = false) {
    const response = await request('/api/auth/' + (user ? 'code' : 'admin') + '/login', user ? { code } : { password })
    assert.equal(response.status, 200, 'login ' + name)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const admin = await signIn()
  const read = async (route, body, expected = 200, signal) => {
    const res = await request(route.startsWith('/') ? route : api + route, body, admin, signal)
    const obj = await res.json()
    assert.equal(res.status, expected, `${route}: ${res.status} ${obj.message ?? ''}`)
    return obj
  }
  return { name, data, media, port, admin, request, signIn, read, state: async () => (await read('/api/auth/status')).maintenance }
}
async function permissions(app) {
  const user = await app.signIn(true)
  const status = await (await app.request('/api/auth/status', undefined, user)).json()
  assert(status.syncActive && status.submissionsPaused && status.role === 'user')
  assert(!status.maintenance.sync && !status.maintenance.syncId && !status.maintenance.canStop && !status.maintenance.jobId)
  assert.equal(status.maintenance.totalBytes, 0); assert.equal(status.maintenance.processedFiles, 0)
  assert.equal((await app.request(api + 'slots', undefined, user)).status, 403)
  assert.equal((await app.request(api + 'stop', {}, user)).status, 403)
  assert.equal((await app.request('/api/tasks', {}, user)).status, 503)
  assert.equal((await app.request('/api/tasks', undefined, user)).status, 200)
  const mine = await app.request(`/media/outputs/${app.name}mine.png`, undefined, user)
  assert.equal(await mine.text(), 'mine')
  assert([403,404].includes((await app.request(`/media/outputs/${app.name}private.png`, undefined, user)).status))
  assert((await app.request('/api/auth/logout', {}, user)).ok)
  assert((await app.request(`/media/outputs/${app.name}private.png`, undefined, app.admin)).ok)
}
async function suffixTest() {
  const db = new AppDatabase(':memory:'), reads = [], signal = new AbortController().signal
  const files = ['abcd','efgh','ijkl'].map((body,i) => ({ filePath: `${i}.png`, bytes: body.length, sha256: sha(body), taskId: String(i) }))
  const staging = path.join(work, 'suffix')
  try {
    await stageDelta(db, work, { canRetry: true, ready: new Set(), notify() {}, save: signal,
      requestMedia: async (indexes,retry) => {
        reads.push([indexes,retry]); return new Response(retry ? 'efghijkl' : 'abcdef', { headers: { 'content-type': transferType } })
      } }, files, new Map(files.map(x => [x.filePath,x.filePath])), staging, () => {}, signal)
    assert.deepEqual(reads, [[[0,1,2],false],[[1,2],true]])
    assert.equal(await readFile(path.join(staging,'1.png'),'utf8'), 'efgh')
    console.log('PASS truncated body: retry only unverified suffix')
  } finally { db.sqlite.close() }
}
try {
  await suffixTest()
  let sourceHost = '::1'
  const probe = net.createServer()
  try {
    await listen(probe, sourceHost)
    await new Promise(resolve => probe.close(resolve))
  } catch (error) {
    if (process.platform !== 'linux' || !['EADDRNOTAVAIL','EAFNOSUPPORT'].includes(error.code)) throw error
    console.log('SKIP IPv6 loopback unavailable in Linux network namespace:', error.code)
    sourceHost = local
  }
  const source = await instance('from', sourceHost), receiver = await instance('to', local)
  const cache = (await receiver.read('/api/auth/status')).cacheIdentity
  proxy.on('upgrade', (req, client, head) => {
    const media = req.url === '/transfer/syncserver'
    if (media) hops++
    if (media && glitch) { glitch = false; client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return }
    const upstream = net.connect(source.port, sourceHost)
    for (const s of [client,upstream]) {
      sockets.add(s); s.on('error', () => s.destroy()); s.on('close', () => { sockets.delete(s); client.destroy(); upstream.destroy() })
    }
    upstream.write(`GET ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k,v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n')
    if (head.length) upstream.write(head)
    client.pipe(upstream)
    let total = 0
    upstream.pipe(new Transform({ transform(bytes, _, next) {
      total += bytes.length
      if (media && cut && total > 1500000) { cut = false; client.destroy(); upstream.destroy(); next(); return }
      // Limit bytes/ms, not chunks/ms: Linux can coalesce into 64 KiB reads.
      if (media && slow && total > 200000) setTimeout(next, Math.ceil(bytes.length / slow), null, bytes)
      else next(null, bytes)
    } })).pipe(client)
  })
  const address = `http://${local}:${await listen(proxy)}/gallery/`
  const schedule = { window: { start: '23:59', end: '00:01' } }
  const initial = { slot: 2, address, enabled: true, interval: { unit: 'hours', minutes: 30 } }
  const manual = { slot: 2, address, enabled: false }
  const { code } = await source.read('issue', { schedule, includeUsers: false })
  const [paired] = await receiver.read('slots', { ...initial, code })
  assert(paired.paired && paired.enabled && !paired.channelUnavailable && hops === 2)
  assert.deepEqual(await receiver.read('inbox'), []); assert.deepEqual(await source.read('inbox'), [])
  console.log(`PASS IPv4 proxy to ${sourceHost === local ? 'IPv4' : 'IPv6'} source; first data hop 502, fresh pass, single-use pairing retained`)
  const { grants: [grant] } = await source.read('grants')
  const update = { id: grant.id, revision: 0, automatic: false, schedule: { window: { start: '21:00', end: '03:00' } } }
  await source.read('policy', update); await source.read('policy', update, 400)
  const failed = await receiver.read('start', initial, 400)
  assert.match(failed.message, /来源媒体文件缺失.*清单第/, failed.message)
  const [blocked] = await receiver.read('slots')
  assert(!blocked.automatic && !blocked.enabled && !blocked.cooldownUntil && !blocked.nextAt)
  assert.equal(blocked.latest.status,'failed'); assert.equal(blocked.latest.trigger,'manual')
  assert.deepEqual(blocked.schedule, update.schedule)
  assert.equal((await source.state()).syncId, blocked.latest.id)
  assert.match((await source.state()).message, /ENOENT/)
  await receiver.read('slots', { ...initial, planRevision: blocked.planRevision }, 409)
  console.log('PASS masked read failure on both peers; policy applied, manual retained, no failure cooldown')
  await writeFile(path.join(source.media,'art528.png'), image(528))
  cut = true
  await receiver.read('start', manual, 400)
  await until(async () => !(await source.state()).active)
  assert(!(await receiver.read('slots'))[0].cooldownUntil)
  assert.equal((await source.state()).phase, 'failed')
  console.log('PASS tunnel cut detected on both peers')
  slow = 1350
  let unexpected
  const live = async () => { if (unexpected) throw unexpected; const s = await receiver.state(); return s.active && s.sync?.bytes > 1000000 && s }
  const pending = receiver.read('start', manual)
  pending.catch(e => { unexpected = e })
  const running = await until(live)
  await receiver.read('stop', { jobId: running.jobId, syncId: running.syncId, mode: 'discard' }, 202)
  assert((await pending).discarded)
  assert.equal((await receiver.state()).phase,'cancelled')
  assert(!(await receiver.read('slots'))[0].cooldownUntil)
  assert(!(await readdir(receiver.data)).some(x => x.startsWith('backup-restore-work-')))
  console.log('PASS interrupted tunnel and explicit discard release both leases without cooldown or staging residue')
  const observer = new AbortController(), at = Date.now()
  const watching = receiver.read('start', manual, 200, observer.signal).catch(e => { if (!observer.signal.aborted) throw e })
  watching.catch(e => { unexpected = e })
  const state = await until(live)
  observer.abort(); await watching
  assert.equal(state.sync.slot, 2); assert.equal(state.sync.trigger, 'manual')
  assert.equal(state.progressPercent, Math.floor(100 * state.sync.bytes / state.sync.plan.neededBytes))
  assert.equal(state.sync.plan.allFiles,count + 1); assert.equal(state.sync.plan.reusedFiles,2)
  assert.equal(state.sync.plan.neededFiles,count - 1)
  await Promise.all([permissions(source), permissions(receiver)])
  await source.read('policy', { ...update, revision: 1, automatic: true })
  await delay(Math.max(0, 19100 - (Date.now() - at)))
  const still = await receiver.state()
  assert(still.active && still.sync.bytes > state.sync.bytes && still.progressPercent < 100, still.message)
  slow = 0
  const completed = await until(async () => { const s = await receiver.state(); return !s.active && s }, 40000)
  assert.equal(completed.phase, 'completed', completed.message); assert.equal(completed.progressPercent,100)
  assert(completed.sync.committed && completed.sync.confirmed && completed.sync.cooldown)
  assert.equal(completed.processedBytes,completed.totalBytes); assert.equal(completed.processedFiles,completed.totalFiles)
  assert.equal((await source.state()).syncId,completed.syncId)
  assert((await receiver.read('/api/auth/status')).submissionsPaused)
  assert.equal((await receiver.read('/api/auth/status')).cacheIdentity, cache, 'sync must not reset draft storage')
  const [slot] = await receiver.read('slots')
  assert.equal(slot.latest.id,completed.syncId); assert(!slot.enabled && slot.cooldownUntil > Date.now())
  await receiver.read('start',manual,429)
  await until(async () => {
    const [updated] = await receiver.read('slots')
    return updated.automatic && !updated.enabled && !updated.nextAt
  }, 40000)
  assert((await receiver.read('inbox')).some(msg => msg.slot === 2 && msg.reason === 'policy'))
  console.log('PASS source permission restored via idle poll without re-enabling a schedule or resetting drafts')
  assert.equal(await readFile(path.join(receiver.media,'toprivate.png'),'utf8'),'private')
  const db = new AppDatabase(path.join(receiver.data,'app.db'))
  try {
    const rows = db.sqlite.prepare('SELECT file_path,sha256 FROM task_images').all()
    assert.equal(rows.length, count + 3)
    for (const row of rows) assert.equal(sha(await readFile(path.join(receiver.data,'media',row.file_path))),row.sha256)
  } finally { db.sqlite.close() }
  console.log(`PASS ${count} synthetic media over throttled proxy, ${completed.totalBytes} delta bytes, every hash verified; observer closed, login/logout, access limits, progress, manual pause and cooldown`)
} finally {
  for (const s of sockets) s.destroy()
  if (proxy.listening) await new Promise(resolve => proxy.close(resolve))
  await Promise.all(children.map(async p => {
    if (p.exitCode !== null || p.signalCode !== null) return
    const exited = once(p,'exit'); p.kill('SIGTERM'); await exited
  }))
  assert.equal(path.dirname(work),parent); assert(path.basename(work).startsWith('pictelier-sync-'))
  await rm(work, { recursive: true, force: true, maxRetries: 3 })
}
