// Run after build:server. In-memory databases, loopback and synthetic media only.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { AppDatabase } from '../../server/dist/lib/db.js'
import { TaskWorker } from '../../server/dist/lib/taskWorker.js'
import { TaskEventBus } from '../../server/dist/lib/eventBus.js'
import { Submission, receiving } from '../../server/dist/lib/submissions.js'
import { iterateUsageOutputs, readBackupTasks, summarizeUsageOutputs, taskOrigins } from '../../server/dist/lib/archiveData.js'
import { planArchive, writeArchive } from '../../server/dist/lib/archiveWriter.js'
import { planIncremental, reuseVerifiedFile } from '../../server/dist/lib/incrementalBackup.js'
import { commitMergedMedia, failureCodes, planMerge } from '../../server/dist/lib/mergeBackup.js'
import { sourceHomeUrl, stageDelta, transferType } from '../../server/dist/lib/instanceTransfer.js'
import { cancelReservation, channelResult, manualInput, manualWait, retireOldCredentials, runDueSlot, slotList, updateSlot, waitForIdle } from '../../server/dist/lib/syncSlots.js'
import { allowedAt, busyDeadline, intervalSchema, nextOpening, nextSchedule, outsideWindow, scheduleSchema, SourceBusy, WindowClosed } from '../../server/dist/lib/syncSchedule.js'
import { pairKey, pauseKey, recordCooldown, SourcePaused, SourceSyncDisabled, SyncCooldown, syncVersion } from '../../server/dist/lib/syncPairing.js'
import { deleteSyncMessages, markSyncRead, notifySyncIssue, resolveSyncIssue, syncInbox } from '../../server/dist/lib/syncInbox.js'
import { encryptText } from '../../server/dist/lib/crypto.js'
import { codeSchema, createPairing, identity, invalidCode, rejected, userSyncWindows } from '../../server/dist/lib/syncPairing.js'
import { ChannelUnavailable, checkSource, connectChannel, createSyncGateway, registerChannel } from '../../server/dist/lib/syncChannel.js'
import { backupSettingIsPortable, DiscardSync, incrementalSaveSignal, patchBackupJobState } from '../../server/dist/lib/maintenance.js'
import { commitRestoredMedia, extractMedia, groupBackupParts } from '../../server/dist/lib/restoreMedia.js'
import { backupSignal, getBackupJobState, requestBackupStop, sealBackup, waitForBackupBoundary, withBackupLock, recoverInterruptedMaintenance } from '../../server/dist/lib/maintenance.js'

