'use client'

import type { SyntaxHighlighterProps } from '@assistant-ui/react-streamdown'
import { type FC, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'

import { hasHttpUrlHost } from '@/app/chat/composer/url-refs'
import { referenceRe, unquoteReferenceValue } from '@/components/assistant-ui/reference-kinds'
import { CodeCard, CodeCardBody } from '@/components/chat/code-card'
import { ExpandableBlock } from '@/components/chat/expandable-block'
// The cache scope lives in shiki-config (dependency-free) so this module
// computes the same cache key as the lazy chunk without importing the
// highlighter.
import { highlightScope, SHIKI_THEME } from '@/components/chat/shiki-config'
import { highlightCache, highlightCacheKey } from '@/components/chat/shiki-highlight-cache'
import { CopyButton } from '@/components/ui/copy-button'
import { Tip } from '@/components/ui/tooltip'
import { useSeenOnce } from '@/hooks/use-seen-once'
import { useI18n } from '@/i18n'
import { writeClipboardText } from '@/lib/clipboard'
import { triggerHaptic } from '@/lib/haptics'
import { hostHas } from '@/lib/host-capabilities'
import { Check, Terminal, X } from '@/lib/icons'
import { isLikelyProseCodeBlock } from '@/lib/markdown-code'
import { cn } from '@/lib/utils'

import type { CachedShikiBlockProps } from './shiki-block'
import { isChunkLoadError, ShikiChunkBoundary } from './shiki-chunk-boundary'
import { PlainShiki } from './shiki-plain'
export { SHIKI_THEME } from '@/components/chat/shiki-config'

/**
 * Streamdown's code adapter renders header + body as inline siblings, so we
 * own the wrapping `<CodeCard>` here and neutralize the upstream
 * `data-streamdown="code-block"` chrome from styles.css. The card is
 * background-only — no header row, no language label — so a fence reads as a
 * tinted slab of the reply; copy is a hover-reveal control in the corner.
 *
 * That control is inset 16px rather than hugging the corner: the card's
 * scroller (`ExpandableBlock` / `CodeCardBody`) spans its full width and
 * carries `.scrollbar-overlay`, which hands the card's right edge back to the
 * platform's scrollbar lane (~15px macOS classic with a mouse attached, ~17px
 * Windows) rather than the app's themed 4px gutter. A 6px inset sat on the
 * bar it floats over. 16px clears macOS's lane with the control's outer box
 * and puts the 12px icon (same size as the log-tail copy control) 20px out.
 *
 * The highlighting lives in the lazy `shiki-block` chunk (theme switches
 * follow the document `color-scheme` via `light-dark()` colors), and its
 * output is cached by content so warm-session switches never re-tokenize
 * unchanged blocks (#95595).
 */
interface HermesSyntaxHighlighterProps extends SyntaxHighlighterProps {
  defer?: boolean
}

const MAX_HIGHLIGHT_CHARS = 150_000
const MAX_HIGHLIGHT_LINES = 3_000
const CHUNK_LINES = 200
const EST_LINE_PX = 16

// A rejected `import('./shiki-block')` re-throws at render time, past
// Suspense (which only covers the pending state), to the nearest boundary —
// for chat messages that's `markdown-render` (markdown-text.tsx), whose
// fallback degrades the WHOLE reply to a raw-Markdown panel because one fence
// couldn't load its highlighter (#95995: 229 such catches in the reporter's
// desktop.log, all `Failed to fetch dynamically imported module:
// …shiki-block-Dcm1B2nM.js`). Chunk-load failures get exactly one retry —
// some are transient (renderer suspending mid-fetch, asar unpack racing the
// first highlight) — and ShikiChunkBoundary below degrades any persistent
// failure to plain code instead of letting it take the message down.
function importShikiBlock() {
  return import('./shiki-block').catch((error: unknown) => {
    if (isChunkLoadError(error)) {
      return import('./shiki-block')
    }

    throw error
  })
}

// `shiki-block.tsx` is the code-block highlighter's only entry, so this
// lazy() is the seam that keeps the highlighter out of the entry chunk — it
// loads on the first highlighted code block, not at boot.
// The lazy module is cache-aware (#95595): unchanged blocks paint from a
// content-keyed cache instead of re-tokenizing on every mount.
const ShikiBlock = lazy(importShikiBlock)

/** Suspends on first use and renders the code as plain preformatted text
 *  until the highlighter chunk arrives. Highlighted output is cached by
 *  (scope, language, code), so revisits never re-tokenize (#95595).
 *
 *  A chunk that fails to LOAD (as opposed to render) is caught locally: the
 *  fence degrades to the same plain block the Suspense fallback shows, the
 *  warn in ShikiChunkBoundary keeps desktop.log diagnosable, and the rest of
 *  the message keeps rendering through Streamdown (#95995). */
export const LazyShiki: FC<CachedShikiBlockProps> = ({ language, code, theme }) => (
  <ShikiChunkBoundary fallback={<PlainShiki code={code} />}>
    <Suspense fallback={<PlainShiki code={code} />}>
      <ShikiBlock code={code} language={language} theme={theme} />
    </Suspense>
  </ShikiChunkBoundary>
)

/**
 * A fence this far outside the viewport still counts as about to be read, so
 * its highlight is ready by the time it scrolls in. Measured against the chat
 * scroll container (the observer root), not the window: that container clips
 * its overflow, so a viewport-rooted margin would be cut down to the fence's
 * 0px-visible slice and prefetch nothing.
 */
const HIGHLIGHT_ROOT_MARGIN = '300px 0px'

/** The scrolling transcript pane every chat fence lives inside. */
const THREAD_VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]'

