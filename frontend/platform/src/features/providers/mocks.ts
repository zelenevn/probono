import type { HttpHandler } from 'msw'

// The directory reads ENS through viem, not HTTP; previews use fixtures.ts via queries.ts.
export const handlers: HttpHandler[] = []
