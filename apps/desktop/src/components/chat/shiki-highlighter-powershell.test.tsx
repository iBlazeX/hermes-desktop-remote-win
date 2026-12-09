// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { writeClipboardText } = vi.hoisted(() => ({ writeClipboardText: vi.fn() }))

vi.mock('@/lib/clipboard', () => ({ writeClipboardText }))
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children
}))

import { OpenInPowerShellButton } from './shiki-highlighter'

type Desktop = typeof window.hermesDesktop

function setBridge(bridge: Partial<Desktop> | undefined) {
  window.hermesDesktop = bridge as Desktop
}

afterEach(() => {
  cleanup()
  writeClipboardText.mockReset()
  delete (window as { hermesDesktop?: Desktop }).hermesDesktop
})

// The fence button's safety contract: the code reaches the console only through the clipboard, and
// a host without the bridge gets no control at all (a browser tab has no local PowerShell).
describe('code fence PowerShell button', () => {
  it('is absent where the bridge cannot open a console', () => {
    setBridge({ writeClipboard: vi.fn() })

    const { container } = render(<OpenInPowerShellButton text="echo hi" />)

    expect(container.querySelector('button')).toBeNull()
  })

  it('copies the fence, then opens the console', async () => {
    const order: string[] = []

    writeClipboardText.mockImplementation(async () => {
      order.push('clipboard')
    })
    const openPowerShell = vi.fn(async () => {
      order.push('powershell')

      return { ok: true }
    })
    setBridge({ openPowerShell })

    render(<OpenInPowerShellButton text="echo hi" />)
    fireEvent.click(screen.getByRole('button'))

    await waitFor(() => expect(openPowerShell).toHaveBeenCalledTimes(1))
    expect(writeClipboardText).toHaveBeenCalledWith('echo hi')
    expect(order).toEqual(['clipboard', 'powershell'])
  })

  it('opens nothing when the clipboard write fails', async () => {
    writeClipboardText.mockRejectedValue(new Error('denied'))
    const openPowerShell = vi.fn()
    setBridge({ openPowerShell })

    render(<OpenInPowerShellButton text="echo hi" />)
    fireEvent.click(screen.getByRole('button'))

    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledTimes(1))
    expect(openPowerShell).not.toHaveBeenCalled()
  })
})
