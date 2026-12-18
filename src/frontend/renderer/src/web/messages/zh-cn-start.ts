import { byNamespace } from './by-namespace'

// What the pages before the app show: the sign-in, the pairing and the account page.
export const messages = byNamespace(
  import.meta.glob<Record<string, unknown>>('@shared/locales/zh-CN/{common,settings,web}.json', {
    eager: true,
    import: 'default',
  }),
)