/**
 * Keeps a fence as plain `<pre><code>` until it approaches the visible part of
 * the transcript, then mounts the lazy highlighter chunk. Mounting a
 * transcript used to tokenize every code block in it — a code-heavy reply
 * with 40 fences meant 40 highlight passes on the main thread before the
 * reader had scrolled past the first screen. The placeholder has the
 * highlighted markup's exact geometry (same `.rs-root`/`pre.shiki`/`code`
 * structure, inherited font and line height), so tokens swapping in causes no
 * layout shift.
 *
 * Visibility latches: scrolling away never reverts a highlighted block. A
 * block whose HTML is already in the highlight cache skips the gate entirely —
 * the warm-session switch path (#95595) paints synchronously in its first
 * frame instead of flashing the placeholder while IntersectionObserver
 * delivers.
 */
export const ViewportShiki: FC<CachedShikiBlockProps> = ({ language, code, theme = SHIKI_THEME }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const cacheKey = useMemo(() => highlightCacheKey(highlightScope(theme), language, code), [code, language, theme])
  // Cache hit means the lazy chunk has the HTML already; gating on visibility
  // would only add a plain frame to a switch the cache was meant to make free.
  // Latch the first render's answer: if the LRU later evicts this entry while
  // the block is still on screen, swapping its highlighted markup back to the
  // placeholder would be a visible regression.
  const [warm] = useState(() => highlightCache.has(cacheKey))
  const cached = warm || highlightCache.has(cacheKey)
  const seen = useSeenOnce(containerRef, !cached, {
    rootMargin: HIGHLIGHT_ROOT_MARGIN,
    rootSelector: THREAD_VIEWPORT_SELECTOR
  })

  if (!cached && !seen) {
    return <PlainShiki code={code} elementRef={containerRef} />
  }

  return <LazyShiki code={code} language={language} theme={theme} />
}

export function exceedsHighlightBudget(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return true
  }

  let lines = 1
  let idx = code.indexOf('\n')

  while (idx !== -1) {
    if ((lines += 1) > MAX_HIGHLIGHT_LINES) {
      return true
    }

    idx = code.indexOf('\n', idx + 1)
  }

  return false
}

interface CodeChunk {
  text: string
  lines: number
}

export function chunkByLines(code: string, perChunk: number): CodeChunk[] {
  const lines = code.split('\n')

  if (lines.length <= perChunk) {
    return [{ text: code, lines: lines.length }]
  }

  const chunks: CodeChunk[] = []

  for (let i = 0; i < lines.length; i += perChunk) {
    const slice = lines.slice(i, i + perChunk)
    chunks.push({ text: slice.join('\n'), lines: slice.length })
  }

  return chunks
}

const PlainCode: FC<{ code: string }> = ({ code }) => {
  const chunks = useMemo(() => chunkByLines(code, CHUNK_LINES), [code])

  if (chunks.length === 1) {
    return <code className="block whitespace-pre">{code}</code>
  }

  return (
    <>
      {chunks.map((chunk, index) => (
        <code
          className="block whitespace-pre [content-visibility:auto]"
          key={index}
          style={{ containIntrinsicSize: `auto ${chunk.lines * EST_LINE_PX}px` }}
        >
          {chunk.text}
        </code>
      ))}
    </>
  )
}

/** Convert URL references back to literal URLs for code-block clipboard text. */
export function copyableCodeText(code: string): string {
  return code.replace(referenceRe(), (directive, kind: string, value: string) => {
    const url = unquoteReferenceValue(value)

    return kind === 'url' && hasHttpUrlHost(url) ? url : directive
  })
}

