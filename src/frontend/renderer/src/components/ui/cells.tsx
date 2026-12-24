import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@renderer/lib/utils'

const CELLS = {
  topStart: 'top-start',
  top: 'top',
  topEnd: 'top-end',
  start: 'start',
  center: 'center',
  end: 'end',
  bottomStart: 'bottom-start',
  bottom: 'bottom',
  bottomEnd: 'bottom-end',
} as const

type CellName = keyof typeof CELLS
const NAMES = Object.keys(CELLS) as CellName[]

/** The side cells of each row; without one, the row's middle takes its width too. */
const SIDES: Partial<Record<CellName, readonly [CellName, CellName]>> = {
  top: ['topStart', 'topEnd'],
  center: ['start', 'end'],
  bottom: ['bottomStart', 'bottomEnd'],
}

export type CellsProps = Omit<ComponentProps<'div'>, 'children'> &
  Partial<Record<CellName, ReactNode>> & {
    /** Cells of controls, which keep their width while the others give way. */
    keep?: readonly CellName[]
    /** Classes of single cells, such as how one lays out what it holds. */
    cell?: Partial<Record<CellName, string>>
  }

const isEmpty = (node: ReactNode): boolean =>
  node === undefined || node === null || node === false || node === ''

/**
 * A bounded part cut in nine cells (styles/cells.css): each holds its own content, and none can
 * push another out of the part. The sides' controls go in `keep`; words go where they can be cut.
 */
export function Cells({ keep, cell, className, ...props }: CellsProps) {
  const content: Partial<Record<CellName, ReactNode>> = {}
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(props)) {
    if (Object.hasOwn(CELLS, key)) content[key as CellName] = value as ReactNode
    else rest[key] = value
  }
  return (
    <div {...rest} className={cn('cells', className)}>
      {NAMES.map((name) => {
        if (isEmpty(content[name])) return null
        const sides = SIDES[name]
        return (
          <div
            key={name}
            data-cell={CELLS[name]}
            data-keep={keep?.includes(name) ? '' : undefined}
            data-from-start={sides && isEmpty(content[sides[0]]) ? '' : undefined}
            data-to-end={sides && isEmpty(content[sides[1]]) ? '' : undefined}
            className={cell?.[name]}
          >
            {content[name]}
          </div>
        )
      })}
    </div>
  )
}
