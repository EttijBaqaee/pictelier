import { createServer } from 'node:http'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

type ConfigurationError = { en: string; zh: string }
type StartupPageOptions = { host: string; port: number; basePath: string; webDistDir: string }

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)

function readPageAssets(webDistDir: string) {
  const assets = new Map<string, { bytes: Buffer; type: string }>()
  try { assets.set('icon.svg', { bytes: readFileSync(path.join(webDistDir, 'pwa-icon.svg')), type: 'image/svg+xml' }) } catch { /* Standalone source runs can omit built assets. */ }
  try {
    const directory = path.join(webDistDir, 'assets')
    const index = readFileSync(path.join(webDistDir, 'index.html'), 'utf8')
    const styles = [...index.matchAll(/href=["'][^"']*\/assets\/([A-Za-z0-9_-]+\.css)["']/g)]
    const fonts = styles.flatMap((match) => readFileSync(path.join(directory, match[1]), 'utf8').match(/@font-face\s*\{[^}]*\}/g) ?? [])
      .filter((face) => /Noto Sans SC|Maple Mono/.test(face))
    if (fonts.length) {
      const css = fonts.join('\n')
      const available = new Set(readdirSync(directory))
      for (const match of css.matchAll(/(?:\.\/)?([A-Za-z0-9_-]+\.woff2)/g)) {
        if (available.has(match[1])) assets.set(match[1], { bytes: readFileSync(path.join(directory, match[1])), type: 'font/woff2' })
      }
      assets.set('fonts.css', { bytes: Buffer.from(css), type: 'text/css; charset=utf-8' })
    }
  } catch { /* The diagnostic page remains usable without frontend files. */ }
  return assets
}

