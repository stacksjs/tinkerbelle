import { licensing, orders } from '@stacksjs/commerce'
import { route } from '@stacksjs/router'
import { sendLicenseEmail } from '@stacksjs/defaults/app/Mail/LicenseEmail.ts'

/**
 * Payment webhook and software licensing routes mounted explicitly at the
 * document root (`/webhooks/payments` and `/licenses/*`) so production
 * deployments with `STACKS_DEFAULT_ROUTES=none` still serve license
 * activation, verification, deactivation, and payment webhooks.
 */
licensing.registerDefaultLicenseMailer(sendLicenseEmail)

route.post('/webhooks/payments', request => orders.receivePaymentWebhook(request)).skipCsrf()

route.post('/licenses/activate', 'Actions/Commerce/Licensing/LicenseActivateAction').skipCsrf().rateLimit(20, 'minute')
route.post('/licenses/deactivate', 'Actions/Commerce/Licensing/LicenseDeactivateAction').skipCsrf().rateLimit(20, 'minute')
route.post('/licenses/check', 'Actions/Commerce/Licensing/LicenseCheckAction').skipCsrf().rateLimit(60, 'minute')

route.post('/licenses/resend', 'Actions/Commerce/Licensing/LicenseResendAction').rateLimit(10, 'minute')
route.post('/licenses/transfer', 'Actions/Commerce/Licensing/LicenseTransferAction').rateLimit(5, 'minute')

route.get('/licenses/seats', 'Actions/Commerce/Licensing/LicenseSeatIndexAction').middleware('auth')
route.post('/licenses/seats', 'Actions/Commerce/Licensing/LicenseSeatStoreAction').middleware('auth')
route.delete('/licenses/seats', 'Actions/Commerce/Licensing/LicenseSeatDestroyAction').middleware('auth')
