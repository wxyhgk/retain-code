import { useEffect, useState } from 'react'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { errorMessage } from '@renderer/lib/host'

const LOOK = 'h-[min(26rem,45vh)] w-full rounded-lg border bg-app'

/**
 * The finished page, in a frame without an origin that may do nothing, not even open a link. The
 * app's window trusts only a frame main opened for it; the web client has none and needs none.
 */
export function PreviewFrame({ title, html }: { title: string; html: string }) {
  const frames = window.kettu.genui
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!frames) return
    let current = true
    let opened: string | null = null
    const close = (one: string): void => void frames.closeFrame(one).catch(() => {})
    frames.openSnapshotFrame(html).then(
      (one) => {
        if (!current) return close(one)
        opened = one
        setUrl(one)
      },
      (caught: unknown) => current && setError(errorMessage(caught)),
    )
    return () => {
      current = false
      if (opened) close(opened)
    }
  }, [frames, html])

  if (error) {
    return (
      <p role="alert" className="text-small text-pretty text-danger">
        {error}
      </p>
    )
  }
  if (frames && !url) return <Skeleton className={LOOK} />
  return (
    <iframe
      sandbox=""
      referrerPolicy="no-referrer"
      title={title}
      {...(url ? { src: url } : { srcDoc: html })}
      className={LOOK}
    />
  )
}
