import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalizeDevProxyConfig } from './src/lib/devProxy.ts'

const root = fileURLToPath(new URL('.', import.meta.url))
const guidePath = fileURLToPath(new URL('./agent.md', import.meta.url))
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8'))

function loadDevProxyConfig() {
  try {
    return normalizeDevProxyConfig(
      JSON.parse(readFileSync(new URL('./dev-proxy.config.json', import.meta.url), 'utf-8')) as unknown,
    )
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') return null
    throw error
  }
}

export default defineConfig(({ command }) => {
  const devProxyConfig = command === 'serve' ? loadDevProxyConfig() : null

  return {
    root,
    plugins: [react(), tailwindcss(), {
      name: 'pictelier-agent-guide',
      transformIndexHtml: command === 'serve' ? () => [{
        tag: 'link',
        attrs: { rel: 'help', type: 'text/markdown', href: './agent.md', title: 'Pictelier AI scripting guide' },
        injectTo: 'head',
      }] : undefined,
      buildStart() {
        this.addWatchFile(guidePath)
      },
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'agent.md', source: readFileSync(guidePath, 'utf-8') })
      },
      configureServer(server) {
        server.middlewares.use('/agent.md', (_request, response) => {
          response.setHeader('Content-Type', 'text/markdown; charset=utf-8')
          response.setHeader('Cache-Control', 'no-cache')
          response.end(readFileSync(guidePath, 'utf-8'))
        })
      },
    }],
    base: './',
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __DEV_PROXY_CONFIG__: JSON.stringify(devProxyConfig),
    },
    server: {
      host: true,
      allowedHosts: ['xian-yu.top', '.xian-yu.top'],
      proxy:
        {
          ...(devProxyConfig?.enabled
            ? {
                [devProxyConfig.prefix]: {
                  target: devProxyConfig.target,
                  changeOrigin: devProxyConfig.changeOrigin,
                  secure: devProxyConfig.secure,
                  rewrite: (path) =>
                    path.replace(
                      new RegExp(`^${devProxyConfig.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
                      '',
                    ),
                },
              }
            : {}),
          '/api': {
            target: 'http://127.0.0.1:8787',
            changeOrigin: true,
            secure: false,
          },
          '/media': {
            target: 'http://127.0.0.1:8787',
            changeOrigin: true,
            secure: false,
          },
        },
    },
  }
})
