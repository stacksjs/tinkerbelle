import type { PhoneConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Phone Configuration**
 *
 * This configuration defines your phone/voice service options.
 * Powered by Amazon Connect for enterprise-grade telephony.
 */
export default {
  enabled: false, // TinkerBelle does not use Amazon Connect telephony.

  provider: 'connect', // Amazon Connect

  instance: {
    alias: env.CONNECT_INSTANCE_ALIAS || `${env.APP_NAME?.toLowerCase() || 'tinkerbelle'}-phone`,
    inboundCallsEnabled: false,
    outboundCallsEnabled: false,
  },

  phoneNumbers: [],

  notifications: {
    incomingCall: {
      enabled: false,
      channels: ['email'],
    },
    missedCall: {
      enabled: false,
      channels: ['email'],
    },
    voicemail: {
      enabled: false,
      channels: ['email'],
    },
  },

  voicemail: {
    enabled: false,
    transcription: false,
    maxDurationSeconds: 120,
    greeting: '',
  },

  forwarding: {
    enabled: false,
    rules: [],
  },

  businessHours: {
    timezone: 'America/Los_Angeles',
    schedule: [
      { day: 'MONDAY', start: '11:30', end: '20:00' },
      { day: 'TUESDAY', start: '11:30', end: '20:00' },
      { day: 'WEDNESDAY', start: '11:30', end: '20:00' },
      { day: 'THURSDAY', start: '11:30', end: '20:00' },
      { day: 'FRIDAY', start: '11:30', end: '20:00' },
      { day: 'SATURDAY', start: '11:30', end: '20:00' },
      { day: 'SUNDAY', start: '11:30', end: '20:00' },
    ],
  },
} satisfies PhoneConfig
