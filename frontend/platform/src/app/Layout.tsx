import { Suspense, useEffect, useLayoutEffect } from 'react'
import { Link, Outlet, useLocation } from 'react-router'
import planet from '../../../docs/design/assets/planet-160.webp'
import { env } from '../integrations/env'
import { applyMeta, routeMeta } from '../shared/seo/pageMeta'
import { WalletMenu } from '../shared/wallet/WalletMenu'
import s from './Layout.module.css'
import { ScreenBoundary } from './ScreenBoundary'
import { warmScreen } from './screens'

// Each item also owns the detail routes under it, e.g. /grants/0142 highlights Grants.
// A donor's own giving (/donor) opens from the wallet menu, and donor agents (/agents) from
// the grants list, the donor name card and decision pages.
const nav = [
  { to: '/', label: 'Grants', match: ['/grants/'] },
  { to: '/payments', label: 'Payments', match: [] },
  { to: '/providers', label: 'Providers', match: [] },
  { to: '/lab', label: 'Lab', match: ['/lab/', '/labs/'] },
]

const isCurrent = (pathname: string, item: (typeof nav)[number]) =>
  pathname === item.to || item.match.some((prefix) => pathname.startsWith(prefix))

export function Layout() {
  const { pathname } = useLocation()
  // The route's title, description and canonical address, before any screen adds its own.
  useLayoutEffect(() => applyMeta(routeMeta(pathname), pathname), [pathname])
  // Once the first screen is up, fetch the other nav screens' code and data in the background,
  // so opening one shows it whole instead of in pieces.
  useEffect(() => {
    const warmAll = () => {
      for (const item of nav) warmScreen(item.to)
    }
    if ('requestIdleCallback' in window) {
      const id = requestIdleCallback(warmAll, { timeout: 3000 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(warmAll, 1500)
    return () => clearTimeout(id)
  }, [])
  return (
    <div className={s.shell}>
      {env.mocks && (
        <p className={s.sampleBanner} role="status">
          <span className="pb-sample">Sample data</span> Sample grants, labs and donors are badged,
          and the wallet is a sample that sends nothing. Live grants, payments and providers are
          read from Hedera and ENS.
        </p>
      )}
      <header className="pb-nav">
        <div className="pb-nav__inner">
          <a className="pb-nav__brand" href={env.landingUrl}>
            <img src={planet} alt="" width={26} height={26} />
            <span>probono</span>
          </a>
          <nav aria-label="Main" className={s.navContents}>
            <ul className="pb-nav__links">
              {nav.map((item) => (
                <li key={item.to}>
                  {/* aria-current="page" is what the pb-nav styles underline. */}
                  <Link
                    to={item.to}
                    aria-current={isCurrent(pathname, item) ? 'page' : undefined}
                    onPointerEnter={() => warmScreen(item.to)}
                    onFocus={() => warmScreen(item.to)}
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <div className="pb-nav__actions">
            <span className="pb-nav__network">Hedera testnet</span>
            <WalletMenu />
          </div>
        </div>
      </header>
      {/* Screens load as separate chunks. The boundary sits outside the per-screen key, so a
          navigation (a transition in React Router) keeps the current screen up until the next
          one's code is in, rather than blanking the page. */}
      <Suspense fallback={null}>
        <ScreenBoundary key={pathname}>
          <Outlet />
        </ScreenBoundary>
      </Suspense>
    </div>
  )
}
