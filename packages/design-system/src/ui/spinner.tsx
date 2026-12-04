import { Loader2Icon } from 'lucide-react'
import type * as React from 'react'
import { cn } from '../lib/utils.ts'

/**
 * Something is in progress and its end is not known yet. Spins in the current
 * text colour at the size of a line of text.
 *
 * It names itself "Loading" to assistive tech unless the caller gives it a
 * better name, or hides it with `aria-hidden` where the text beside it
 * already says what is happening.
 */
function Spinner({ className, ...props }: React.ComponentProps<'svg'>) {
  return (
    <Loader2Icon
      data-slot="spinner"
      role="status"
      aria-label="Loading"
      className={cn('size-4 shrink-0 animate-spin motion-reduce:animate-none', className)}
      {...props}
    />
  )
}

export { Spinner }
