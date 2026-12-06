// Every time on the platform is shown in UTC and labelled as such.

/** An ISO 8601 string or epoch milliseconds, such as Query's `dataUpdatedAt`. */
type Instant = string | number

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const dayYear = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
})
const time = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
})
const timeSec = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: 'UTC',
})

/** "5 Dec" this year, "5 Dec 2025" in any other year. */
export const formatDay = (at: Instant) => {
  const d = new Date(at)
  return (d.getUTCFullYear() === new Date().getUTCFullYear() ? day : dayYear).format(d)
}

/** "18:02 UTC", or "16:19:24 UTC" with seconds. */
export const formatTime = (at: Instant, seconds = false) =>
  `${(seconds ? timeSec : time).format(new Date(at))} UTC`

/** "5 Dec, 18:00 UTC", or "5 Dec, 18:00:52 UTC" with seconds. */
export const formatDayTime = (at: Instant, seconds = false) =>
  `${formatDay(at)}, ${formatTime(at, seconds)}`

/** "5 Dec, 18:00", for a table whose column header says UTC. */
export const formatDayClock = (at: Instant) => `${formatDay(at)}, ${time.format(new Date(at))}`
