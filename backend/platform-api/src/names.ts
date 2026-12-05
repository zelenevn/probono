import { type NameResolver, type Namespace, type ResolvedName, ToolsError } from '@probono/tools'
import { UpstreamError } from './upstream.ts'

export async function resolveOrUpstream(
  resolve: NameResolver,
  name: string,
  namespace: Namespace,
): Promise<ResolvedName | null> {
  try {
    return await resolve(name, namespace)
  } catch (error) {
    if (error instanceof ToolsError && error.reason === 'resolver_failed') {
      throw new UpstreamError('ens_unavailable', error.message, { cause: error })
    }
    throw error
  }
}
