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

/**
 * Production builds only: give the lazy wallet stack (Reown AppKit, WalletConnect,
 * hedera-wallet-connect, @hiero-ledger/sdk) its own copies of the libraries it shares with the
 * screens (viem, ox, abitype, @noble/*, @scure/*, ENS normalize). Shared modules would otherwise
 * be compiled with every export the wallet needs and split into extra chunks, so every screen
 * that reads ENS or formats an amount would download more. The copies only load with the wallet.
 * Only those libraries are copied: the wallet packages themselves stay single instances.
 */
export function isolateWalletDeps(): Plugin {
  const TAG = '?pb-wallet'
  const WALLET =
    /node_modules[\\/](@reown|@walletconnect|@hashgraph|@hiero-ledger|@base-org|@coinbase|@safe-global|@lit|lit|ethers)[\\/]/
  const SHARED =
    /node_modules[\\/](viem|ox|abitype|@noble[\\/]\w+|@scure[\\/]\w+|@adraffy[\\/]\w+)[\\/]/
  return {
    name: 'probono-isolate-wallet-deps',
    apply: 'build',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith('\0')) return null
      const tagged = importer.endsWith(TAG)
      if (!tagged && !WALLET.test(importer)) return null
      const resolved = await this.resolve(
        source,
        tagged ? importer.slice(0, -TAG.length) : importer,
        {
          ...options,
          skipSelf: true,
        },
      )
      if (!resolved || resolved.external || resolved.id.includes('?')) return resolved
      return SHARED.test(resolved.id) ? { ...resolved, id: resolved.id + TAG } : resolved
    },
    async load(id) {
      if (!id.endsWith(TAG)) return null
      const { readFile } = await import('node:fs/promises')
      return { code: await readFile(id.slice(0, -TAG.length), 'utf8'), moduleType: 'js' }
    },
  }
}

/** Hosts that only serve previews or local builds: never in search results. */
const PREVIEW_HOST = /(\.workers\.dev|^localhost|^127\.0\.0\.1)$/

/**
 * The site's public address in index.html: %SITE_URL% (no trailing slash), and %SITE_ROBOTS%,
 * which asks search engines not to index preview and local builds. The address comes from
 * `envKey`, else the production domain. With `pages`, the build also writes robots.txt and a
 * sitemap.xml of those paths (the platform's come from its Worker instead).
 */
export function siteUrl(options: {
  envKey: 'VITE_LANDING_URL' | 'VITE_PLATFORM_URL'
  fallback: string
  pages?: string[]
  /** Another site whose sitemap robots.txt names too (the landing names the platform's). */
  alsoSitemapOf?: { envKey: 'VITE_PLATFORM_URL'; fallback: string }
}): Plugin {
  let origin = options.fallback
  let indexable = true
  let otherSitemaps: string[] = []
  return {
    name: 'probono-site-url',
    configResolved(config) {
      origin = (config.env[options.envKey] || options.fallback).replace(/\/+$/, '')
      indexable = !PREVIEW_HOST.test(new URL(origin).hostname)
      const other = options.alsoSitemapOf
      otherSitemaps = other
        ? [`${(config.env[other.envKey] || other.fallback).replace(/\/+$/, '')}/sitemap.xml`]
        : []
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html) =>
        html
          .replaceAll('%SITE_URL%', origin)
          .replaceAll('%SITE_ROBOTS%', indexable ? 'index, follow' : 'noindex'),
    },
    generateBundle() {
      const { pages } = options
      if (!pages) return
      const robots = indexable
        ? [
            'User-agent: *',
            'Allow: /',
            '',
            `Sitemap: ${origin}/sitemap.xml`,
            ...otherSitemaps.map((url) => `Sitemap: ${url}`),
            '',
          ].join('\n')
        : 'User-agent: *\nDisallow: /\n'
      const sitemap = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ...pages.map((path) => `  <url><loc>${origin}${path}</loc></url>`),
        '</urlset>',
        '',
      ].join('\n')
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: robots })
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: sitemap })
    },
  }
}
