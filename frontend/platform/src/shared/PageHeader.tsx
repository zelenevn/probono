import type { ReactNode } from 'react'
import s from './PageHeader.module.css'

export function PageHeader({
  title,
  lede,
  children,
}: {
  title: string
  lede?: ReactNode
  children?: ReactNode
}) {
  return (
    <header className={s.header}>
      <h1 className={s.title}>{title}</h1>
      {lede && <p className={s.lede}>{lede}</p>}
      {children}
    </header>
  )
}
