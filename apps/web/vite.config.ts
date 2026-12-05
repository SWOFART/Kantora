import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type ProxyOptions } from 'vite'

const sourceWrite = /^\/api\/sources\/(wallet|x|feed)$/
const apiProxy: ProxyOptions = {
  target: process.env.KANTORA_API_ORIGIN ?? 'http://127.0.0.1:4100',
  changeOrigin: true,
  rewrite: path => path.slice('/api'.length),
  configure(proxy) {
    proxy.on('proxyReq', (request, incoming) => {
      request.removeHeader('cookie')
      if (incoming.method !== 'POST') request.removeHeader('authorization')
    })
  },
  bypass(request, response) {
    if (request.method === 'GET' || request.method === 'HEAD') return
    if (request.method === 'POST' && sourceWrite.test(request.url ?? '')) {
      if (/^Bearer [^\s]+$/i.test(request.headers.authorization ?? '')) return
      response.writeHead(403, {'Content-Type': 'application/json'}).end(JSON.stringify({message: 'Owner access required.'}))
      return request.url ?? '/'
    }
    response.writeHead(405, {Allow: 'GET, HEAD'}).end()
    return request.url ?? '/'
  },
}

const proxy = {
  '^/api/(health|manifest|events|decisions|agents|sources|research/(keys|offers))(/[^/?]+)?(\\?.*)?$': apiProxy,
}

export default defineConfig({
  plugins: [tailwindcss()],
  server: {proxy},
  preview: {proxy},
})
