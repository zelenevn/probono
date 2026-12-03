import type { ReactNode } from 'react'
import s from './Page.module.css'

/** Page frame from the platform boards: centred container, 48px top, 96px bottom. */
export function Page({ children, className }: { children: ReactNode; className?: string }) {
  return <main className={className ? `${s.page} ${className}` : s.page}>{children}</main>
}
