import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ssisStudioLimits } from '../../../shared/ssis-studio/contracts'
import { connectionAccent, connectionPickerColor, connectionPresets } from '../../../shared/theme/connection-colors'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench, useServiceSnapshot } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { isBackdropPress } from '../kit/backdrop'
import DialogFooter from '../kit/DialogFooter'
import { trapFocus } from '../trap-focus'
import type { SsisSolutionAppearanceTarget } from './services/types'

export interface SolutionAppearanceDialogProps {
  readonly target: SsisSolutionAppearanceTarget
  readonly busy?: boolean
  readonly onSave: (patch: {
    readonly alias: string | null
    readonly color: string | null
    readonly favorite: boolean
  }) => Promise<void> | void
  readonly onClose: () => void
}

const colorPalette: readonly (readonly [string, string])[] = [
  ['Default', ''],
  ...connectionPresets.map(preset => [preset.label, preset.stored] as const)
]

const fallbackThemeStore = {
  subscribe: (): (() => void) => () => {},
  getSnapshot: () => ({ active: resolveBuiltin('dark') })
}

const hexColorPattern = /^#[0-9a-fA-F]{6}$/

/**
 * Calm Pro modal for editing a solution root's friendly alias (<= 64 chars), root accent color
 * (reusing SQL Workbench's `connection-colors.ts` presets + WCAG-enforced custom `#rrggbb` picker),
 * and Favorites toggle.
 */
