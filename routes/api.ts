import { route } from '@stacksjs/router'

/**
 * This file is the entry point for your application's API routes.
 * The routes defined here are automatically registered. Last but
 * not least, you may also create any other `routes/*.ts` files.
 *
 * Every route in this file is mounted under `/api`. The prefix comes from
 * the `'api'` key in `app/Routes.ts` and lines up with the path the dev
 * proxy forwards (`/api/*`). Paths at the document root belong in a route file
 * whose registry entry sets `prefix: ''`.
 *
 * Framework routes (auth, dashboard, commerce, CMS, etc.) are loaded
 * automatically from storage/framework/defaults/routes/dashboard.ts.
 * You do NOT need to define them here — only add your own custom routes.
 *
 * @see https://docs.stacksjs.com/routing
 */

// `/coming-soon` is served as an STX view from
// `storage/framework/defaults/resources/views/coming-soon.stx`. The
// view auto-resolves through stx-serve, so no route registration is
// needed here. To activate the holding page across the whole app:
//
//   ./buddy coming-soon [--secret=my-magic-token]
//
// Launch the site with `./buddy launch`. Maintenance mode (503 page,
// distinct cookie + state file) is the separate `./buddy down` /
// `./buddy up` pair.

// The desktop app's update feed. Mounted here by name so it is served whatever
// STACKS_DEFAULT_ROUTES says: production runs with the default bundles off.
route.get('/updates/{platform}/{arch}', 'Actions/Desktop/UpdateFeedAction').rateLimit(60, 'minute')
// A published build, streamed from the updates disk: what the feed's manifests and the download page link to.
route.get('/updates/files/{channel}/{target}/{version}/{file}', 'Actions/Desktop/UpdateArtifactAction').rateLimit(60, 'minute')
// The newest build for a platform, as a redirect. The site's download button points here.
route.get('/download/{platform}', 'Actions/Desktop/LatestDownloadAction').rateLimit(60, 'minute')
// Start a Pro checkout session on POST only (never on GET), protected by Stacks CSRF & rate limiting.
route.post('/checkout', 'Actions/Billing/CheckoutAction').rateLimit(10, 'minute')
