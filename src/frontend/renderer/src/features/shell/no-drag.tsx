import type { ComponentProps } from 'react'
import { cn } from '@renderer/lib/utils'

/** Something clickable inside the drag region. */
export function NoDrag({ children, className, ref, ...props }: ComponentProps<'div'>) {
  return (
    <div ref={ref} {...props} className={cn('app-region-no-drag flex items-center', className)}>
      {children}
    </div>
  )
}
