// Inline icons from the design boards. All decorative: aria-hidden.
const stroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

export const ArrowRight = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8h9.5M9 4.5L12.5 8 9 11.5" {...stroke} />
  </svg>
)
export const ArrowUpRight = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 4.5h6v6M11.5 4.5l-7 7" {...stroke} />
  </svg>
)
export const Download = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2.5v8M4.5 7L8 10.5 11.5 7M3 13.5h10" {...stroke} />
  </svg>
)
export const CopyIcon = () => (
  <svg className="pb-icon-copy" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" {...stroke} />
    <path
      d="M10.5 3.5v-.5A1.5 1.5 0 009 1.5H3A1.5 1.5 0 001.5 3v6A1.5 1.5 0 003 10.5h.5"
      {...stroke}
    />
  </svg>
)
export const DoneIcon = () => (
  <svg className="pb-icon-done" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3.5 8.5l3 3 6-7" {...stroke} />
  </svg>
)
