// Run after building the server. No application data or deployment credentials required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const project = fileURLToPath(new URL('../../', import.meta.url))
const temporary = await realpath(tmpdir())
const work = await mkdtemp(path.join(temporary, 'pictelier-startup-'))
const data = path.join(work, 'data')
const fake = randomUUID()
const main = path.join(data, 'app.db')
const run = async (invalid, callback, preflight = false, prefixes = {}) => {
  const picker = createServer().listen(0, '127.0.0.1')
  await once(picker, 'listening')
  const { port } = picker.address()
  await new Promise(resolve => picker.close(resolve))
  const endpoint = `http://127.0.0.1:${port}`
  const proc = spawn(process.execPath, [path.join(project, 'server/dist/index.js')], {
    cwd: work, stdio: 'ignore', env: {
      PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), APP_BASE_PATH: 'preview', DATA_DIR: data,
      WEB_DIST_DIR: path.join(project, 'dist'), APP_SECRET: invalid ? '' : randomUUID(), ADMIN_PASSWORD: fake,
      PICTELIER_DATA_PREFLIGHT_FAILED: preflight ? '1' : '0',
      ...prefixes,
    },
  })
  const get = async route => {
    const response = await fetch(endpoint + route, { signal: AbortSignal.timeout(4000) })
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const text = await response.text()
    assert(!text.includes(work) && !text.includes(fake), 'Private values should never be displayed')
    return text
  }
  try {
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) throw Error('Diagnostic process exited')
      if (await fetch(endpoint + '/health').then(r => r.status === 503, () => false)) break
      await sleep(60)
    }
    const info = JSON.parse(await get('/health'))
    assert(!JSON.stringify(info).includes('app.db'))
    assert.equal(info.code, invalid || Object.keys(prefixes).length ? 'CONFIG_ERROR' : preflight ? 'DATABASE_OPEN_ERROR' : 'DATABASE_CHECK_ERROR')
    const first = await get(prefixes.APP_BASE_PATH ? '/' : '/preview/')
    assert(first.includes('启动诊断') && first.includes('app.db-wal') && first.includes('app.db-shm'))
    assert((await get('/')).includes('Free / total'))
    assert.equal((await fetch(endpoint+'/api/tasks',{method:'POST'})).status,503)
    await callback(first,get,endpoint)
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, 'exit'); proc.kill('SIGTERM'); await closed
    }
  }
}
try {
  await writeFile(path.join(work,'.env'), fake)
  const fields = ['APP_BASE_PATH', 'ASSETS_BASE_PATH', 'API_BASE_PATH', 'MEDIA_BASE_PATH', 'HEALTH_BASE_PATH', 'REFERENCE_BASE_PATH', 'SYNCSERVER_BASE_PATH']
  const invalidValues = [` ${fake}`, `${fake} `, `p ${fake}`, ' ', `a\t${fake}`, `${fake}\u3000`, `s\u00a0${fake}`]
  const allInvalid = Object.fromEntries(fields.map((field,i) => [field, invalidValues[i]]))
  for (const prefixes of [...fields.map(field => ({ [field]: allInvalid[field] })), allInvalid]) {
    await run(false, async (page, get) => {
      const { errors } = JSON.parse(await get('/health'))
      assert.equal(errors.length, Object.keys(prefixes).length)
      for (const name of Object.keys(prefixes)) {
        assert(page.includes(`${name} 含有空白字符`))
        assert(errors.some(issue => issue.en === `${name} contains whitespace`))
      }
      await assert.rejects(access(data))
    }, false, prefixes)
  }
  console.log('PASS all seven path prefixes: leading, trailing, embedded, whitespace-only, tab, Unicode; combined errors before SQLite')
  await run(true, async (first,get) => {
    assert(first.includes('全新安装可能尚未建库') && first.includes('36 B'))
    await assert.rejects(access(data))
    await mkdir(data)
    await writeFile(main, '')
    assert((await get('/')).includes('空文件'))
    await writeFile(main, Buffer.alloc(12288, 35))
    assert((await get('/')).includes('12 KiB'))
    if (process.platform !== 'win32') {
      const link = path.join(data,'app.db-wal')
      await symlink(main,link)
      assert((await get('/')).includes('链接，未跟随'))
      await rm(link)
    }
  })
  await run(false, async page => assert(page.includes('未打开数据库')), true)
  await run(false, async page => {
    assert(page.includes('SQLITE_NOTADB') && page.includes('12 KiB'))
  })
  console.log('PASS startup diagnostics: missing, empty, invalid, links, refresh, paths, HTTP 503 and private data')
} finally {
  if (path.dirname(work) === temporary && path.basename(work).startsWith('pictelier-startup-') && await realpath(work) === work) {
    await rm(work,{recursive:true})
  }
}
