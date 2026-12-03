import { NavLink, Outlet } from 'react-router'
import wordmark from '../../../docs/design/assets/wordmark.png'
import { env } from '../integrations/env'
import s from './Layout.module.css'

const nav = [
  { to: '/', label: 'Grants', end: true },
  { to: '/providers', label: 'Providers' },
  { to: '/lab', label: 'For labs' },
  { to: '/donor', label: 'For donors' },
]

export function Layout() {
  return (
    <div className={s.shell}>
      {env.mocks && (
        <p className={s.sampleBanner} role="status">
          Sample data. This preview replays recorded responses, not live sources.
        </p>
      )}
      <header className={s.header}>
        <a className={s.brand} href={env.landingUrl}>
          <img src={wordmark} alt="Probono for science" />
        </a>
        <nav aria-label="Main">
          <ul className={s.nav}>
            {nav.map((item) => (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) => (isActive ? s.active : undefined)}
                >
                  {item.label}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main className={s.main}>
        <Outlet />
      </main>
    </div>
  )
}
