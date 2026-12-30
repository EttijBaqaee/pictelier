// Build-only test, read through stdin by the production entrypoint. No network
// except the build sandbox's loopback, and no test database in the image.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.getuid(), 1000)
assert.equal(process.getgid(), 1000)
const manifest = '/app/server/package.json'
assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).type, 'module')
for (const dir of ['/app/dist', '/app/server/dist', '/opt/ffmpeg/share/licenses']) {
  for (const file of readdirSync(dir, { recursive: true })) accessSync(`${dir}/${file}`, constants.R_OK)
}
const require = createRequire(manifest)
const db = new (require('better-sqlite3'))(':memory:')
db.exec('SELECT 1')
db.close()
require('sharp')
for (const cmd of ['ffmpeg', 'ffprobe']) execFileSync(cmd, ['-version'], { timeout: 5000 })

const data = mkdtempSync('/tmp/pictelier-build-check-')
const port = '18976' // private RUN --network=none namespace
const app = spawn(process.execPath, ['/app/server/dist/index.js'], {
  env: {
    ...process.env, HOST: '127.0.0.1', PORT: port, DATA_DIR: data,
    APP_SECRET: randomUUID(), ADMIN_PASSWORD: randomUUID(),
    APP_BASE_PATH: 'site', API_BASE_PATH: 'manage', HEALTH_BASE_PATH: 'probe', SYNCSERVER_BASE_PATH: 'exchange',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
})
const exited = once(app, 'exit')
const get = path => fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'error', signal: AbortSignal.timeout(2500) })
try {
  const deadline = Date.now() + 15000
  for (;;) {
    assert(app.exitCode === null && app.signalCode === null, 'Application exited before readiness')
    const response = await get('/probe/health').catch(error => {
      if (error.cause?.code !== 'ECONNREFUSED' || Date.now() >= deadline) throw error
    })
    if (response) {
      assert.equal(response.status, 200)
      assert.equal((await response.json()).ok, true)
      break
    }
    await delay(100)
  }
  const index = await get('/site/')
  assert.equal(index.status, 200)
  assert.match(await index.text(), /<base href="\/site\/">/)
  const head = await fetch(`http://127.0.0.1:${port}/site/`, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(2500) })
  assert.equal(head.headers.get('x-pictelier-sync-enabled'), 'no')
  assert.ok(!JSON.stringify([...head.headers]).includes('/exchange/syncserver'))
  const hidden = await get('/exchange/syncserver')
  assert.equal(hidden.status, 404)
  assert.match(await hidden.text(), /404 Not Found[\s\S]*nginx/)
  assert.equal((await get('/manage/api/auth/status')).status, 200)
  for (const name of ['favicon.ico', 'manifest.webmanifest', 'sw.js']) {
    const response = await get(`/site/${name}`)
    assert.equal(response.status, 200, name)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(`/app/dist/${name}`))
  }
  console.log('PASS production entrypoint UID:GID 1000:1000, SQLite, Sharp, media tools, health, HTML and static files')
} finally {
  if (app.exitCode === null && app.signalCode === null) {
    app.kill('SIGTERM')
    const timer = setTimeout(() => app.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(timer)
  }
  assert.match(data, /^\/tmp\/pictelier-build-check-[A-Za-z0-9]+$/)
  rmSync(data, { recursive: true, force: true })
}
