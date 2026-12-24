import type { RouteRegistry } from '@stacksjs/router'
import defaultRoutes from '@stacksjs/defaults/app/Routes.ts'

/**
 * Route Registry
 *
 * Extends the default route registry with explicit root-mounted billing &
 * licensing routes so payment webhooks and `/licenses/*` remain active even
 * when `STACKS_DEFAULT_ROUTES=none`.
 */
export * from '@stacksjs/defaults/app/Routes.ts'

export default {
  ...defaultRoutes,
  billing: { path: 'billing', prefix: '' },
} satisfies RouteRegistry
