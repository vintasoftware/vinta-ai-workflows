/**
 * A Mermaid fence, drawn.
 *
 * Plans, specs and interview rounds describe flows and state machines in
 * Mermaid because the skills ask for it, and until this existed the page
 * showed the fence as a block of source. The library is loaded on first use
 * — it is the largest thing in the bundle by a distance, and most pages never
 * need it — and drawn with `securityLevel: 'strict'`, under which Mermaid
 * sanitises the SVG it emits and runs nothing from the source. That is the
 * one place this app sets `innerHTML` from text it did not write, and the
 * text is the agent's diagram, not repository content (§11).
 *
 * While it loads the fence is shown as the code it is. When it cannot be
 * drawn, a warning says so above the code, with Mermaid's error a click away.
 * The source is parsed before it is rendered, and Mermaid's own error drawing
 * is off: left to itself, `render` appends a "Syntax error in text" graphic to
 * the end of the document, outside the layout, where it stays.
 */
import { AlertTriangleIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from 'vinta-design-system/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from 'vinta-design-system/ui/dialog'
import { cn } from 'vinta-design-system/lib/utils'
import { CodeBlock } from './Code.tsx'
import { useResolvedTheme } from './theme.tsx'

let sequence = 0

type Drawing =
  | { readonly kind: 'loading' }
  | { readonly kind: 'drawn'; readonly svg: string }
  | { readonly kind: 'failed'; readonly error: string }

export function Mermaid({ source, className }: { readonly source: string; readonly className?: string }) {
  const theme = useResolvedTheme()
  const [drawing, setDrawing] = useState<Drawing>({ kind: 'loading' })

  useEffect(() => {
    let stopped = false
    setDrawing({ kind: 'loading' })
    void (async () => {
      sequence += 1
      const id = `mermaid-${sequence}`
      try {
        const { default: mermaid } = await import('mermaid')
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: theme === 'dark' ? 'dark' : 'neutral',
        })
        await mermaid.parse(source)
        const drawn = await mermaid.render(id, source)
        if (!stopped) setDrawing({ kind: 'drawn', svg: drawn.svg })
      } catch (error) {
        // What `render` put in the document to measure the diagram, if it
        // failed before taking it out again.
        for (const leftover of [id, `d${id}`, `i${id}`]) document.getElementById(leftover)?.remove()
        if (!stopped) setDrawing({ kind: 'failed', error: errorText(error) })
      }
    })()
    return () => {
      stopped = true
    }
  }, [source, theme])

  if (drawing.kind === 'drawn') {
    return (
      <div
        className={cn('mermaid overflow-x-auto rounded-lg border bg-card p-3 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full', className)}
        data-mermaid="drawn"
        // Mermaid's own sanitised output; see the note above.
        dangerouslySetInnerHTML={{ __html: drawing.svg }}
      />
    )
  }
  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)} data-mermaid={drawing.kind}>
      {drawing.kind === 'failed' && <DiagramWarning error={drawing.error} />}
      <CodeBlock code={source} lang={null} />
    </div>
  )
}

function DiagramWarning({ error }: { readonly error: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-tone-wait/40 bg-tone-wait/10 px-3 py-2 text-[13px]"
    >
      <AlertTriangleIcon className="size-4 shrink-0 text-tone-wait" aria-hidden="true" />
      <p className="min-w-0 flex-1">This diagram could not be drawn. Its Mermaid source is below.</p>
      <Button type="button" variant="outline" size="xs" data-action="mermaid-error" onClick={() => setOpen(true)}>
        Show error
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Mermaid could not draw this diagram</DialogTitle>
            <DialogDescription>The error Mermaid reported for the source shown on the page.</DialogDescription>
          </DialogHeader>
          <pre
            className="max-h-[60vh] overflow-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
            data-field="mermaid-error"
          >
            {error}
          </pre>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message)
  return String(error)
}
