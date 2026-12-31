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
import { SyncBandwidth } from '../../server/dist/lib/syncBandwidth.js'

const project = fileURLToPath(new URL('../../', import.meta.url))
const parent = await realpath(tmpdir()), work = await mkdtemp(path.join(parent, 'pictelier-sync-'))
const sha = x => createHash('sha256').update(x).digest('hex')
const local = '127.0.0.1', api = '/api/admin/instance-sync/', children = [], sockets = new Set()
const large = process.argv.includes('--large')
const groupSize = large && process.argv.includes('--grouped') ? 4 : 1
const proxy = http.createServer(), count = large ? 10647 : 529
let glitch = true, slow = 0, hops = 0, cuts = [], dropped = 0, mutate
let hold = 0, conflicts = 0, tunnelBytes = 0, transientFailures = 0
const deadline = AbortSignal.timeout(large ? 265000 : 168000)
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
  const buf = Buffer.alloc(large ? (i >= count-400 ? 2*1024*1024 : 2048) : i === 0 ? 625 * 1024 : i === count-1 ? 10 * 1024 * 1024 : 49152, i % 251)
  buf.writeUInt32BE(i); return buf
}
function insert(db, id, owner, size, digest, task = id, order = 0) {
  // Put the same 10 MiB file first for repeated mid-file cuts.
  const now = new Date(!large && id === 'art' + (count-1) ? Date.now() + 10000 : Date.now()).toISOString()
  if (order === 0) db.sqlite.prepare(`INSERT INTO tasks(id,prompt,status,progress_percent,current_step,params_json,created_at,updated_at,owner_kind,owner_usage_code_id)
    VALUES (?,?,'succeeded',100,'succeeded','{}',?,?,?,?)`).run(id, 'synthetic ' + id, now, now, owner ? 'usage_code' : 'admin', owner)
  db.sqlite.prepare(`INSERT INTO task_images(id,task_id,kind,file_path,mime_type,bytes,sha256,created_at,sort_order)
    VALUES (?,?,'output',?,'image/png',?,?,?,?)`).run('im-' + id, task, 'outputs/' + id + '.png', size, digest, now, order)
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
      db.sqlite.exec('BEGIN')
      db.sqlite.prepare(`INSERT INTO tasks(id,prompt,status,progress_percent,current_step,params_json,created_at,updated_at,owner_kind,error_message)
        VALUES (?,?,'failed',100,'failed','{}',?,?,'admin',?)`).run(randomUUID(), 'failure-code-test', new Date().toISOString(), new Date().toISOString(),
          'HTTP 429 - rate_limit_exceeded | body: synthetic-private')
      for (let i = 0; i < count; i++) {
        const bytes = image(i === 4 ? 3 : i)
        const order = i % groupSize
        insert(db, 'art' + i, null, bytes.length, sha(bytes), 'art' + (i - order), order)
        if (large || i !== count - 1) await writeFile(path.join(media, `art${i}.png`), bytes)
      }
      db.sqlite.exec('COMMIT')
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
  assert.equal((await app.request(api + 'upload-limit', { uploadMiB: 0 }, user)).status, app.name === 'from' ? 403 : 503)
  assert.equal((await app.read('grants')).uploadMiB,5)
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
    const empty = path.join(work,'first-byte')
    await stageDelta(db,work,{ canRetry:true,ready:new Set(),notify(){},save:signal,
      requestMedia:async (_,retry) => new Response(retry ? 'abcd' : '', {headers:{'content-type':transferType}})
    },files.slice(0,1),new Map([['0.png','0.png']]),empty,()=>{},signal)
    assert.equal(await readFile(path.join(empty,'0.png'),'utf8'),'abcd')
    const offsets = [], wire = [], ready = new Set()
    const resume = { canRetry: true, canResume: true, ready, save: signal, notify() {},
      wire: (_, bytes) => wire.push(bytes),
      requestMedia: async (indexes, retry, offset) => {
        offsets.push([indexes, retry, offset])
        return new Response(['abcdef','g','hijkl'][offsets.length-1], {headers:{'content-type':transferType}})
      } }
    const mapping = new Map(files.map(x => [x.filePath, x.filePath]))
    await stageDelta(db, work, resume, files, mapping, path.join(work,'resume'), () => {}, signal)
    assert.deepEqual(offsets, [[[0,1,2],false,0], [[1,2],true,2], [[1,2],true,3]])
    assert.equal(await readFile(path.join(work,'resume','1.png'),'utf8'), 'efgh')
    assert.deepEqual([...ready], ['0','1','2']); assert(wire.every((n,i) => i === 0 || n >= wire[i-1]))
    const corrupt = new Set()
    await assert.rejects(stageDelta(db, work, { ...resume, ready: corrupt, requestMedia: async (_, retry) =>
      new Response(retry ? 'xx' : 'ab', {headers:{'content-type':transferType}}) }, files.slice(0,1), mapping,
      path.join(work,'bad-resume'), () => {}, signal), /校验失败/)
    assert.equal(corrupt.size,0)
    console.log('PASS byte offsets 2 and 3, stable progress, full digest and corruption rejection')
    console.log('PASS truncated body: retry only unverified suffix')
  } finally { db.sqlite.close() }
}
async function bandwidthTest() {
  const db = new AppDatabase(':memory:'), ctrl = new AbortController()
  try {
    const limiter = new SyncBandwidth(db)
    assert.equal(limiter.uploadMiB, 5)
    const start = performance.now()
    async function drain() {
      let bytes = 0
      for await (const part of limiter.pace([Buffer.alloc(2621440)], ctrl.signal)) bytes += part.length
      assert.equal(bytes, 2621440)
    }
    await Promise.all([drain(), drain()])
    const elapsed = performance.now() - start
    assert(elapsed >= 980 && elapsed < 3000, `5 MiB elapsed ${elapsed}`)
    limiter.set(0); assert.equal(new SyncBandwidth(db).uploadMiB, 0)
    limiter.set(.001); assert.equal(new SyncBandwidth(db).uploadMiB, .001)
    const low = drain(); ctrl.abort(); await assert.rejects(low)
    console.log(`PASS 5 MiB across two concurrent senders in ${Math.round(elapsed)} ms; persistence, explicit unlimited, low-speed cancellation`)
  } finally { db.sqlite.close() }
}
async function largePlan() {
  const db = new AppDatabase(':memory:'), signal = deadline, staging = path.join(work,'large')
  const files = Array.from({length:10647},(_,i) => ({filePath:`${i}.png`,bytes:5,sha256:sha(String(i).padStart(5,'0')),taskId:String(i)}))
  let requests = 0, received = 0
  try {
    await stageDelta(db, work, { ready:new Set(), save:signal, notify() {}, canRetry:true,
      requestMedia:async indexes => {
        requests++; assert(indexes.length <= 128 && indexes[0] === received)
        return new Response(indexes.map(n => String(n).padStart(5,'0')).join(''), {headers:{'content-type':transferType}})
      } },files,new Map(files.map(f => [f.filePath,f.filePath])),staging,p => {received=p.processedFiles},signal)
    assert.equal(received,10647);assert.equal(requests,84)
    console.log(`PASS ${received} synthetic records in ${requests} batches; every staged digest validated`)
  } finally { db.sqlite.close() }
}
try {
  await bandwidthTest()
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
    if (media && transientFailures) { transientFailures--; client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return }
    if (media && glitch) { glitch = false; client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return }
    const upstream = net.connect(source.port, sourceHost)
    let stranded = false
    for (const s of [client,upstream]) {
      sockets.add(s); s.on('error', () => s.destroy()); s.on('close', () => {
        sockets.delete(s); client.destroy(); if (!stranded || s === upstream) upstream.destroy()
      })
    }
    upstream.write(`GET ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k,v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n')
    if (head.length) upstream.write(head)
    client.pipe(upstream)
    let total = 0
    upstream.pipe(new Transform({ transform(bytes, _, next) {
      if (!total && bytes.toString('ascii',0,12) === 'HTTP/1.1 409') conflicts++
      total += bytes.length
      if (media) tunnelBytes += bytes.length
      if (media && total > cuts[0]) {
        if (large) console.log('Forced disconnection, tunnel bytes',total)
        cuts.shift(); dropped++
        if (hold) {
          // A proxy may close the receiver-facing leg well before the source
          // sees EOF. Leave its socket open, without forwarding any heartbeats.
          stranded = true; client.unpipe(upstream); upstream.unpipe(); upstream.pause()
          setTimeout(() => upstream.destroy(), hold).unref(); hold = 0
        } else upstream.destroy()
        client.destroy(); mutate?.(); next(); return
      }
      // Limit bytes/ms, not chunks/ms: Linux can coalesce into 64 KiB reads.
      if (media && slow && total > 200000) setTimeout(next, Math.ceil(bytes.length / slow), null, bytes)
      else next(null, bytes)
    } })).pipe(client)
  })
  const address = `http://${local}:${await listen(proxy)}/gallery/`
  const schedule = { window: { start: '23:59', end: '00:01' } }
  const initial = { slot: 2, address, enabled: true, interval: { unit: 'hours', minutes: 30 } }
  const manual = { slot: 2, address, enabled: false }
  const tagged = { timeZone: 'UTC', window: { start: '15:59', end: '16:01' } }
  await source.read('issue', { schedule: { ...tagged, timeZone: 'local' } }, 400)
  const { code } = await source.read('issue', { schedule: tagged, includeUsers: false })
  assert.deepEqual((await source.read('grants')).pending.scheduleUtc, tagged)
  const [paired] = await receiver.read('slots', { ...initial, code })
  assert(paired.paired && paired.enabled && !paired.channelUnavailable && hops === 2)
  assert.deepEqual(paired.schedule, schedule)
  assert.deepEqual(paired.scheduleUtc, tagged)
  const atPair = hops
  await receiver.read('refresh-policy', { ...initial, address: address + 'draft/' }, 400)
  const [checked] = await receiver.read('refresh-policy', initial)
  assert.deepEqual(checked.schedule, schedule); assert.equal(checked.planRevision,paired.planRevision)
  assert.equal(hops, atPair); assert(!checked.cooldownUntil && !checked.latest)
  assert.deepEqual(await receiver.read('inbox'), []); assert.deepEqual(await source.read('inbox'), [])
  console.log(`PASS IPv4 proxy to ${sourceHost === local ? 'IPv4' : 'IPv6'} source; first data hop 502, fresh pass, single-use pairing retained`)
  const { grants: [grant], uploadMiB } = await source.read('grants')
  assert.equal(uploadMiB,5)
  for (const bad of [null, -1, '0', 0.0001, 1025]) await source.read('upload-limit',{uploadMiB:bad},400)
  assert.equal((await source.read('upload-limit',{uploadMiB:0})).uploadMiB,0)
  await source.read('upload-limit',{uploadMiB:5})
  const update = { id: grant.id, revision: 0, automatic: false, schedule: { window: { start: '21:00', end: '03:00' } } }
  assert.deepEqual(grant.scheduleUtc, tagged)
  const overnightUtc = { timeZone: 'UTC', window: { start: '13:00', end: '19:00' } }
  await source.read('policy', { ...update, schedule: overnightUtc }); await source.read('policy', update, 400)
  let unexpected
  const live = async () => { if (unexpected) throw unexpected; const s = await receiver.state(); return s.active && s.sync?.bytes > 1000000 && s }
  async function interruptedRuns() {
    const [policy] = await receiver.read('refresh-policy', initial)
    assert.deepEqual(policy.schedule.window,{start:'21:00',end:'03:00'})
    assert.deepEqual(policy.scheduleUtc, overnightUtc)
    assert(!policy.automatic && !policy.enabled && !policy.latest && !policy.cooldownUntil)
    assert.equal(hops, atPair); assert(!(await source.state()).active)
    console.log('PASS receiver reads overnight source window with timers off, no media hop, lease or cooldown')
    const [notice] = await receiver.read('inbox')
    assert.equal(notice.reason, 'policy')
    const ids = [notice.id]
    await receiver.read('inbox/delete', { ids: [], readOnly: true }, 400)
    await receiver.read('inbox/delete', { ids: [...ids, randomUUID()], readOnly: false }, 400)
    const user = await receiver.signIn(true)
    assert.equal((await receiver.request(api + 'inbox/delete', { ids, readOnly: false }, user)).status,403)
    assert.deepEqual(await receiver.read('inbox/delete', { ids, readOnly: true }), [notice])
    assert.equal((await receiver.read('inbox/read', { ids }))[0].read, true)
    assert.deepEqual(await receiver.read('inbox/delete', { ids, readOnly: true }), [])
    assert.equal((await receiver.read('/api/auth/status')).unreadSyncMessages,0)
    console.log('PASS inbox admin controls, read-only scope, delete and unread badge')
    const failed = await receiver.read('start', manual, 400)
    assert.match(failed.message, /来源媒体文件缺失.*清单第/, failed.message)
    const [blocked] = await receiver.read('slots')
    assert(!blocked.automatic && !blocked.enabled && !blocked.cooldownUntil && !blocked.nextAt)
    assert.equal(blocked.latest.status,'failed'); assert.equal(blocked.latest.trigger,'manual')
    assert.deepEqual(blocked.schedule, update.schedule)
    assert.equal((await source.state()).syncId, blocked.latest.id)
    assert.match((await source.state()).message, /ENOENT/)
    await receiver.read('slots', { ...initial, planRevision: blocked.planRevision }, 409)
    console.log('PASS masked read failure on both peers; policy applied, manual retained, no failure cooldown')
    await writeFile(path.join(source.media,`art${count-1}.png`), image(count-1))
    // Subsequent tunnels deliver less than one recovery checkpoint. The
    // old 1.5 MiB cuts are now successful forward progress, exercised below.
    cuts = [1500000,32000,32000]
    const broken = await receiver.read('start', manual, 400)
    assert.match(broken.message,/清单第/)
    assert.equal(dropped,3)
    await until(async () => !(await source.state()).active)
    assert(!(await receiver.read('slots'))[0].cooldownUntil)
    assert.equal((await source.state()).phase, 'failed')
    console.log('PASS persistent tunnel failure bounded without cooldown')
    cuts = [1500000]
    mutate = () => {
      const db = new AppDatabase(path.join(source.data,'app.db'))
      try { db.sqlite.prepare("UPDATE tasks SET prompt='changed' WHERE id='art10'").run() } finally { db.sqlite.close() }
    }
    const changed = await receiver.read('start', manual, 400)
    mutate = undefined; assert.match(changed.message,/来源清单已变化/)
    assert.equal((await readdir(receiver.media)).length,2)
    console.log('PASS changed snapshot after disconnection rejected without import')
    hold = 4500; cuts = [1500000]
    const stopped = receiver.read('start', manual, 400)
    stopped.catch(e => { unexpected = e })
    await until(async () => (await receiver.state()).sync?.stage === '等待来源释放连接')
    const sender = await source.state()
    await source.read('stop', { jobId: sender.jobId, syncId: sender.syncId, mode: 'force' }, 202)
    assert.match((await stopped).message, /管理员已中止/)
    assert.equal((await readdir(receiver.media)).length,2)
    assert(!(await receiver.read('slots'))[0].cooldownUntil)
    console.log('PASS source admin stop during a stranded tunnel blocks reopening the same sync ID')
    slow = 1350
    const pending = receiver.read('start', manual)
    pending.catch(e => { unexpected = e })
    const running = await until(live, large ? 45000 : 12000)
    await source.read('upload-limit',{uploadMiB: .25})
    assert.equal((await source.read('grants')).uploadMiB,.25)
    await source.read('upload-limit',{uploadMiB: 5})
    await receiver.read('stop', { jobId: running.jobId, syncId: running.syncId, mode: 'discard' }, 202)
    assert((await pending).discarded)
    assert.equal((await receiver.state()).phase,'cancelled')
    assert(!(await receiver.read('slots'))[0].cooldownUntil)
    assert(!(await readdir(receiver.data)).some(x => x.startsWith('backup-restore-work-')))
    console.log('PASS interrupted tunnel and explicit discard release both leases without cooldown or staging residue')
  }
  if (!large) await interruptedRuns()
  const before = dropped, priorConflicts = conflicts
  hold = 4500
  tunnelBytes = 0
  if (!large) mutate = () => { transientFailures = 2; mutate = undefined }
  cuts = large ? [720 * 1024 * 1024, 38 * 1024 * 1024] : [3500000, 1500000, 1500000, 1500000, 8000000, ...Array(11).fill(1400000)]
  const expectedCuts = cuts.length
  const observer = new AbortController(), at = Date.now()
  const watching = receiver.read('start', large ? initial : manual, 200, observer.signal).catch(e => { if (!observer.signal.aborted) throw e })
  watching.catch(e => { unexpected = e })
  const state = await until(live,large ? 45000 : 12000)
  observer.abort(); await watching
  assert.equal(state.sync.slot, 2); assert.equal(state.sync.trigger, 'manual')
  assert.equal(state.progressPercent, Math.floor(100 * state.sync.bytes / state.sync.plan.neededBytes))
  assert.equal(state.sync.plan.allFiles,count + 1); assert.equal(state.sync.plan.reusedFiles,2)
  assert.equal(state.sync.plan.neededFiles,count - 1)
  await Promise.all([permissions(source), permissions(receiver)])
  await source.read('policy', { ...update, revision: 1, automatic: true })
  await delay(large ? 1200 : Math.max(0, 19100 - (Date.now() - at)))
  const still = await receiver.state()
  assert(still.active && still.sync.bytes > state.sync.bytes && still.progressPercent < 100, JSON.stringify([still.message,still.sync]))
  slow = 0
  // Exercise changing a live limit, then leave the remaining test time for
  // transport recovery, the real database merge and a full post-commit read.
  if (large) assert.equal((await source.read('upload-limit', { uploadMiB: 0 })).uploadMiB, 0)
  let mark = 0, files = 0, stage = '', previousBytes = still.sync.bytes
  const completed = await until(async () => {
    const s = await receiver.state()
    assert(s.sync.bytes >= previousBytes, `receiver rewound ${previousBytes} -> ${s.sync.bytes}`)
    previousBytes = s.sync.bytes
    if (large && (s.sync.bytes > mark || s.sync.files >= files || stage !== s.sync.stage || !s.active)) {
      stage = s.sync.stage
      console.log(`${Date.now() - at} ms`, stage, 'MiB', Math.round(s.sync.bytes / 1048576), 'verified', s.sync.files, 'retries', s.sync.retries)
      mark = s.sync.bytes + 96 * 1048576
      files = s.sync.files + 1000
    }
    return !s.active && s
  },large ? 210000 : 70000)
  assert.equal(completed.phase, 'completed', completed.message); assert.equal(completed.progressPercent,100)
  assert(completed.sync.committed && completed.sync.confirmed && completed.sync.cooldown)
  assert.equal(completed.syncId, state.syncId); assert.equal(cuts.length,0); assert(completed.sync.retries >= 2)
  assert.equal(dropped - before,expectedCuts)
  assert(conflicts > priorConflicts, 'did not exercise a stale lease at the source')
  console.log(`PASS ${expectedCuts} tunnel cuts, ${conflicts - priorConflicts} busy admissions, same sync ID and confirmed commit`)
  assert.equal(completed.processedBytes,completed.totalBytes); assert.equal(completed.processedFiles,completed.totalFiles)
  const sent = await source.state()
  assert.equal(sent.syncId,completed.syncId)
  assert.equal(sent.processedBytes,completed.totalBytes); assert.equal(sent.processedFiles,completed.totalFiles)
  assert(!transientFailures && !(await source.read('inbox')).some(item => item.reason === 'channel-source'))
  assert(tunnelBytes < completed.totalBytes * 1.10, `unexpected retransmission: ${tunnelBytes} vs ${completed.totalBytes}`)
  console.log(`PASS sender and receiver agree: ${sent.processedBytes} bytes, ${sent.processedFiles} files; tunnel including overhead: ${tunnelBytes}, no outage mail`)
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
  const [single] = await receiver.read('inbox')
  assert(!(await receiver.read('inbox/delete', { ids: [single.id], readOnly: false })).some(msg => msg.id === single.id))
  console.log('PASS source permission restored via idle poll without re-enabling a schedule or resetting drafts')
  assert.equal(await readFile(path.join(receiver.media,'toprivate.png'),'utf8'),'private')
  const db = new AppDatabase(path.join(receiver.data,'app.db'))
  try {
    const rows = db.sqlite.prepare('SELECT file_path,sha256 FROM task_images').all()
    assert.equal(rows.length, count + 3)
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM tasks').get().n, Math.ceil(count / groupSize) + 4)
    const failed = db.sqlite.prepare("SELECT id,error_message FROM tasks WHERE prompt='failure-code-test'").get()
    assert.equal(failed.error_message, 'HTTP 429 · rate_limit_exceeded')
    assert.equal((await receiver.read('/api/tasks/'+failed.id)).task.error, failed.error_message)
    console.log('PASS remote failure codes visible in task detail, response body excluded')
    for (const row of rows) assert.equal(sha(await readFile(path.join(receiver.data,'media',row.file_path))),row.sha256)
  } finally { db.sqlite.close() }
  console.log(`PASS ${count} synthetic media (${Math.ceil(count / groupSize)} tasks) over loopback proxy, ${completed.totalBytes} delta bytes, every hash verified; observer closed, login/logout, access limits, progress, manual pause and cooldown`)
  if (!large) await largePlan()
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
