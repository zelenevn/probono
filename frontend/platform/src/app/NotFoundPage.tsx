import { Link } from 'react-router'
import { Page } from '../shared/ui/Page'
import s from './NotFoundPage.module.css'

export function NotFoundPage() {
  return (
    <Page>
      <header className={s.header}>
        <h1 className="pb-title">Page not found</h1>
        <p className={s.lede}>This address doesn't match any grant, lab or page.</p>
        <Link to="/">Back to grants</Link>
      </header>
    </Page>
  )
}
