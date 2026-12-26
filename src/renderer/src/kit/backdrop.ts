import type { MouseEvent } from 'react'

/** Whether a press on a dialog's backdrop asks to close it. The second press of a double-click belongs to the button that opened the dialog. */
export const isBackdropPress = (event: MouseEvent): boolean => event.target === event.currentTarget && event.detail < 2
