import { access, readdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'

// Keep the SQLite runtime binding and JavaScript loader, not its build inputs.
const modules = await realpath(process.argv[2])
const sqlite = await realpath(path.join(modules, 'better-sqlite3'))
if (!sqlite.startsWith(`${modules}${path.sep}`)) throw new Error('SQLite is outside node_modules')
const release = path.join(sqlite, 'build', 'Release')
await access(path.join(release, 'better_sqlite3.node'))
for (const name of ['deps', 'src', 'binding.gyp']) {
  await rm(path.join(sqlite, name), { recursive: true, force: true })
}
for (const item of await readdir(path.join(sqlite, 'build'))) {
  if (item !== 'Release') await rm(path.join(sqlite, 'build', item), { recursive: true, force: true })
}
for (const item of await readdir(release)) {
  if (item !== 'better_sqlite3.node') await rm(path.join(release, item), { recursive: true, force: true })
}
