import { formatCents, planById } from '~/app/Billing/plans'

/**
 * Questions and answers, grouped by the page that asks them. Each answer
 * states only what is decided; where something is not settled it says so.
 */

export interface FaqItem {
  q: string
  a: string
}

const standardPlan = planById('standard')!
const lifetimePlan = planById('lifetime')!
const standardPrice = formatCents(standardPlan.priceCents)
const lifetimePrice = formatCents(lifetimePlan.priceCents)
const maxDevices = standardPlan.maxDevices ?? 2

export const homeFaqs: FaqItem[] = [
  {
    q: 'Can I download TinkerBelle today?',
    a: 'Yes. The 0.x beta is available now for macOS, Windows and Linux on the download page.',
  },
  {
    q: 'What does it run my code against?',
    a: 'Your real Stacks app, booted: its models, actions, jobs, config and queries. A snippet sees what your app sees.',
  },
  {
    q: 'Does it change anything on my server?',
    a: 'TinkerBelle writes nothing on a remote server to run a snippet. Your code can still change data, the same as it would anywhere else, so treat production with care.',
  },
  {
    q: 'Do I have to rerun everything each time?',
    a: 'No. State remains between runs, so a variable you set in one run is still there in the next.',
  },
  {
    q: 'Is it free?',
    a: `Local projects and the sandbox are free. Pro adds remote targets, AI and the built-in MCP server, for ${standardPrice} with a year of updates or ${lifetimePrice} for a lifetime license. Every feature is open while TinkerBelle is in beta.`,
  },
]

export const pricingFaqs: FaqItem[] = [
  {
    q: 'Can I buy Pro now?',
    a: 'Not yet. Every feature is open while TinkerBelle is in beta; checkout opens with the first stable release at the prices on this page.',
  },
  {
    q: 'What happens when my year of updates ends?',
    a: 'You keep the last version you received and its Pro features, for good. That is the perpetual fallback license. Buying again gets you another year of updates.',
  },
  {
    q: 'How many devices can I use?',
    a: `Both Pro Standard and Pro Lifetime activate on ${maxDevices} devices.`,
  },
  {
    q: 'What does the AI cost?',
    a: 'Nothing from us. You bring an API key from your own provider (or run Ollama locally) and pay them directly for what you use.',
  },
  {
    q: 'Is there a team plan?',
    a: 'Team seats are planned. They do not have a price yet, so none is printed here.',
  },
  {
    q: 'Do I need Pro for my own machine?',
    a: 'No. Local projects and the sandbox are free, with no license key and no time limit.',
  },
]

export const downloadFaqs: FaqItem[] = [
  {
    q: 'What is in the beta?',
    a: 'Local projects, the sandbox, SSH, buddy deploy, Docker, Kubernetes, typed result views, the SQL panel, log tailing, AI assistance and the built-in MCP server.',
  },
  {
    q: 'Which platforms are supported?',
    a: 'macOS (Apple silicon .dmg and .zip), Windows (64-bit .msi and .zip) and Linux (x86-64 AppImage, .deb, .rpm and .tar.gz).',
  },
  {
    q: 'What do I need?',
    a: 'A Stacks app to point it at, or the built-in sandbox if you just want to try it.',
  },
]
