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

/**
 * Production builds only: minify the final index.html, including inline scripts and styles,
 * and drop comments. Vite already minifies and mangles the JS and CSS bundles.
 */
export function minifyHtml(): Plugin {
  return {
    name: 'probono-minify-html',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: async (html) => {
        const { minify } = await import('html-minifier-terser')
        return minify(html, {
          collapseWhitespace: true,
          conservativeCollapse: true,
          removeComments: true,
          removeRedundantAttributes: true,
          minifyCSS: true,
          minifyJS: true,
        })
      },
    },
  }
}

/** Explicit production output: minified and mangled JS and CSS, no published source maps. */
export const productionBuild = {
  outDir: 'dist',
  emptyOutDir: true,
  minify: true,
  cssMinify: true,
  sourcemap: false,
  // Keep every image a separate, cacheable file instead of inlining small ones as base64.
  assetsInlineLimit: 0,
} as const