// This server runs before config parsing completes. It never opens a database,
// starts a task worker, loads business routes, or accepts configuration writes.
export async function pauseForCredentialConfiguration(errors: ConfigurationError[], options: StartupPageOptions): Promise<never> {
  const report = () => {
    console.error(`[Pictelier] CONFIG_ERROR: ${errors.map((error) => error.en).join('; ')}. Application startup is paused; the container remains running. Set both credentials to at least 8 characters without whitespace, then recreate the container. Do not change an existing APP_SECRET without migrating encrypted data.`)
    console.error(`[Pictelier] 配置错误：${errors.map((error) => error.zh).join('；')}。应用暂停启动，容器保持运行。请将两项凭据均设置为至少 8 个字符且不含空白，然后重新创建容器。更换已有 APP_SECRET 前须先迁移加密数据，不能直接修改。`)
  }
  report()
  const assets = readPageAssets(options.webDistDir)
  const prefix = `${options.basePath}/startup-assets/`
  let version = ''
  try { version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version } catch { /* Version is decorative. */ }
  const page = Buffer.from(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>配置未完成 · Pictelier</title>
${assets.has('fonts.css') ? `<link rel="stylesheet" href="${prefix}fonts.css">` : ''}
<style>
:root{color-scheme:light;--bg:#fafafa;--card:#fff;--border:#e4e4e7;--text:#18181b;--muted:#71717a;--blue:#2563eb;--soft:#eff6ff;--warning:#fff7ed;--warning-border:#fed7aa;--warning-text:#9a3412;--danger:#dc2626}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#09090b;--card:#18181b;--border:#ffffff14;--text:#f4f4f5;--muted:#a1a1aa;--blue:#93c5fd;--soft:#3b82f61a;--warning:#f9731612;--warning-border:#fb923c33;--warning-text:#fdba74;--danger:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:'Noto Sans SC','PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.65}main{min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:32px 16px}.card{width:100%;max-width:560px;padding:24px;border:1px solid var(--border);border-radius:16px;background:var(--card);box-shadow:0 20px 25px -5px #0000001a}header{display:flex;align-items:center;gap:8px;font-size:18px;font-weight:600}header img{width:24px;height:24px}.mark{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:6px;background:var(--soft);color:var(--blue)}.status{display:inline-block;margin-top:20px;padding:3px 10px;border-radius:999px;background:var(--soft);color:var(--blue);font-size:12px}h1{font-size:20px;line-height:1.4;margin:12px 0 4px}p{margin:0}small,.en{display:block;color:var(--muted);font-size:12px}ul{list-style:none;padding:0;margin:20px 0;display:grid;gap:8px}li{padding:10px 12px;border:1px solid var(--warning-border);border-radius:12px;background:var(--warning)}li strong{font-size:14px;font-weight:500;color:var(--warning-text)}.instructions{padding-top:16px;border-top:1px solid var(--border)}.instructions p+p{margin-top:12px}code{font-family:'Maple Mono',monospace;font-size:12px}.note{margin-top:16px;color:var(--danger);font-size:12px;font-weight:700}.note .en{color:inherit;font-weight:inherit}.version{color:var(--muted);font-size:12px;font-weight:500}@media(max-width:420px){.card{padding:20px}h1{font-size:18px}}
</style></head><body><main><section class="card"><header>${assets.has('icon.svg') ? `<img src="${prefix}icon.svg" alt="">` : '<span class="mark" aria-hidden="true">P</span>'}<span>绘坊 · Pictelier</span></header>
<span class="status">启动已暂停 · Startup paused</span><h1>请先完善部署配置</h1><p class="en" lang="en">Complete the deployment configuration to continue.</p>
<ul>${errors.map((error) => `<li><strong>${escapeHtml(error.zh)}</strong><span class="en" lang="en">${escapeHtml(error.en)}</span></li>`).join('')}</ul>
<div class="instructions"><p>请在编排环境变量中设置 <code>APP_SECRET</code> 和 <code>ADMIN_PASSWORD</code>，均须至少 8 个字符且不含空白。<span class="en" lang="en">Set both variables to at least 8 characters without whitespace.</span></p><p>保存配置并重新创建容器，然后刷新此页面。<span class="en" lang="en">Save the configuration, recreate the container, then refresh this page.</span></p></div>
<p class="note">已有实例请保留原 APP_SECRET；若必须更换，请先迁移加密数据。<span lang="en" class="en">Keep the existing APP_SECRET. Migrate encrypted data before changing it.</span></p></section>${version ? `<p class="version">v${escapeHtml(String(version))}</p>` : ''}</main></body></html>`)
  const json = Buffer.from(JSON.stringify({ code: 'CONFIG_ERROR', message: '配置未完成，应用暂停启动。Deployment configuration is incomplete; application startup is paused.', errors }))
  const pagePaths = new Set(['/', options.basePath, `${options.basePath}/`])
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    response.setHeader('Connection', 'close')
    let pathname = ''
    try { pathname = new URL(request.url ?? '/', 'http://localhost').pathname } catch { /* Return the generic configuration error. */ }
    const readOnly = request.method === 'GET' || request.method === 'HEAD'
    const asset = readOnly && pathname.startsWith(prefix) ? assets.get(pathname.slice(prefix.length)) : undefined
    const html = readOnly && pagePaths.has(pathname)
    const body = asset?.bytes ?? (html ? page : json)
    response.writeHead(asset ? 200 : 503, { 'Content-Type': asset?.type ?? (html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8'), 'Content-Length': body.length })
    response.end(request.method === 'HEAD' ? undefined : body)
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1_000
  server.maxHeadersCount = 32
  server.maxRequestsPerSocket = 1
  server.on('error', () => console.error('[Pictelier] 无法监听临时配置提示页，请检查 HOST、PORT 和端口占用。Could not listen for the configuration page; check HOST, PORT, and port conflicts.'))
  if (Number.isInteger(options.port) && options.port > 0 && options.port <= 65535) {
    try { server.listen(options.port, options.host) } catch { console.error('[Pictelier] 临时配置提示页无法启动。Could not start the configuration page.') }
  } else console.error('[Pictelier] PORT 无效，临时配置提示页无法启动。Invalid PORT; could not start the configuration page.')
  return await new Promise<never>(() => {
    const timer = setInterval(report, 60_000)
    const stop = () => {
      clearInterval(timer)
      server.closeAllConnections()
      if (!server.listening) process.exit(0)
      server.close(() => process.exit(0))
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  })
}