export default function SolutionAppearanceDialog({
  target,
  busy = false,
  onSave,
  onClose
}: SolutionAppearanceDialogProps) {
  const workbench = useOptionalWorkbench()
  const themeState = useServiceSnapshot(workbench?.theme ?? fallbackThemeStore)
  const activeTheme = themeState.active

  const [alias, setAlias] = useState(target.alias ?? '')
  const [color, setColor] = useState(target.color ?? '')
  const [favorite, setFavorite] = useState(Boolean(target.favorite))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [returnFocus] = useState(focusToReturn)
  const formRef = useRef<HTMLFormElement>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    formRef.current?.querySelector<HTMLInputElement>('#ssis-solution-alias')?.focus()
    return () => { aliveRef.current = false }
  }, [])

  const trimmedAlias = alias.trim()
  const aliasTooLong = trimmedAlias.length > ssisStudioLimits.maxAliasChars
  const aliasHasControl = /[\x00-\x1f\x7f]/.test(trimmedAlias)
  const colorInvalid = color.trim().length > 0 && !hexColorPattern.test(color.trim())
  const validationError = aliasHasControl
    ? 'Alias cannot contain control characters.'
    : aliasTooLong
      ? `Alias must be at most ${ssisStudioLimits.maxAliasChars} characters.`
      : colorInvalid
        ? 'Color must be a #rrggbb hex value.'
        : ''

  const resolvedAccent = useMemo(() => {
    if (!color.trim() || colorInvalid) return undefined
    return workbench?.theme ? workbench.theme.accent(color.trim()) : connectionAccent(color.trim(), activeTheme)
  }, [activeTheme, color, colorInvalid, workbench?.theme])

  const pickerValue = useMemo(
    () => connectionPickerColor(color.trim() || undefined, activeTheme),
    [activeTheme, color]
  )

  const presetLabel = useMemo(() => {
    if (!color.trim()) return 'Default'
    const lower = color.trim().toLowerCase()
    return connectionPresets.find(p => p.stored === lower)?.label ?? `Custom (${lower})`
  }, [color])

  const previewTitle = trimmedAlias || target.name
  const disabled = busy || saving

  const close = () => {
    onClose()
    returnFocusTo(returnFocus)
  }

  const handleSubmit = async () => {
    if (disabled || validationError) return
    setSaving(true)
    setError('')
    try {
      await onSave({
        alias: trimmedAlias || null,
        color: color.trim() ? color.trim().toLowerCase() : null,
        favorite
      })
      if (aliveRef.current) close()
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : 'Could not save solution appearance.')
      }
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && !disabled) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return <div
    className="modal-backdrop"
    role="presentation"
    onMouseDown={event => { if (isBackdropPress(event) && !disabled) close() }}
  >
    <form
      ref={formRef}
      className="connection-modal ssis-appearance-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-appearance-title"
      aria-describedby="ssis-appearance-target"
      data-ssis-appearance-dialog=""
      noValidate
      tabIndex={-1}
      onSubmit={event => { event.preventDefault(); void handleSubmit() }}
      onKeyDown={handleKeyDown}
    >
      <div className="connection-heading">
        <h2 id="ssis-appearance-title">Solution Color &amp; Alias</h2>
        <button type="button" className="icon-button" aria-label="Close Solution Color and Alias" disabled={disabled} onClick={close}>
          <Icon name="close" />
        </button>
      </div>

      <div className="connection-scroll">
        <p className="field-note" id="ssis-appearance-target">
          <strong>{target.name}</strong>
          {target.displayLocation ? ` · ${target.displayLocation}` : ''}
        </p>

        <div className="property-grid">
          <div className="property-row">
            <label htmlFor="ssis-solution-alias">Alias</label>
            <input
              id="ssis-solution-alias"
              className="ui-field"
              type="text"
              maxLength={ssisStudioLimits.maxAliasChars}
              placeholder={target.name}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              value={alias}
              onChange={event => { setAlias(event.target.value); setError('') }}
            />
          </div>

          <div className="property-row">
            <label htmlFor="ssis-solution-color-custom">Color</label>
            <div className="connect-swatches ssis-appearance-swatches">
              {colorPalette.map(([label, stored]) => {
                const selected = color.trim().toLowerCase() === stored.toLowerCase()
                const swatchBg = stored
                  ? (workbench?.theme ? workbench.theme.accent(stored) : connectionAccent(stored, activeTheme))
                  : undefined
                return <button
                  key={label}
                  type="button"
                  className={`connect-swatch-btn${!swatchBg ? ' is-default' : ''}`}
                  aria-label={`${label} solution color`}
                  aria-pressed={selected}
                  title={label}
                  disabled={disabled}
                  style={swatchBg ? { backgroundColor: swatchBg } : undefined}
                  onClick={() => { setColor(stored); setError('') }}
                >{selected && <Icon name="check" />}</button>
              })}
              <input
                id="ssis-solution-color-custom"
                className="ui-field connect-color-picker"
                type="color"
                aria-label="Custom solution color"
                title="Custom solution color (WCAG contrast adjusted)"
                disabled={disabled}
                value={pickerValue}
                onChange={event => { setColor(event.target.value); setError('') }}
              />
            </div>
          </div>

          <div className="property-row">
            <span />
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={favorite}
                disabled={disabled}
                onChange={event => setFavorite(event.target.checked)}
              />
              <span>Save to Favorites</span>
            </label>
          </div>
        </div>

        <div
          className="ssis-appearance-preview"
          style={resolvedAccent ? { '--tab-accent': resolvedAccent } as React.CSSProperties : undefined}
          data-has-accent={resolvedAccent ? 'true' : undefined}
        >
          <span className="ssis-appearance-preview-stripe" aria-hidden="true" />
          <span className="ssis-appearance-preview-dot" aria-hidden="true" />
          <div className="ssis-appearance-preview-copy">
            <span className="ssis-appearance-preview-name">{previewTitle}</span>
            <span className="ssis-appearance-preview-meta">
              {presetLabel} · Applied to Solution Explorer, document tabs, and status bar
            </span>
          </div>
          {favorite && <Icon name="star-full" className="ssis-appearance-preview-star" label="Favorite" />}
        </div>

        {(validationError || error) && <p className="connect-error" role="alert">{validationError || error}</p>}
      </div>

      <DialogFooter
        leading={alias || color ? <button
          type="button"
          disabled={disabled}
          onClick={() => { setAlias(''); setColor(''); setError('') }}
        >
          Reset
        </button> : undefined}
        trailing={<>
          <button className="primary" type="submit" disabled={disabled || Boolean(validationError)}>Save</button>
          <button type="button" disabled={disabled} onClick={close}>Cancel</button>
        </>}
      />
    </form>
  </div>
}
