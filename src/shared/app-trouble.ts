// What is wrong with an app, in lines for the agent that is to fix it: one line each, whatever the
// app's own errors and programs wrote, so a block they are quoted in stays whole.

import { snippet } from './artifact-runtime/page-messages'
import type { AppError, AppSummary } from './mini-apps'

const ERRORS_SENT = 20
const LOG_LINES_SENT = 60
const LINE_CHARS = 500

export function troubleLines(
  app: Pick<AppSummary, 'id' | 'manifest' | 'folder' | 'problem' | 'failure'>,
  errors: readonly AppError[],
  lines: readonly string[],
): string[] {
  const one = (text: string): string => snippet(text, LINE_CHARS)
  return [
    `app: ${app.id}, "${one(app.manifest.name)}"`,
    `folder: ${one(app.folder)}`,
    ...(app.problem ? [`app.json: ${one(app.problem)}`] : []),
    ...(app.failure ? [`failure: ${one(app.failure)}`] : []),
    ...errors
      .slice(-ERRORS_SENT)
      .map(
        (error) => `error: ${one(error.message)}${error.source ? ` (${one(error.source)})` : ''}`,
      ),
    ...(lines.length > 0 ? ['log:', ...lines.slice(-LOG_LINES_SENT).map(one)] : []),
  ]
}
