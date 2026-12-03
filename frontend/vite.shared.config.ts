import { normalizePath, type Plugin } from 'vite'

/**
 * Dev only: index.html links ../styles and ../docs, which resolve to /styles/… and /docs/… in
 * the browser but sit outside each site's Vite root. Serve them from frontend/ through /@fs/.
 * Production builds resolve these paths without help.
 */
export function sharedAssets(frontendDir: string): Plugin {
  // Forward slashes with one leading slash, so Windows paths (C:\\…) work too.
  const fsBase = `/@fs/${normalizePath(frontendDir).replace(/^\//, '')}`
  return {
    name: 'probono-shared-assets',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url && /^\/(styles|docs)\//.test(req.url)) req.url = `${fsBase}${req.url.slice(1)}`
        next()
      })
    },
  }
}
