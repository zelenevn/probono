import type { ReactNode } from 'react'

/** pb-ext: an outside link (HashScan, ENS, reports) with the ↗ marker. Opens in a new tab. */
export function ExtLink({
  href,
  children,
  className,
}: {
  href: string
  children: ReactNode
  className?: string
}) {
  return (
    <a
      className={className ? `pb-ext ${className}` : 'pb-ext'}
      href={href}
      target="_blank"
      rel="noreferrer"
    >
      {children}
    </a>
  )
}
