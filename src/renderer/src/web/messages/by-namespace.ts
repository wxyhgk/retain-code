import type { ResourceLanguage } from 'i18next'

/** A language's catalogs by namespace, the name of each one's file. */
export function byNamespace(files: Record<string, Record<string, unknown>>): ResourceLanguage {
  return Object.fromEntries(
    Object.entries(files).map(([path, messages]) => [
      /([^/]+)\.json$/.exec(path)![1]!,
      messages as ResourceLanguage[string],
    ]),
  )
}
