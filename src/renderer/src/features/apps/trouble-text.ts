import { troubleLines } from '@shared/app-trouble'
import { block, boundary } from '@renderer/features/artifacts/anchors'
import { i18n } from '@renderer/lib/i18n'

/** What the agent is told of an app that does not work, its own words quoted as data. */
export function troubleText(...trouble: Parameters<typeof troubleLines>): string {
  const data = troubleLines(...trouble)
  const mark = boundary(data)
  return [i18n.t('apps:prompt.fix'), i18n.t('apps:prompt.data', { mark }), block(mark, data)].join(
    '\n\n',
  )
}
