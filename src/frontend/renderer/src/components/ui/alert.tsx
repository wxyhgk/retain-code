import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'

const alertVariants = cva(
  "group/alert relative grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5 rounded-xl px-3.5 py-3 text-left text-sm shadow-card has-data-[slot=alert-action]:grid-cols-[minmax(0,1fr)_fit-content(60%)] has-data-[slot=alert-action]:gap-x-2.5 has-[>svg]:grid-cols-[auto_minmax(0,1fr)] has-[>svg]:gap-x-2.5 has-[>svg]:has-data-[slot=alert-action]:grid-cols-[auto_minmax(0,1fr)_fit-content(60%)] *:[svg]:row-span-2 *:[svg]:translate-y-0.5 *:[svg]:text-current *:[svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-card text-card-foreground',
        destructive:
          'bg-card text-destructive *:data-[slot=alert-description]:text-secondary *:[svg]:text-current',
        warning:
          'bg-card text-primary *:data-[slot=alert-description]:text-secondary *:[svg]:text-warning',
        // Something to decide or a task under way, such as an agent update: the icon in its color.
        info: 'bg-card text-primary *:data-[slot=alert-description]:text-secondary *:[svg]:text-info',
        success:
          'bg-card text-primary *:data-[slot=alert-description]:text-secondary *:[svg]:text-success',
        error:
          'bg-danger-tint text-primary shadow-[inset_0_0_0_var(--hairline)_var(--danger-border)] *:data-[slot=alert-description]:text-secondary *:[svg]:text-danger',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      data-kettu-slot="callout"
      data-variant={variant ?? 'default'}
      role="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        'col-start-1 min-w-0 font-medium wrap-anywhere group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  )
}

function AlertDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        'col-start-1 min-w-0 text-small text-balance wrap-anywhere text-secondary group-has-[>svg]/alert:col-start-2 md:text-pretty [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4',
        className,
      )}
      {...props}
    />
  )
}

/** The buttons have a column of their own, so however long they are, the words keep clear of them. */
function AlertAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-action"
      className={cn(
        'col-start-2 row-span-2 row-start-1 -my-0.5 -mr-1.5 flex min-w-0 flex-wrap justify-end gap-1.5 self-start group-has-[>svg]/alert:col-start-3',
        className,
      )}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription, AlertAction }
