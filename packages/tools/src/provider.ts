import { ToolsError } from './errors.ts'

export function resolveProvider(target: string | URL): URL {
  let url: URL
  try {
    url = new URL(target)
  } catch (error) {
    throw new ToolsError('endpoint_invalid', `not a URL: ${String(target)}`, { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolsError('endpoint_invalid', `unsupported protocol ${url.protocol}`)
  }
  if (url.username || url.password) {
    throw new ToolsError('endpoint_invalid', 'credentials in the provider URL are not allowed')
  }
  return url
}