const unzipper = createRequire(new URL('../../server/package.json', import.meta.url))('unzipper')
const Fastify = createRequire(new URL('../../server/package.json', import.meta.url))('fastify')
const sha = data => createHash('sha256').update(data).digest('hex')
const temp = await realpath(tmpdir())
const work = await mkdtemp(path.join(temp, 'pictelier-maintenance-'))
const db = new AppDatabase(':memory:')
const sql = db.sqlite
const taskEvents = new TaskEventBus()
const taskWorker = new TaskWorker(db, taskEvents, { maxConcurrentTasks: 1, mediaDir: work })
const app = { db, taskWorker, taskEvents, config: { mediaDir: work }, log: { warn() {} } }
const insert = `INSERT INTO tasks(id,prompt,status,progress_percent,current_step,params_json,created_at,updated_at,owner_kind,owner_usage_code_id)`
try {
  sql.exec(`INSERT INTO usage_codes(id,code_hash,name,created_at,updated_at) VALUES ('a','fixture-a','A','0','0'),('b','fixture-b','B','0','0');
    WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<100001)
    ${insert} SELECT 't'||i,'sample','succeeded',100,'succeeded','{}',printf('%09d',i),'0',
      CASE WHEN i<=5002 THEN 'usage_code' ELSE 'admin' END,
      CASE WHEN i<=5001 THEN 'a' WHEN i=5002 THEN 'b' ELSE NULL END FROM s;
    UPDATE tasks SET is_favorite=1, is_archived=1 WHERE id='t1';
    INSERT INTO task_images(id,task_id,kind,file_path,mime_type,bytes,sha256,created_at,sort_order) VALUES
      ('z','t1','output','z.png','image/png',21,'x','0',2),('a','t1','video_output','a.mp4','video/mp4',34,'x','0',1),
      ('b','t1','thumb','b.png','image/png',5,'x','0',0),('c','t5002','output','c.png','image/png',89,'x','0',0),
      ('d','t5003','output','d.png','image/png',90,'x','0',0);
    INSERT INTO task_events(task_id,status,step,percent,created_at) VALUES('t1','succeeded','succeeded',100,'0');`)
  const snapshot = readBackupTasks(db)
  assert.equal(snapshot.tasks.length, 100001)
  assert.equal(snapshot.tasks.at(-1).id, 't1')
  assert.equal(snapshot.tasks.at(-1).isArchived, true)
  assert.equal(snapshot.tasks.at(-1).isFavorite, true)
  assert.equal(snapshot.taskImages.length, 5)
  assert.deepEqual(readBackupTasks(db, 'admin').taskImages.map(i => i.id), ['d'])
  assert.equal(readBackupTasks(db, 'with_users').taskImages.length, 5)
  assert.equal(db.getUsageCodeWithStats('a').taskCount, 5001)
  assert.equal(db.getUsageCodeWithStats('none'), undefined)
  assert.deepEqual([...iterateUsageOutputs(db, [])], [])
  assert.deepEqual([...iterateUsageOutputs(db, ['a','a'])].map(i => i.filePath), ['a.mp4','z.png'])
  assert.deepEqual(summarizeUsageOutputs(db, ['a']), { imageCount: 1, videoCount: 1, totalBytes: 55 })
  assert.equal(summarizeUsageOutputs(db, ['b','a']).totalBytes, 144)
  console.log('PASS 100001 tasks, 5001 per owner, archive flags, ordering, scope and totals')

  const starts = []
  const active = Promise.withResolvers()
  taskWorker.process = async id => { starts.push(id); if (id === 't1') await active.promise }
  taskWorker.enqueue('t1')
  taskWorker.enqueue('t2')
  assert.throws(() => withBackupLock(app, 'backup_import', async () => {}), { statusCode: 409 })
  const changes = []
  taskEvents.onMaintenance(change => changes.push(change))
  const otherTerminal = { ...app }
  const upload = new Submission(app)
  const lock = withBackupLock(app, 'backup_export', async () => {
    assert.equal(getBackupJobState(otherTerminal).active, true)
    assert.throws(() => withBackupLock(otherTerminal, 'backup_import', async () => {}), { statusCode: 409 })
    assert.throws(() => withBackupLock(otherTerminal, 'backup_scan', async () => {}), { statusCode: 409 })
    assert.throws(() => upload.commit('admin', 'test-retry', [], () => assert.fail('admitted')), { statusCode: 503 })
    await upload.close()
    active.resolve()
    await waitForBackupBoundary(app, receiving)
    taskWorker.configure(db.getDistributionSettings())
    assert.deepEqual(starts, ['t1'])
    assert.equal(taskWorker.getSnapshot().pendingCount, 1)
    throw new Error('synthetic failure')
  })
  await assert.rejects(lock, /synthetic failure/)
  assert.deepEqual(starts, ['t1','t2'])
  assert.deepEqual(changes, ['start','end'])
  assert.equal(getBackupJobState(app).active, false)
  const stopping = withBackupLock(app, 'backup_export', async () => {
    const signal = backupSignal(app)
    const jobId = getBackupJobState(app).jobId
    assert.throws(() => requestBackupStop(otherTerminal, 'expired'), { statusCode: 409 })
    requestBackupStop(otherTerminal, jobId)
    assert.equal(signal.aborted, true)
    assert.equal(getBackupJobState(app).stopping, true)
    await waitForBackupBoundary(app, new Set())
  })
  await assert.rejects(stopping, { statusCode: 409 })
  await withBackupLock(app, 'backup_import', async () => {
    sealBackup(app)
    assert.throws(() => requestBackupStop(otherTerminal, getBackupJobState(app).jobId), { statusCode: 409 })
    assert.equal(backupSignal(app).aborted, false)
  })
  db.setAppSetting('backup_job_state', { active: true, operation: 'backup_export' })
  recoverInterruptedMaintenance(app)
  assert.equal(getBackupJobState(app).phase, 'failed')
  await withBackupLock(app, 'instance_sync_receive', async () => {
    const { jobId } = getBackupJobState(app)
    assert.throws(() => requestBackupStop(otherTerminal, jobId), { statusCode: 409 })
    assert.throws(() => requestBackupStop(otherTerminal, jobId, 'other'), { statusCode: 409 })
    requestBackupStop(otherTerminal, jobId, 'current')
    assert.ok(backupSignal(app).aborted)
  }, false, 'current')
  await withBackupLock(app, 'instance_sync_receive', async () => {
    const { jobId } = getBackupJobState(app)
    assert.throws(() => requestBackupStop(otherTerminal, jobId, 'stale', 'discard'), { statusCode: 409 })
    patchBackupJobState(app, { readyTasks: 2 })
    requestBackupStop(otherTerminal, jobId, 'current', 'discard')
    assert.ok(backupSignal(app).reason instanceof DiscardSync)
    assert.equal(incrementalSaveSignal(app).aborted, false)
    assert.equal(getBackupJobState(app).canStop, false)
    assert.throws(() => sealBackup(app), DiscardSync)
    for (const mode of ['save','force','discard']) assert.throws(() => requestBackupStop(app, jobId, 'current', mode), { statusCode: 409 })
  }, false, 'current')
  await withBackupLock(app, 'instance_sync_receive', async () => {
    const { jobId } = getBackupJobState(app)
    patchBackupJobState(app, { readyTasks: 1 })
    requestBackupStop(app, jobId, 'other', 'save')
    assert.throws(() => requestBackupStop(app, jobId, 'other', 'discard'), { statusCode: 409 })
    assert.ok(!backupSignal(app).aborted && incrementalSaveSignal(app).aborted)
  }, false, 'other')
  for (const operation of ['instance_sync_receive', 'instance_sync_send']) await withBackupLock(app, operation, async () => {
    const { jobId } = getBackupJobState(app)
    if (operation === 'instance_sync_receive') sealBackup(app)
    assert.throws(() => requestBackupStop(app, jobId, 'protected', 'discard'), { statusCode: 409 })
    assert.equal(backupSignal(app).aborted, false)
  }, false, 'protected')
  console.log('PASS receiver-only discard, stale IDs, conflicting choices and sealed commit')
  assert.equal(sourceHomeUrl('example.invalid/app/').href, 'https://example.invalid/app/')
  assert.equal(sourceHomeUrl('example.invalid/app').href, 'https://example.invalid/app/')
  assert.equal(sourceHomeUrl('http://192.168.1.8:8080').href, 'http://192.168.1.8:8080/')
  assert.throws(() => sourceHomeUrl('file:///test'))
  assert.throws(() => sourceHomeUrl('https://example.invalid/?secret=fixture'))
  console.log('PASS mutual exclusion, in-flight submission, frozen dispatch, failure release and interrupted lock')

  const text = 'a'.repeat(65535) + '🌊' + '绘坊'.repeat(50000)
  const media = Buffer.alloc(200000, 42)
  const file = { filePath: 'a.png', bytes: media.length, sha256: sha(media) }
  const textFiles = [{ name: 'manifest.json', content: text }]
  const many = Array(65534).fill({ ...file, bytes: 1 })
  const plan = planArchive('b', many, textFiles, 3500000000)
  assert.deepEqual(plan.splitPlan.parts.map(p => p.files.length), [65533,1])
  assert.equal(plan.splitPlan.parts[1].beforeBytes, Buffer.byteLength(text) + 65533)
  assert.equal(plan.splitPlan.parts[1].beforeFiles, 65534)
  assert.equal(planArchive('b', [file], textFiles, media.length).splitPlan.parts[0].files.length, 0)
  assert.equal(planArchive('b', [file], [], media.length).splitPlan, null)
  const output = path.join(work, 'test.zip')
  await writeFile(path.join(work,file.filePath), media)
  const result = await writeArchive(output, { files: [file], textFiles, mediaDir: work })
  const signal = new AbortController().signal
  const baseline = await planIncremental(work, 'snapshot', [file], textFiles, signal)
  assert.deepEqual(baseline.splitPlan.parts.map(p => p.files.length), [0, 1])
  const badLink = path.join(work, 'bad-link')
  assert.equal(await reuseVerifiedFile(output, badLink, { ...result, sha256: sha('wrong') }, signal), false)
  assert.ok(!(await readdir(work)).includes('bad-link'))
  const data = await readFile(output)
  assert.equal(result.bytes, data.length)
  assert.equal(result.sha256, sha(data))
  const zip = await unzipper.Open.file(output)
  assert.equal((await zip.files[0].buffer()).toString(), text)
  await extractMedia(zip.files[1].stream(), path.join(work, 'copy'), file)
  assert.equal(sha(await readFile(path.join(work, 'copy'))), file.sha256)
  await assert.rejects(extractMedia(Readable.from([Buffer.alloc(media.length)]), path.join(work, 'bad'), file), /校验/)
  await assert.rejects(writeArchive(output, { files: [{ ...file, bytes: 1 }], textFiles: [], mediaDir: work }), /大小/)
  assert.equal(sha(await readFile(output)), result.sha256)
  assert.equal((await readdir(work)).some(name => name.endsWith('.partial')), false)
  const parts = [{ name: 'part.zip' }]
  assert.throws(() => groupBackupParts([file], parts, []), /缺少/)
  assert.equal(groupBackupParts([file], parts, [{ ...file, partName: 'part.zip' }]).get('part.zip').length, 1)
  console.log('PASS classic ZIP limits, Unicode boundaries, media round trip, corruption and partial-write cleanup')

  sql.exec(`DELETE FROM tasks;
    ${insert} VALUES('q','fixture','queued',5,'queued','{}','0','0','admin',NULL);
    INSERT INTO auth_sessions(id,token_hash,role,expires_at,created_at,last_seen_at)
    VALUES('one','fixture-1','admin','2999','0','0'),('two','fixture-2','admin','2999','0','0');`)
  sql.prepare('INSERT INTO task_submissions VALUES (?,?,?,?)').run('admin', 'test-retry', sha('[]'), 'q')
  db.setAppSetting('pause_submissions', true)
  const saved = { ...readBackupTasks(db), taskEvents: [], usageCodes: [], usageQuotaEvents: [],
    usageCodeActivityLogs: [], providerProfiles: [], appSettings: [] }
  const live = path.join(work,'live'), stage = path.join(work,'stage'), old = path.join(work,'old')
  await mkdir(live)
  await mkdir(stage)
  await writeFile(path.join(live,'old'), 'old')
  await writeFile(path.join(stage,'new'), 'new')
  assert.throws(() => commitRestoredMedia(live, stage, old, () => db.replaceFullBackup({ ...saved, tasks: [...saved.tasks, ...saved.tasks] })), /UNIQUE/)
  assert.deepEqual(await readdir(live), ['old'])
  assert.equal(db.getTask('q').status, 'queued')
  await withBackupLock(app, 'backup_import', async () => {
    commitRestoredMedia(live, stage, old, () => db.replaceFullBackup(saved))
    assert.equal(getBackupJobState(otherTerminal).active, true)
    assert.equal(db.getAppSetting('pause_submissions'), true)
  })
  assert.deepEqual(await readdir(live), ['new'])
  assert.equal(db.listActiveTasks().length, 0)
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM auth_sessions').get().n, 2)
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM task_submissions').get().n, 1)
  db.replaceFullBackup({ ...saved, taskReceipts: undefined })
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM task_submissions').get().n, 0)
  const code = db.createUsageCode({ id: 'test', codeHash: 'fixture', codeEncrypted: '', name: 'sample', imageQuota: 8, videoQuota: 4 })
  const sample = { ...saved.tasks[0], ownerUsageCodeId: 'test', ownerKind: 'usage_code', reservedImageCredits: 1 }
  db.replaceFullBackup({ ...saved, taskReceipts: [], usageCodes: [{ ...code, usedImageCredits: 3, usedVideoCredits: 1 }], tasks: [
    { ...sample, id: 'img', reservedImageCredits: 2 }, { ...sample, id: 'video', taskType: 'video' },
    { ...sample, id: 'unknown', upstreamRequestId: 'recorded', status: 'submitted' },
  ] })
  assert.equal(db.getUsageCode('test').usedImageCredits, 1)
  assert.equal(db.getUsageCode('test').usedVideoCredits, 0)
  assert.equal(db.getTask('unknown').currentStep, 'interrupted')
  assert.equal(db.refundTaskQuota('img', 'second'), false)
  assert.equal(db.refundTaskQuota('unknown', 'second'), false)
  assert.equal(db.listActiveTasks().length, 0)
  assert.deepEqual(sql.pragma('foreign_key_check'), [])
  console.log('PASS DB rollback and media, old manifests, replay protection, two admin sessions and manual pause')

  const foreign = { ...saved, providerProfiles: [{ id: 'ignored' }], appSettings: [{ key: 'ignored' }],
    usageCodes: [{ ...code, codeHash: 'foreign', isEnabled: 1, allowedProviderProfileIds: ['ignored'] }],
    tasks: [{ ...sample, id: 'img', status: 'succeeded', providerProfileId: 'ignored', upstreamUsageJson: 'ignored' },
      { ...saved.tasks[0], status: 'succeeded', id: 'video' }],
    taskImages: [{ ...file, id: 'img1', taskId: 'img', kind: 'output', mimeType: 'image/png', width: null, height: null, createdAt: '0' }] }
  const subset = planMerge(db, foreign, 'source')
  subset.retainComplete(new Set(['video']))
  assert.equal(subset.payload.tasks.length, 1)
  assert.equal(subset.payload.taskImages.length, 0)
  assert.equal(subset.payload.usageCodes.length, 0)
  const { payload, origins } = planMerge(db, foreign, 'source')
  assert.deepEqual(payload.providerProfiles, [])
  assert.deepEqual(payload.appSettings, [])
  assert.equal(payload.tasks[0].providerProfileId, null)
  assert.equal(payload.tasks[0].upstreamUsageJson, null)
  assert.equal(payload.tasks[0].ownerKind, 'usage_code')
  assert.equal(payload.tasks[0].ownerUsageCodeId, payload.usageCodes[0].id)
  assert.equal(payload.tasks[1].ownerKind, 'admin')
  assert.equal(payload.tasks[1].ownerUsageCodeId, null)
  assert.throws(() => planMerge(db, { ...foreign, usageCodes: [code] }, 'source'), /冲突/)
  const staged = path.join(stage, payload.taskImages[0].filePath)
  await mkdir(path.dirname(staged), { recursive: true })
  await writeFile(staged, media)
  assert.throws(() => commitMergedMedia(live, stage, payload, () => { throw new Error('rollback') }), /rollback/)
  assert.equal(sha(await readFile(staged)), file.sha256)
  commitMergedMedia(live, stage, payload, () => db.replaceFullBackup(payload, 'merge', origins))
  assert.equal(planMerge(db, payload, 'relay', origins).payload.tasks.length, 0)
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM sync_origins').get().n, 2)
  assert.equal(db.getUsageCode(payload.usageCodes[0].id).isEnabled, 0)
  assert.deepEqual(db.getUsageCode(payload.usageCodes[0].id).allowedProviderProfileIds, [])
  assert.equal(db.getTask('img').ownerUsageCodeId, 'test')
  assert.equal(planMerge(db, foreign, 'source').payload.tasks.length, 0)
  assert.equal(planMerge(db, foreign, 'source').payload.usageCodes.length, 0)
  assert.deepEqual(sql.pragma('foreign_key_check'), [])
  console.log('PASS sync scope, distinct identities, provider exclusion, disabled codes, conflict, merge rollback and replay')

  const legacy = new AppDatabase(':memory:')
  try {
    const raw = 'HTTP 429 - rate_limit_exceeded | code: 12345 | https://example.invalid/private?key=synthetic'
    const clean = 'HTTP 429 · code: 12345 · rate_limit_exceeded'
    assert.equal(failureCodes(raw), clean); assert.equal(failureCodes(clean), clean)
    assert.equal(failureCodes('socket failed | ECONNRESET'), 'ECONNRESET')
    assert.equal(failureCodes('unstructured response: synthetic-private'), null)
    assert.equal(failureCodes('HTTP 502 - https://example.invalid/?code=123456'), 'HTTP 502')
    assert.equal(failureCodes('123456 items | verification code: 123456'), null)
    assert.equal(failureCodes('{"error":{"code":"E1402"}}'), 'code: E1402')
    const prior = { ...foreign, taskImages: [], usageCodes: [], tasks: [{ ...foreign.tasks[1], status: 'failed', errorMessage: raw }] }
    const base = planMerge(legacy, prior, 'qa')
    base.commit()
    const id = base.payload.tasks[0].id
    assert.equal(legacy.getTask(id).errorMessage, null)
    const mismatch = new Map([['video',{sourceId:'wrong',originalId:'video'}]])
    planMerge(legacy,prior,'qa',mismatch,true).commit()
    assert.equal(legacy.getTask(id).errorMessage,null)
    const repair = planMerge(legacy,prior,'qa',undefined,true)
    assert(repair.hasRepairs && !repair.paths.size && !repair.payload.tasks.length)
    assert.equal(legacy.getTask(id).errorMessage, null, 'no writes while planning')
    repair.commit()
    assert.equal(legacy.getTask(id).errorMessage, clean)
    prior.tasks[0].errorMessage = 'HTTP 500'
    planMerge(legacy,prior,'qa',undefined,true).commit()
    assert.equal(legacy.getTask(id).errorMessage, clean)
    assert.equal(legacy.sqlite.prepare('SELECT count(*) n FROM tasks').get().n,1)
    console.log('PASS legacy failure-code backfill: matched origin, no duplicate, no overwrite, no free-form response')
  } finally { legacy.sqlite.close() }

  const archived = JSON.parse(JSON.stringify(readBackupTasks(db).tasks))
  assert.deepEqual(taskOrigins(archived), origins)
  const copy = new AppDatabase(':memory:')
  try {
    const restored = { ...payload, tasks: archived.filter(t => t.origin) }
    copy.replaceFullBackup(restored, 'replace', taskOrigins(restored.tasks, 'relay'))
    assert.deepEqual(taskOrigins(readBackupTasks(copy).tasks), origins)
    assert.equal(planMerge(copy, restored, 'another-relay', taskOrigins(restored.tasks)).payload.tasks.length, 0)
    const native = { ...restored, tasks: [{ ...restored.tasks.find(t => t.ownerKind === 'admin'), id: 'native', origin: undefined }], taskImages: [] }
    copy.replaceFullBackup(native, 'replace', taskOrigins(native.tasks, 'relay'))
    assert.equal(planMerge(copy, native, 'relay').payload.tasks.length, 0)
    assert.deepEqual(copy.sqlite.pragma('foreign_key_check'), [])
  } finally { copy.sqlite.close() }
  console.log('PASS backup round trip preserves original source across relay, replacement and subsequent sync')

  app.config.appSecret = 'isolated-regression'
  let clock = 0
  const codes = createPairing(app, () => clock, () => clock)
  const hourly = { window: { start: '09:00', end: '21:00' } }
  assert.throws(() => codes.issue())
  assert.throws(() => codes.issue({ mode: 'hours', intervalHours: 1 }))
  const firstCode = codes.issue(hourly)
  assert.equal(firstCode.validForMs, 30000)
  assert.ok(/^[a-zA-Z0-9]{16}$/.test(firstCode.code) && !/[0oO1iIlLq9g47]/.test(firstCode.code))
  for (const char of '0oO1iIlLq9g47') assert.ok(!codeSchema.safeParse('A'.repeat(15) + char).success)
  assert.ok(!JSON.stringify(codes.list()).includes(firstCode.code))
  clock = 29999
  assert.equal(codes.list().pending.remainingMs, 1)
  clock++
  assert.equal(codes.ticket('pair'), null)
  const replaced = codes.issue(hourly), oldSalt = codes.challenge(), freshCode = codes.issue(hourly)
  assert.notEqual(oldSalt, codes.challenge())
  assert.notDeepEqual(pairKey(freshCode.code, oldSalt), pairKey(freshCode.code, codes.challenge()))
  assert.equal(codes.ticket('pair', oldSalt), null)
  assert.notEqual(replaced.id, freshCode.id)
  assert.equal(codes.revoke(replaced.id), false)
  assert.equal(codes.revoke(freshCode.id), true)
  assert.equal(codes.ticket('pair'), null)
  codes.issue(hourly)
  for (let i = 0; i < 5; i++) codes.failed(codes.ticket('pair', codes.challenge()))
  assert.equal(codes.list().pending, null)
  const receiver = identity(app).fingerprint
  assert.equal(receiver, identity({ ...app, config: { ...app.config, adminPassword: randomUUID() } }).fingerprint)
  assert.throws(() => identity({ ...app, config: { appSecret: randomUUID() } }))
  assert.equal(identity(app).fingerprint, receiver)
  for (const key of ['instance_sync_slots', 'instance_sync_grants', 'instance_sync_identity', 'instance_sync_inbox', pauseKey]) assert.equal(backupSettingIsPortable(key), false)
  console.log('PASS 16-character alphabet, exact expiry, regeneration, cancellation, attempts and persistent identity')
  const config = { slot: 1, enabled: true, interval: { unit: 'hours', minutes: 60 }, address: 'https://example.invalid/source' }
  const schedule = { ...config, code: codes.issue(hourly).code }
  const source = sha('source'), secret = randomBytes(32).toString('hex')
  const short = value => value.slice(0, 8) + '…' + value.slice(-8)
  const save = (input, at = 0, plan = hourly) => updateSlot(app, input, async config => ({ config: { ...config, includeUsers: false }, scopeBySource: true, receiver, source, id: randomUUID(), secret, schedule: plan }), () => at)
  const hour = 3600000
  db.setAppSetting('instance_sync_slots', [{ ...config, includeUsers: false, credential: 'legacy', nextAt: 0, lastAt: null, result: null }])
  retireOldCredentials(app)
  assert.ok(!db.getAppSetting('instance_sync_slots')[0].credential && !slotList(app)[0].paired)
  assert.throws(() => manualInput(app, config), { message: rejected })
  for (const intervalHours of [0, 0.5, -1, 1.5, '1', 8761]) assert.equal(scheduleSchema.safeParse({ ...hourly, intervalHours }).success, false)
  for (const extra of [{ intervalHours: 1 }, { schedule: { mode: 'hours', intervalHours: 1 } }, { time: '23:00' }, { window: {} }]) await assert.rejects(save({ ...schedule, ...extra }))
  for (const slot of [0, 4]) await assert.rejects(save({ ...schedule, slot }))
  for (const interval of [undefined, { unit: 'hours', minutes: 14 }, { unit: 'days', days: 366 }]) await assert.rejects(save({ ...schedule, interval }))
  await assert.rejects(save({ ...schedule, enabled: false }))
  await assert.rejects(save({ ...config, password: 'legacy' }))
  const savedSlots = await save(schedule)
  assert.ok(savedSlots[0].fingerprint === short(source) && !JSON.stringify(savedSlots).includes(source))
  assert.ok(manualInput(app, config).source === source)
  for (const includeUsers of [false, true]) {
    await assert.rejects(save({ ...schedule, includeUsers }))
    assert.throws(() => manualInput(app, { ...config, includeUsers }))
  }
  await assert.rejects(save({ ...schedule, slot: 2, address: schedule.address + '/' }))
  for (const slot of [2, 3]) await save({ ...schedule, slot, enabled: false, interval: undefined, address: schedule.address + slot })
  assert.equal(slotList(app).length, 3)
  assert.ok(!JSON.stringify(slotList(app)).includes('credential'))
  for (const value of [schedule.code, secret]) assert.ok(!JSON.stringify(db.getAppSetting('instance_sync_slots')).includes(value))
  for (const change of [{ address: schedule.address + 'other' }, { enabled: false }, { intervalHours: 2 }, { includeUsers: true }, { slot: 2 }]) {
    assert.throws(() => manualInput(app, { ...config, ...change }))
    await assert.rejects(save({ ...config, ...change }))
  }
  await assert.rejects(updateSlot(app, { ...schedule, includeUsers: true }, async () => { throw Error('denied') }))
  assert.ok(manualInput(app, config).secret === secret)
  let runs = 0
  const execute = async () => { runs++; return { confirmed: true, partial: false } }
  await runDueSlot(app, execute, hour - 1)
  assert.equal(runs, 0)
  await Promise.all([runDueSlot(app, execute, hour), runDueSlot(app, execute, hour)])
  await runDueSlot(app, execute, hour * 2 - 1)
  assert.equal(runs, 1)
  await runDueSlot(app, execute, hour * 8)
  await runDueSlot(app, execute, hour * 8 + 1)
  assert.equal(runs, 2)
  assert.equal(slotList(app)[0].nextAt, hour * 9)
  await save({ slot: 1, clear: true })
  await runDueSlot(app, execute, hour * 12)
  assert.equal(runs, 2)
  await save(schedule, hour * 12, { ...hourly, window: { start: '20:00', end: '22:00' } })
  await runDueSlot(app, async () => ({ confirmed: true, partial: false, discarded: true }), hour * 13)
  assert.equal(slotList(app)[0].result, 'discarded')
  assert.equal(slotList(app)[0].nextAt, hour * 36)
  console.log('PASS three encrypted slots, credential binding, next opening and no catch-up burst')

  const minute = 60000, day = 24 * hour
  const zero = Date.parse('2026-12-28T00:00:00+08:00')
  const overnight = { start: '23:00', end: '02:00' }
  const daily = { window: overnight }
  for (const plan of [hourly, daily]) {
    for (const window of [undefined, null, 0, {}, { start: '00:00', end: '00:00' }, { start: '01:00', end: '13:01' }, { start: '23:00', end: '11:01' }]) {
      assert.equal(scheduleSchema.safeParse({ ...plan, window }).success, false)
    }
    for (const window of [{ start: '01:00', end: '02:00' }, { start: '00:00', end: '12:00' }, { start: '23:00', end: '11:00' }, { start: '23:59', end: '00:00' }]) {
      assert.ok(scheduleSchema.safeParse({ ...plan, window }).success)
    }
  }
  for (const bad of [{ ...daily, time: '24:00' }, { ...daily, mode: 'daily' }, { ...daily, interval: config.interval },
    { ...daily, window: { start: '24:00', end: '01:00' } }]) {
    assert.equal(scheduleSchema.safeParse(bad).success, false)
  }
  assert.ok(allowedAt(daily, zero - hour) && allowedAt(daily, zero + 2 * hour - 1))
  assert.equal(allowedAt(daily, zero + 2 * hour), false)
  assert.equal(nextOpening(daily, zero + 2 * hour), zero + 23 * hour)
  assert.equal(nextOpening(daily, zero + hour), zero + hour)
  const quarter = { unit: 'hours', minutes: 15 }
  for (const minutes of [0, 14, '15', 15.1, 525601]) assert.ok(!intervalSchema.safeParse({ unit: 'hours', minutes }).success)
  for (const days of [0, 1.5, 366]) assert.ok(!intervalSchema.safeParse({ unit: 'days', days }).success)
  assert.equal(nextSchedule(intervalSchema.parse(quarter), zero - minute), zero + 14 * minute)
  assert.equal(nextSchedule(intervalSchema.parse({ unit: 'days', days: 3 }), zero), zero + 3 * day)
  assert.equal(nextSchedule(undefined, zero), null)
  console.log('PASS required 1–720 minute source windows, overnight boundaries, receiver minimum 15 minutes and whole days')
  const limited = { window: { start: '09:00', end: '11:00' } }
  const manual = { ...config, enabled: false, interval: undefined }
  await save({ slot: 1, clear: true })
  assert.throws(() => manualInput(app, manual), /请先完成配对/)
  const edit = (args, now = zero) => updateSlot(app, args, () => assert.fail('plan edit attempted to pair'), () => now)
  await assert.rejects(edit({ ...manual, planRevision: '0'.repeat(64) }), /请先完成配对/)
  await save({ ...manual, code: schedule.code }, zero, limited)
  const signed = manualInput(app, manual)
  assert.equal(manualWait(app, signed), undefined)
  const credential = db.getAppSetting('instance_sync_slots')[0].credential
  const change = { ...config, planRevision: slotList(app)[0].planRevision }
  for (const extra of [{ address: config.address + '/new' }, { includeUsers: true }, { schedule: daily }, { code: schedule.code },
    { interval: { unit: 'hours', minutes: 14 } }, { enabled: false }, { slot: 2 }]) await assert.rejects(edit({ ...change, ...extra }))
  const [enabled] = await edit(change)
  assert.ok(enabled.paired && enabled.enabled && enabled.planRevision !== change.planRevision)
  await assert.rejects(edit(change), /刷新/)
  assert.deepEqual(manualInput({ ...app }, config), signed)
  assert.equal(db.getAppSetting('instance_sync_slots')[0].credential, credential)
  const expectClosed = () => assert.fail('scheduled transfer started outside permitted hours')
  await runDueSlot(app, expectClosed, zero + hour)
  const order = slotList(app)[0].reservation
  assert.equal(order.at, zero + 9 * hour)
  const nextAt = slotList(app)[0].nextAt
  const retry = waitForIdle(app, signed, zero + hour)
  assert.ok(retry.manual && retry.busyUntil === zero + hour + 30 * minute)
  assert.equal(manualWait(app, signed).id, retry.id)
  let manualRuns = 0
  await runDueSlot({ ...app }, async (grant, begin, check, isManual) => {
    if (!isManual || grant.id !== signed.id) throw new Error('manual retry lost its trigger or original grant')
    check(); begin(); manualRuns++; return { confirmed: true, partial: false }
  }, retry.at)
  assert.equal(manualRuns, 1)
  assert.equal(slotList(app)[0].nextAt, nextAt)
  assert.deepEqual(slotList(app)[0].reservation, order)
  const retained = waitForIdle(app, signed, zero + 2 * hour)
  const byDay = { ...config, interval: { unit: 'days', days: 2 } }
  const [changed] = await edit({ ...byDay, planRevision: enabled.planRevision }, zero + 2 * hour)
  assert.equal(changed.nextAt, zero + 2 * day + 9 * hour)
  assert.deepEqual(changed.reservation, retained)
  assert.deepEqual(manualInput(app, byDay), signed)
  cancelReservation(app, retained.id)
  assert.ok(!slotList(app)[0].reservation)
  assert.throws(() => cancelReservation(app, order.id))
  const [disabled] = await edit({ ...manual, planRevision: changed.planRevision })
  assert.equal(disabled.nextAt, null)
  assert.ok(!disabled.enabled && !disabled.interval && disabled.paired)
  assert.deepEqual(manualInput(app, manual), signed)
  await runDueSlot(app, expectClosed, zero + 5 * day)
  assert.equal(slotList(app)[0].result, 'completed')
  console.log('PASS immutable grant, paired-only plan edits, stale and scope guards, independent manual retry and scheduled reservation')
  const beforeOpen = zero + 9 * hour - minute
  const end = beforeOpen + 15 * minute
  recordCooldown(app, signed.source, beforeOpen)
  const coolPlan = (await edit({ ...config, planRevision: disabled.planRevision }, zero + 8 * hour))[0]
  assert.equal(coolPlan.cooldownUntil, end)
  assert.equal(coolPlan.nextAt, end)
  assert.throws(() => manualWait({ ...app }, signed, end - 1), { waitMs: 1 })
  assert.equal(manualWait(app, signed, end), undefined)
  let coolRuns = 0
  const duringCooldown = async (_grant, _begin, _check, isManual) => {
    coolRuns += isManual ? 10 : 1
    return { confirmed: true, partial: false }
  }
  await runDueSlot(app, duringCooldown, end - 1)
  assert.equal(coolRuns, 0)
  await runDueSlot(app, duringCooldown, end)
  assert.equal(coolRuns, 1)
  const sibling = (await save({ ...manual, slot: 2, code: schedule.code }, end - minute, limited))[1]
  assert.equal(sibling.cooldownUntil, end)
  assert.equal(slotList(app, end)[1].cooldownUntil, undefined)
  assert.ok(!backupSettingIsPortable('instance_sync_cooldowns'))
  db.setAppSetting('instance_sync_cooldowns', {})
  console.log('PASS peer-wide manual cooldown across plan edits and new slots, blocked at 899999 ms and admitted at 900000 ms')
  await save(schedule, zero, limited)
  await runDueSlot(app, expectClosed, zero + hour)
  let startsAtOpening = 0
  const take = async () => { startsAtOpening++; return { confirmed: true, partial: false } }
  await runDueSlot(app, take, order.at - 1)
  assert.equal(startsAtOpening, 0)
  await Promise.all([runDueSlot(app, take, order.at), runDueSlot(app, take, order.at)])
  assert.equal(startsAtOpening, 1)
  assert.ok(!slotList(app)[0].reservation && slotList(app)[0].nextAt === order.at + hour)
  await save(schedule, order.at - hour, limited)
  await runDueSlot(app, async () => { throw new WindowClosed(10000) }, order.at)
  const delayed = slotList(app)[0].reservation
  assert.equal(delayed.at, order.at + 10000)
  cancelReservation(app, delayed.id)
  await save(schedule, zero, limited)
  await runDueSlot(app, take, zero + hour)
  const auto = slotList(app)[0].reservation
  assert.equal(auto.at, order.at)
  cancelReservation(app, auto.id)
  await runDueSlot(app, take, order.at)
  assert.equal(startsAtOpening, 1)
  assert.equal(slotList(app)[0].nextAt, order.at + hour)
  await runDueSlot(app, take, order.at + hour)
  assert.equal(startsAtOpening, 2)
  await runDueSlot(app, take, zero + 11 * hour)
  assert.equal(slotList(app)[0].reservation.at, order.at + day)
  const opening = order.at
  const busy = async () => { throw new SourceBusy() }
  await save({ ...schedule, interval: quarter }, opening - 15 * minute, limited)
  await runDueSlot(app, busy, opening + 4500)
  const firstWait = slotList(app)[0].reservation
  assert.equal(firstWait.busyUntil, opening + 15 * minute)
  await runDueSlot({ ...app }, busy, opening + 14 * minute)
  assert.equal(slotList(app)[0].reservation.busyUntil, firstWait.busyUntil)
  assert.equal(slotList(app)[0].reservation.id, firstWait.id)
  await runDueSlot(app, take, firstWait.busyUntil)
  assert.equal(slotList(app)[0].result, 'skipped')
  assert.equal(startsAtOpening, 2)
  await runDueSlot(app, take, firstWait.busyUntil + 5000)
  assert.equal(startsAtOpening, 3)
  assert.equal(slotList(app)[0].nextAt, firstWait.busyUntil + 5000 + 15 * minute)
  await save(schedule, opening - hour, limited)
  await runDueSlot(app, busy, opening)
  assert.equal(slotList(app)[0].reservation.busyUntil, opening + 30 * minute)
  await runDueSlot(app, take, opening + 30 * minute)
  assert.equal(slotList(app)[0].result, 'skipped')
  assert.equal(slotList(app)[0].nextAt, opening + hour)
  assert.equal(busyDeadline(daily, zero - minute, null), zero + 29 * minute)
  assert.equal(busyDeadline(daily, zero + 119 * minute, null), zero + 2 * hour)
  await save({ ...manual, code: schedule.code }, zero, limited)
  const manualGrant = manualInput(app, manual)
  const waiting = waitForIdle(app, manualGrant, opening)
  assert.equal(waiting.busyUntil, opening + 30 * minute)
  await runDueSlot(app, async () => { cancelReservation(app, waiting.id); throw new SourceBusy() }, waiting.at)
  assert.ok(!slotList(app)[0].reservation && !slotList(app)[0].nextAt)
  const cancelled = waitForIdle(app, manualGrant, opening + minute)
  await runDueSlot(app, async (_grant, _begin, check) => {
    cancelReservation(app, cancelled.id)
    check()
    startsAtOpening++
  }, cancelled.at)
  assert.equal(startsAtOpening, 3)
  waitForIdle(app, manualGrant, opening + 119 * minute)
  await runDueSlot(app, take, opening + day)
  assert.equal(startsAtOpening, 3)
  assert.equal(slotList(app)[0].result, 'skipped')
  await save(schedule, hour * 12)
  assert.ok(!slotList(app)[0].reservation)
  console.log('PASS cancellable orders, busy until 30 minutes / next cycle / closing, restart, no backlog or resurrection')
  notifySyncIssue(app, 1, 'paused')
  notifySyncIssue(app, 1, 'paused')
  assert.equal(syncInbox(app).length, 1)
  markSyncRead(app, [syncInbox(app)[0].id])
  notifySyncIssue(app, 1, 'paused')
  assert.ok(syncInbox(app)[0].read)
  resolveSyncIssue(app, 1)
  notifySyncIssue(app, 1, 'paused')
  assert.ok(syncInbox(app).length === 2 && !syncInbox(app)[0].read && syncInbox(app)[1].resolved)
  const [unread, read] = syncInbox(app)
  deleteSyncMessages(app, [read.id, unread.id], true)
  assert.deepEqual(syncInbox(app), [unread])
  deleteSyncMessages(app, [unread.id], false)
  notifySyncIssue(app, 1, 'paused')
  assert.deepEqual(syncInbox(app), [])
  assert(!JSON.stringify(db.getAppSetting('instance_sync_inbox')).includes(unread.id))
  resolveSyncIssue(app, 1)
  assert.deepEqual(db.getAppSetting('instance_sync_inbox'), [])
  notifySyncIssue(app, 1, 'paused')
  assert.notEqual(syncInbox(app)[0].id, unread.id)
  resolveSyncIssue(app, 1)
  notifySyncIssue(app, 1, 'paused')
  console.log('PASS read-only deletion, single dismissal, no repeat until recovery, no retained message ID')

  const twins = ['input', 'output'].map(kind => ({ ...file, kind, taskId: 'fresh', filePath: kind + '.png' }))
  const paths = new Map(twins.map(item => [item.filePath, item.filePath]))
  const control = new AbortController()
  const ready = new Set()
  const delta = { save: control.signal, ready, notify() {}, requestMedia: () => assert.fail('media already available') }
  await stageDelta(db, live, delta, twins, paths, path.join(work, 'local'), () => {}, control.signal)
  assert.deepEqual([...ready], ['fresh'])
  const mediaBody = bytes => new Response(bytes, { headers: { 'content-type': transferType } })
  const unique = twins.map(item => ({ ...item, sha256: sha('same'), bytes: 4 }))
  let transfers = 0
  await stageDelta(db, live, { ...delta, requestMedia: async indexes => { transfers++; assert.deepEqual(indexes, [0]); return mediaBody('same') } },
    unique, paths, path.join(work, 'first'), () => {}, control.signal)
  assert.equal(transfers, 1)
  const unverified = new Set()
  await assert.rejects(stageDelta(db, live, { ...delta, ready: unverified, requestMedia: async () => mediaBody('oops') },
    unique, paths, path.join(work, 'invalid'), () => {}, control.signal), /校验失败/)
  assert.equal(unverified.size, 0)
  const pause = new AbortController()
  const complete = new Set()
  const partial = [unique[0], { ...unique[1], taskId: 'next', sha256: sha('more') }]
  await stageDelta(db, live, { save: pause.signal, ready: complete, notify: () => pause.abort(), requestMedia: async () => mediaBody('samemore') },
    partial, paths, path.join(work, 'partial'), () => {}, control.signal)
  assert.deepEqual([...complete], ['fresh'])
  console.log('PASS verified local reuse, input/output single transfer and rejection of corrupt media')
  const beforeRestore = slotList(app)
  db.replaceFullBackup(saved)
  assert.equal(identity(app).fingerprint, receiver)
  assert.deepEqual(slotList(app), beforeRestore)
  assert.equal(syncInbox(app).length, 2)
  assert.ok(manualInput(app, config).secret === secret)
  console.log('PASS replace restore retains local identity and encrypted paired slots')

  const sender = Fastify(), sourceDb = new AppDatabase(':memory:')
  sender.decorate('config', { basePath: '/home', apiBasePath: '/a', syncServerBasePath: '/private/route', appSecret: randomUUID(), allowSyncSource: true })
  sender.decorate('db', sourceDb)
  let blockTransfer = false
  sender.addHook('onRequest', async (req, reply) => {
    if (blockTransfer && req.url === '/private/route/syncserver') return reply.code(502).send()
  })
  const gateway = createSyncGateway(sender)
  sender.get('/home/', { exposeHeadRoute: false }, async () => 'homepage')
  const upgraded = []
  sender.server.on('upgrade', req => upgraded.push(req.url))
  let sourceTime = zero
  const sourcePairing = createPairing(sender, () => performance.now(), () => sourceTime)
  const checkLoopback = req => assert.equal(req.ip, '127.0.0.1')
  let authorizedSessions = 0
  registerChannel(gateway, sourcePairing, checkLoopback, () => true, grant => async path => {
    assert.equal(path, '/session')
    sourcePairing.use(grant, () => false)
    authorizedSessions++
  })
  try {
    const origin = await sender.listen({ port: 0, host: '127.0.0.1' })
    const address = origin + '/home'
    const settings = { ...config, address }
    const path = '/private/route/syncserver'
    const head = await fetch(address + '/', { method: 'HEAD' })
    assert.equal(head.headers.get('x-pictelier-sync-enabled'), 'yes')
    assert.ok(!JSON.stringify([...head.headers]).includes(path))
    assert.equal(await (await fetch(address + '/')).text(), 'homepage')
    assert.deepEqual(await checkSource(address), { sourceEnabled: true })
    for (const method of ['GET', 'POST', 'HEAD', 'OPTIONS']) {
      const hidden = await fetch(origin + path, { method })
      assert.equal(hidden.status, 404)
      assert.equal(hidden.headers.get('x-pictelier-sync'), null)
      if (method !== 'HEAD') assert.match(await hidden.text(), /404 Not Found[\s\S]*nginx/)
    }
    sender.config.allowSyncSource = false
    assert.deepEqual(await checkSource(address + '/'), { sourceEnabled: false })
    await assert.rejects(connectChannel(app, settings, 'A'.repeat(16), AbortSignal.timeout(4000)), SourceSyncDisabled)
    sender.config.allowSyncSource = true
    upgraded.length = 0
    const connect = async (credential, cfg = typeof credential === 'string' ? settings : credential.config, start = false) => {
      const signal = AbortSignal.timeout(6000)
      const channel = await connectChannel(app, cfg, credential, signal)
      try {
        assert.equal(channel.sourceVersion, syncVersion)
        if (start) await channel.call('session', {}, signal)
        return channel.grant
      } finally { channel.close() }
    }
    const legacy = { id: randomUUID(), secret, source: identity(sender).fingerprint, receiver, config: { ...settings, includeUsers: false, intervalHours: 1 } }
    sourceDb.setAppSetting('instance_sync_grants', [{ id: legacy.id, encrypted: encryptText(JSON.stringify(legacy), sender.config.appSecret), issuedAt: zero, lastUsedAt: null }])
    assert.equal(sourcePairing.ticket(legacy.id), null)
    assert.equal(sourcePairing.list().grants.length, 0)
    for (const window of [undefined, { start: '01:00', end: '13:01' }]) {
      const old = { ...legacy, config: { ...settings, includeUsers: false }, schedule: { ...limited, window } }
      sourceDb.setAppSetting('instance_sync_grants', [{ id: old.id, encrypted: encryptText(JSON.stringify(old), sender.config.appSecret), issuedAt: zero, lastUsedAt: null }])
      assert.equal(sourcePairing.ticket(old.id), null)
      assert.deepEqual(sourcePairing.list().grants, [])
    }
    for (const includeUsers of [true, false]) {
      const old = { ...legacy, config: { ...settings, includeUsers }, schedule: limited }
      sourceDb.setAppSetting('instance_sync_grants', [{ id: old.id, encrypted: encryptText(JSON.stringify(old), sender.config.appSecret), issuedAt: zero, lastUsedAt: null }])
      db.setAppSetting('instance_sync_slots', [{ ...old.config, version: 2, credential: encryptText(JSON.stringify(old), app.config.appSecret),
        fingerprint: old.source, nextAt: zero, lastAt: null, result: null }])
      assert.equal(sourcePairing.ticket(old.id), null)
      assert.equal(slotList(app)[0].paired, false)
      assert.throws(() => manualInput(app, settings), { message: rejected })
      await runDueSlot(app, async () => assert.fail('retired scope dispatched'), zero)
      assert.ok(slotList(app)[0].paused)
    }
    const issued = sourcePairing.issue(limited)
    assert.equal(sourcePairing.list().pending.includeUsers, false)
    await assert.rejects(connect('A'.repeat(16)), { message: invalidCode })
    await assert.rejects(connect(issued.code, { ...settings, includeUsers: true }), { message: invalidCode })
    const grant = await connect(issued.code)
    assert.deepEqual(upgraded, ['/home/', '/home/', '/home/', path])
    assert.equal(syncInbox(sender).length, 0)
    assert.ok(!JSON.stringify(grant).includes(path))
    assert.deepEqual(grant.schedule, limited)
    assert.equal(grant.config.includeUsers, false)
    await assert.rejects(connect(grant, grant.config, true), { message: outsideWindow, waitMs: 9 * hour })
    assert.deepEqual(upgraded.slice(-2), ['/home/', path])
    console.log('PASS private syncserver: status only before pairing, uniform 404, salted home handshake, authorized same-origin transfer')
    assert.equal(authorizedSessions, 0)
    assert.equal(sourcePairing.list().grants[0].lastUsedAt, null)
    sourceDb.setAppSetting(pauseKey, true)
    assert.throws(() => sourcePairing.use(grant, () => false, true), SourcePaused)
    sourceDb.setAppSetting(pauseKey, false)
    assert.throws(() => sourcePairing.use(grant, () => true, true), SourceBusy)
    sourcePairing.use(grant, () => false, true)
    assert.equal(sourcePairing.list().grants[0].lastUsedAt, zero)
    assert.throws(() => sourcePairing.use(grant, () => false), WindowClosed)
    recordCooldown(sender, grant.receiver, zero)
    await assert.rejects(connect(grant, grant.config, true), SyncCooldown)
    sourceTime = zero + 15 * minute - 1
    assert.throws(() => sourcePairing.use(grant, () => false, true), { waitMs: 1 })
    sourceTime++
    assert.throws(() => sourcePairing.use(grant, () => false, false), WindowClosed)
    sourceTime = zero
    sourceTime += 9 * hour
    const list = sourcePairing.list()
    assert.equal(list.grants[0].receiverVersion, syncVersion)
    sourceDb.setAppSetting(pauseKey, true)
    await assert.rejects(connect(grant, grant.config, true), SourcePaused)
    assert.equal(sourcePairing.list().grants[0].lastUsedAt, zero)
    sourceDb.setAppSetting(pauseKey, false)
    await assert.rejects(connect(grant, { ...grant.config, interval: quarter }), { message: rejected })
    assert.ok(grant.receiver === receiver && grant.source === identity(sender).fingerprint)
    assert.ok(list.fingerprint === short(grant.source) && list.grants[0].fingerprint === short(receiver))
    assert.ok(!JSON.stringify(list).includes(receiver) && !JSON.stringify(list).includes(grant.source))
    assert.ok(!list.pending && !JSON.stringify(list).includes(grant.secret))
    await assert.rejects(connect(issued.code), { message: invalidCode })
    await assert.rejects(connect(grant, { ...settings, includeUsers: true }), { message: rejected })
    await assert.rejects(connect({ ...grant, source: receiver }), { message: rejected })
    await connect(grant, grant.config, true)
    assert.equal(authorizedSessions, 1)
    assert.ok(sourcePairing.revoke(grant.id))
    assert.throws(() => sourcePairing.use(grant, () => false, true), { message: rejected })
    await assert.rejects(connect(grant), { message: rejected })
    assert.equal(authorizedSessions, 1)
    const withUsers = sourcePairing.issue(limited, true)
    assert.equal(sourcePairing.list().pending.includeUsers, true)
    assert.deepEqual(userSyncWindows(sender), [])
    const slots = await updateSlot(app, { ...settings, code: withUsers.code }, (cfg, code) => connect(code, cfg), () => sourceTime)
    assert.ok(slots[0].paired && slots[0].includeUsers && slots[0].fingerprint === list.fingerprint)
    const approved = manualInput(app, settings)
    assert.ok(approved.config.includeUsers && sourcePairing.list().grants[0].includeUsers)
    await connect(approved, approved.config, true)
    assert.equal(authorizedSessions, 2)
    assert.ok(createPairing(sender).list().grants[0].includeUsers)
    assert.deepEqual(userSyncWindows(sender), [limited.window])
    const manualSlot = await connect(sourcePairing.issue(daily, true).code, { ...settings, slot: 2, enabled: false, interval: undefined })
    const duplicate = await connect(sourcePairing.issue(limited, true).code, { ...settings, slot: 3, enabled: false, interval: undefined })
    assert.deepEqual(userSyncWindows(sender), [limited.window, overnight])
    assert.ok(sourcePairing.revoke(manualSlot.id))
    assert.ok(sourcePairing.revoke(duplicate.id))
    assert.deepEqual(userSyncWindows(sender), [limited.window])
    const restricted = await connect(sourcePairing.issue(limited).code)
    assert.equal(restricted.config.includeUsers, false)
    assert.deepEqual(userSyncWindows(sender), [])
    console.log('PASS user-visible hours: active grants only, manual and overnight, sorted unique windows, revoke and re-pair')
    await assert.rejects(connect(approved), { message: rejected })
    assert.ok(sourcePairing.revoke(restricted.id))
    blockTransfer = true
    const pair = async (cfg, code) => {
      const channel = await connectChannel(app, cfg, code, AbortSignal.timeout(6000))
      channel.close()
      return { ...channel.grant, channelUnavailable: channel.channelUnavailable }
    }
    const [blocked] = await updateSlot(app, { ...settings, code: sourcePairing.issue(limited).code }, pair, () => sourceTime)
    assert.ok(blocked.paired && blocked.channelUnavailable && !blocked.enabled && !blocked.nextAt)
    const messages = who => syncInbox(who).filter(item => item.reason.startsWith('channel-'))
    for (const who of [sender, app]) {
      const notices = messages(who)
      assert.equal(notices.length, 1)
      assert.equal(notices[0].reason, who === sender ? 'channel-source' : 'channel-receiver')
      assert.ok(!('incident' in notices[0]) && !JSON.stringify(notices).includes(path))
      markSyncRead(who, [notices[0].id])
    }
    const [enabled] = await updateSlot(app, { ...settings, planRevision: blocked.planRevision }, pair, () => sourceTime)
    assert.ok(enabled.enabled && enabled.nextAt)
    const fail = async saved => {
      await assert.rejects(connect(saved), ChannelUnavailable)
      channelResult(app, saved, true)
      throw new ChannelUnavailable()
    }
    await runDueSlot(app, fail, enabled.nextAt)
    const after = slotList({ ...app })[0]
    assert.ok(after.paired && !after.enabled && !after.reservation && !after.nextAt && after.channelUnavailable)
    await runDueSlot(app, () => assert.fail('failed schedule resumed'), enabled.nextAt + day)
    const retry = manualInput(app, { slot: settings.slot, address, enabled: false })
    await assert.rejects(fail(retry), ChannelUnavailable)
    for (const who of [sender, app]) {
      assert.equal(messages(who).length, 1)
      assert.ok(messages(who)[0].read && !messages(who)[0].resolved)
    }
    blockTransfer = false
    await connect(retry)
    channelResult(app, retry, false)
    for (const who of [sender, app]) assert.ok(messages(who)[0].resolved)
    assert.ok(!slotList(app)[0].enabled && !slotList(app)[0].channelUnavailable)
    assert.equal(authorizedSessions, 2)
    blockTransfer = true
    await assert.rejects(fail(retry), ChannelUnavailable)
    for (const who of [sender, app]) {
      assert.equal(messages(who).length, 2) // a different incident after recovery
      for (let n = 0; n < 52; n++) notifySyncIssue(who, 3, n % 2 ? 'connection' : 'paused')
      assert.equal(syncInbox(who).length, 50)
    }
    await assert.rejects(fail(retry), ChannelUnavailable)
    for (const who of [sender, app]) assert.equal(messages(who).length, 0, 'rolling the inbox must not resend')
    for (const who of [sender, app]) {
      const ids = syncInbox(who).map(item => item.id)
      markSyncRead(who, ids)
      notifySyncIssue(who, 4, 'paused')
      const [fresh] = syncInbox(who)
      deleteSyncMessages(who, ids, true)
      assert.deepEqual(syncInbox(who), [fresh], 'preserve new mail and never unhide old incidents')
    }
    await assert.rejects(fail(retry), ChannelUnavailable)
    for (const who of [sender, app]) assert.equal(messages(who).length, 0)
    console.log('PASS home OK / syncserver unavailable: both inboxes once, paired schedule off, manual recovery without auto-enable')
    console.log('PASS masked peer views, source-only work scope, legacy grant retirement and explicit re-pairing')
    console.log('PASS real TLS pairing, single use, mutual identity, source scope enforcement, reconnect and revocation')
  } finally {
    await sender.close()
    sourceDb.sqlite.close()
  }
} finally {
  sql.close()
  assert.equal(await realpath(work), work)
  assert.equal(path.dirname(work), temp)
  assert.ok(path.basename(work).startsWith('pictelier-maintenance-'))
  await rm(work, { recursive: true })
}
