import { Suspense, useLayoutEffect } from 'react'
import { Link, Outlet, useLocation } from 'react-router'
import planet from '../../../docs/design/assets/planet-160.webp'
import { env } from '../integrations/env'
import { applyMeta, routeMeta } from '../shared/seo/pageMeta'
import { WalletMenu } from '../shared/wallet/WalletMenu'
import s from './Layout.module.css'
import { ScreenBoundary } from './ScreenBoundary'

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
                  <Link to={item.to} aria-current={isCurrent(pathname, item) ? 'page' : undefined}>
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
      {/* Screens load as separate chunks; the nav stays while one arrives. */}
      <ScreenBoundary key={pathname}>
        <Suspense fallback={null}>
          <Outlet />
        </Suspense>
      </ScreenBoundary>
    </div>
  )
}
