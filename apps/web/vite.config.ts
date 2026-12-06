import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Connect, type Plugin, type ProxyOptions } from 'vite'

const rewriteAdmin: Connect.NextHandleFunction = (request, _response, next) => {
  if (/^\/admin\/?(\?.*)?$/.test(request.url ?? '')) {
    request.url = request.url?.replace(/^\/admin\/?/, '/admin.html')
  }
  next()
}
const adminRoute: Plugin = {
  name: 'kantora-admin-entry',
  configureServer(server) { server.middlewares.use(rewriteAdmin) },
  configurePreviewServer(server) { server.middlewares.use(rewriteAdmin) },
}

const adminSession = /^\/api\/owner\/session\/?$/
const sourceWrite = /^\/api\/sources\/(wallet|x|feed|links|import|x\/[1-9]\d{0,24}\/purchase-policy)\/?$/
const sourceChange = /^\/api\/sources\/[^/]+\/?$/
const apiProxy: ProxyOptions = {
  target: process.env.KANTORA_API_ORIGIN ?? 'http://127.0.0.1:4100',
  changeOrigin: true,
  rewrite: path => path.slice('/api'.length),
  configure(proxy) {
    proxy.on('proxyReq', (request, incoming) => {
      const path = (incoming.url ?? '').split('?')[0]
      const ownerRoute = path.startsWith('/owner/') || /^\/(sources|events|decisions)(\/|$)/.test(path) || path === '/health' || path === '/news' || path === '/research/signals'
      if (!ownerRoute) request.removeHeader('cookie')
      request.removeHeader('authorization')
    })
  },
  bypass(request, response) {
    const path = (request.url ?? '').split('?')[0]
    const method = request.method
    if (method === 'GET' || method === 'HEAD') return
    if (method === 'POST' && path === '/api/research/signals') return
    const ownerWrite = (method === 'POST' && path === '/api/owner/trader/pause') ||
      (method === 'PATCH' && (path === '/api/owner/trader/limits' || path === '/api/owner/loops')) || (adminSession.test(path) && (method === 'POST' || method === 'DELETE')) ||
      (method === 'POST' && sourceWrite.test(path)) ||
      ((method === 'PATCH' || method === 'DELETE') && sourceChange.test(path))
    if (ownerWrite) {
      if (request.headers['x-kantora-admin'] === '1') return
      response.writeHead(403, {'Content-Type': 'application/json'}).end(JSON.stringify({message: 'Admin access required.'}))
    } else {
      response.writeHead(405, {Allow: 'GET, HEAD'}).end()
    }
    return request.url ?? '/'
  },
}

const proxy = {
  '^/llms\\.txt$': { ...apiProxy, rewrite: undefined },
  '^/api/(health|manifest|news|events|decisions|agents|owner/(session|trader|research|loops)|sources(?:/x/[^/?]+/purchase-policy)?|research/(keys|offers|signals))(/[^/?]+)?/?(\\?.*)?$': apiProxy,
}

export default defineConfig({
  plugins: [adminRoute, tailwindcss()],
  build: {
    rollupOptions: {
      input: {
        public: fileURLToPath(new URL('./index.html', import.meta.url)),
        admin: fileURLToPath(new URL('./admin.html', import.meta.url)),
      },
    },
  },
  server: {proxy},
  preview: {proxy},
})
