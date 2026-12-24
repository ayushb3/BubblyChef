'use client'

/**
 * Room to type in Ask Bubbles (issue #951). While the message box has focus or
 * the on-screen keyboard is up the tab bar slides away, and with the keyboard
 * up the sheet shrinks to the part of the screen the keyboard leaves free, so
 * the message box sits right on it and the header stays in view.
 *
 * Android can put its keyboard away and leave the box focused (the Back key
 * does). The visual viewport growing back is the only sign of that, and the
 * tabs return on it.
 */

import { useCallback, useEffect, useState, type RefObject } from 'react'
import { keyboardIsUp } from '@/hooks/useChatViewportLock'

/** Marks the message box, so other fields in the sheet are not taken for it. */
export const MESSAGE_BOX_ATTR = 'data-ask-message-box'

/** The part of the screen the keyboard leaves free. */
export interface FreeArea {
  top: number
  height: number
}

function readFreeArea(): FreeArea | null {
  const vv = window.visualViewport
  // Zoomed in, the viewport is a window onto the page, not the free area.
  if (!vv || !keyboardIsUp() || (vv.scale ?? 1) > 1.05) return null
  return { top: Math.round(vv.offsetTop ?? 0), height: Math.round(vv.height) }
}

export interface TypingRoom {
  /** The tab bar should be out of the way. */
  tabsAway: boolean
  freeArea: FreeArea | null
  /** Brings the tabs back though the box has focus: Tab is on its way to them. */
  recallTabs: () => void
}

export function useTypingRoom(open: boolean, sheetRef: RefObject<HTMLElement | null>): TypingRoom {
  const [boxFocused, setBoxFocused] = useState(false)
  const [recalled, setRecalled] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const [freeArea, setFreeArea] = useState<FreeArea | null>(null)

  useEffect(() => {
    const sheet = sheetRef.current
    if (!open || !sheet) return
    let pressed = false
    let focusMoved = false
    let wasUp = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const boxHasFocus = () => document.activeElement?.hasAttribute(MESSAGE_BOX_ATTR) ?? false
    // Moving the tabs moves what is under the finger. So never in the middle of
    // a tap: wait for the press to end, then one task more for its click.
    const settle = () => {
      if (pressed || !focusMoved) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        focusMoved = false
        setBoxFocused(boxHasFocus())
        setRecalled(false)
      }, 0)
    }
    const onFocusChange = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || !event.target.hasAttribute(MESSAGE_BOX_ATTR)) return
      focusMoved = true
      settle()
    }
    const onPress = () => {
      pressed = true
    }
    const onRelease = () => {
      pressed = false
      settle()
    }
    const onViewport = () => {
      const up = keyboardIsUp()
      if (up !== wasUp) {
        wasUp = up
        setKeyboard(up)
        // Put away with the box still focused: the tabs come back.
        setRecalled(!up)
      }
      const next = readFreeArea()
      setFreeArea((prev) => (prev?.top === next?.top && prev?.height === next?.height ? prev : next))
    }

    const vv = window.visualViewport
    sheet.addEventListener('focusin', onFocusChange)
    sheet.addEventListener('focusout', onFocusChange)
    window.addEventListener('pointerdown', onPress, true)
    window.addEventListener('pointerup', onRelease, true)
    window.addEventListener('pointercancel', onRelease, true)
    vv?.addEventListener('resize', onViewport)
    vv?.addEventListener('scroll', onViewport)
    onViewport()
    return () => {
      if (timer) clearTimeout(timer)
      sheet.removeEventListener('focusin', onFocusChange)
      sheet.removeEventListener('focusout', onFocusChange)
      window.removeEventListener('pointerdown', onPress, true)
      window.removeEventListener('pointerup', onRelease, true)
      window.removeEventListener('pointercancel', onRelease, true)
      vv?.removeEventListener('resize', onViewport)
      vv?.removeEventListener('scroll', onViewport)
      setBoxFocused(false)
      setRecalled(false)
      setKeyboard(false)
      setFreeArea(null)
    }
  }, [open, sheetRef])

  const recallTabs = useCallback(() => setRecalled(true), [])

  return { tabsAway: open && (keyboard || (boxFocused && !recalled)), freeArea, recallTabs }
}
