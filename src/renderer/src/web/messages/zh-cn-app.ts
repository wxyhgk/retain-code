import { byNamespace } from './by-namespace'

export const messages = byNamespace(
  import.meta.glob<Record<string, unknown>>(
    [
      '@shared/locales/zh-CN/*.json',
      '!@shared/locales/*/{common,settings,web}.json',
      '!@shared/locales/*/{main,host,hosts,island,viewers,tray}.json',
    ],
    { eager: true, import: 'default' },
  ),
)