// One class list for both controls in the corner: the copy button and the PowerShell button are the
// same box (20px tall, 12px icon, revealed on hover), so they cannot drift apart.
const CODE_ACTION_CLASS =
  'h-5 gap-0 rounded-md px-1 opacity-0 transition-opacity group-hover/code:opacity-100 focus-visible:opacity-100'
const POWERSHELL_FEEDBACK_MS = 1_500

type PowerShellStatus = 'done' | 'error' | 'idle'

/** Copies the fence, then opens an empty PowerShell beside it. Renders nothing where the bridge has
 *  no such capability (a browser tab has no local console), so the corner never grows a dead
 *  control. The IPC handler it calls never receives the text: the clipboard is the only channel a
 *  reply's code crosses by, which is what keeps a fence from executing itself on a click. */
export const OpenInPowerShellButton: FC<{ className?: string; text: string }> = ({ className, text }) => {
  const { t } = useI18n()
  const [status, setStatus] = useState<PowerShellStatus>('idle')
  const resetRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (resetRef.current !== null) {
        window.clearTimeout(resetRef.current)
      }
    }
  }, [])

  const feedback = (next: PowerShellStatus) => {
    if (resetRef.current !== null) {
      window.clearTimeout(resetRef.current)
    }

    setStatus(next)
    resetRef.current = window.setTimeout(() => {
      setStatus('idle')
      resetRef.current = null
    }, POWERSHELL_FEEDBACK_MS)
  }

  const open = async () => {
    try {
      // Copy first: an empty console with nothing to paste helps nobody, and the text has to go
      // through `copyableCodeText` exactly like the copy button's.
      await writeClipboardText(copyableCodeText(text))
      const result = await window.hermesDesktop?.openPowerShell?.()

      if (!result?.ok) {
        throw new Error(result?.error ?? 'powershell-unavailable')
      }

      triggerHaptic('selection')
      feedback('done')
    } catch {
      feedback('error')
    }
  }

  if (typeof window.hermesDesktop?.openPowerShell !== 'function') {
    return null
  }

  const Icon = status === 'done' ? Check : status === 'error' ? X : Terminal
  const label = t.assistant.tool.openInPowerShell

  return (
    <Tip label={label}>
      <button
        aria-label={label}
        className={cn(
          'inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[0.75rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
          className
        )}
        onClick={event => {
          event.stopPropagation()
          void open()
        }}
        type="button"
      >
        <Icon className="size-3" />
      </button>
    </Tip>
  )
}

export const SyntaxHighlighter: FC<HermesSyntaxHighlighterProps> = ({
  components: { Pre },
  language,
  code,
  defer = false
}) => {
  const { t } = useI18n()
  // Preserve the parser payload for both display and copy, including whitespace.
  const content = code ?? ''

  // Streaming may hand us empty/incomplete fences — render nothing rather
  // than a transient empty card.
  if (!content.trim()) {
    return null
  }

  if (isLikelyProseCodeBlock(language, content)) {
    return <div className="aui-prose-fence whitespace-pre-wrap wrap-anywhere text-foreground">{content}</div>
  }

  const plain = defer || exceedsHighlightBudget(content)

  return (
    <CodeCard data-streaming={defer ? 'true' : undefined}>
      <div className="absolute right-4 top-1.5 z-10 flex items-center gap-1">
        <CopyButton
          appearance="inline"
          className={CODE_ACTION_CLASS}
          iconClassName="size-3"
          label={t.assistant.tool.copyCode}
          showLabel={false}
          text={() => copyableCodeText(content)}
        />
        <OpenInPowerShellButton className={CODE_ACTION_CLASS} text={content} />
      </div>
      <CodeCardBody className="[&_pre]:px-3 [&_pre]:py-2.5">
        <ExpandableBlock>
          {/* In the browser host the fence is sized to its longest line, so
              ExpandableBlock scrolls it sideways in place and draws its fade.
              Native Desktop keeps main's fence, whose <pre> scrolls itself. */}
          <Pre
            className={
              hostHas('sidewaysCodeFences')
                ? 'aui-shiki m-0 min-w-max bg-transparent p-0'
                : 'aui-shiki m-0 overflow-hidden bg-transparent p-0'
            }
          >
            {plain ? <PlainCode code={content} /> : <ViewportShiki code={content} language={language || 'text'} />}
          </Pre>
        </ExpandableBlock>
      </CodeCardBody>
    </CodeCard>
  )
}
