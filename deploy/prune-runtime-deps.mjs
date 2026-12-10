import { access, readdir, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

// Keep the SQLite runtime binding and JavaScript loader, not its build inputs.
const modules = await realpath(process.argv[2])
const sqlite = await realpath(path.join(modules, 'better-sqlite3'))
if (!sqlite.startsWith(`${modules}${path.sep}`)) throw new Error('SQLite is outside node_modules')
const prebuilds = path.join(sqlite, 'prebuilds')
let hasPrebuilds = true
try {
  await access(prebuilds)
} catch (error) {
  if (error.code !== 'ENOENT') throw error
  hasPrebuilds = false
}
if (hasPrebuilds) {
  const platform = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
    ? 'linuxmusl' : process.platform
  const binding = `${platform}-${process.arch}.node`
  await access(path.join(prebuilds, binding))
  for (const name of await readdir(prebuilds)) {
    if (name !== binding) await rm(path.join(prebuilds, name), { recursive: true, force: true })
  }
  await rm(path.join(sqlite, 'build'), { recursive: true, force: true })
} else {
  const release = path.join(sqlite, 'build', 'Release')
  await access(path.join(release, 'better_sqlite3.node'))
  for (const item of await readdir(path.join(sqlite, 'build'))) {
    if (item !== 'Release') await rm(path.join(sqlite, 'build', item), { recursive: true, force: true })
  }
  for (const item of await readdir(release)) {
    if (item !== 'better_sqlite3.node') await rm(path.join(release, item), { recursive: true, force: true })
  }
}
for (const name of ['deps', 'src', 'binding.gyp']) {
  await rm(path.join(sqlite, name), { recursive: true, force: true })
}

// Runtime packages keep JavaScript, native binaries, package metadata and license
// notices. Type declarations, source maps and package development fixtures are
// not loaded by the production server. Do not remove generic src/lib folders:
// several packages use those directories as their actual JavaScript entrypoints.
const developmentDirectories = new Set(['test', 'tests', '__tests__', 'benchmark', 'benchmarks', 'example', 'examples', '.github', '.nyc_output', 'coverage'])
async function pruneDevelopmentFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (developmentDirectories.has(entry.name)) await rm(target, { recursive: true, force: true })
      else await pruneDevelopmentFiles(target)
    } else if (entry.isFile() && (/\.d\.(?:c|m)?ts$|\.map$/i.test(entry.name) || /^(?:changelog|history|contributing)(?:\.|$)/i.test(entry.name))) {
      await rm(target)
    }
  }
}
await pruneDevelopmentFiles(modules)
// This image uses the verified native Sharp binding. The locked dependency tree
// uses these optional helpers only for its unused WASM fallback.
const require = createRequire(path.join(modules, 'sharp', 'package.json'))
const sharpPlatform = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
  ? 'linuxmusl' : process.platform
require(`@img/sharp-${sharpPlatform}-${process.arch}/sharp.node`)
for (const name of ['@img/sharp-wasm32', '@emnapi/runtime', 'tslib']) {
  await rm(path.join(modules, name), { recursive: true, force: true })
}
// Zod ships compiled entrypoints alongside its TypeScript development sources.
await rm(path.join(modules, 'zod', 'src'), { recursive: true, force: true })
