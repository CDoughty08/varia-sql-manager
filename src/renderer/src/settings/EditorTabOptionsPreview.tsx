import { useState, type CSSProperties, type FocusEvent, type PointerEvent } from 'react'
import { settingDef, type SettingKey } from '../../../shared/settings/catalog'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import {
  activeTabTitleContrast,
  calmTabAccentSwatches,
  tabEmphasisInputFromSettings,
  tabEmphasisPresentation,
  tabStyleSpecs,
  worstCaseProdRedHex,
  type ActiveTabEmphasis
} from '../../../shared/theme/tab-emphasis'
import type { ThemeState } from '../../../shared/theme/types'
import EnvironmentTag from '../EnvironmentTag'
import Icon from '../Icon'
import RadioCards from '../kit/RadioCards'
import Segmented from '../kit/Segmented'
import Switch from '../kit/Switch'
import { controlId } from './PropertyGrid'
import { valueProblem, type OptionsDraft } from './options-form'

interface Props {
  readonly draft: OptionsDraft
  readonly theme?: ThemeState['active']
  readonly errors?: ReadonlyMap<string, string>
  /** The setting whose wrong value is being corrected: its field stays until the focus leaves it. */
  readonly correcting?: SettingKey
  readonly onChange: (key: SettingKey, text: string) => void
  readonly onReset: (key: SettingKey) => void
  readonly onFocusKey: (key: SettingKey) => void
  /** A typed value's field lost the focus: the dialog checks it, as it does its own rows. */
  readonly onBlurKey?: (key: SettingKey) => void
  readonly onHoverKey: (key: SettingKey) => void
}

interface PreviewTabDef {
  readonly id: string
  readonly name: string
  readonly dialect: 'tsql' | 'bigquery' | 'cross'
  readonly icon: 'query-tsql' | 'query-bigquery' | 'query-cross-engine'
  readonly env?: string
  readonly sid?: string
  readonly accentVar: string
  readonly pinned?: boolean
  readonly dirty?: boolean
  readonly swatches?: readonly string[]
  readonly multiSummary?: string
  readonly dbLabel: string
}

const densePreviewTabs: readonly PreviewTabDef[] = [
  {
    id: 'orders-audit',
    name: 'orders-audit.sql',
    dialect: 'tsql',
    icon: 'query-tsql',
    env: 'Production',
    sid: 'SID 58',
    accentVar: 'var(--varia-connection-red)',
    pinned: true,
    dbLabel: 'PROD-SQL-01 (SalesDB)'
  },
  {
    id: 'funnel-events',
    name: 'funnel-events.bq.sql',
    dialect: 'bigquery',
    icon: 'query-bigquery',
    sid: 'US',
    accentVar: 'var(--varia-connection-purple)',
    dbLabel: 'analytics-prod-bq · sales_us'
  },
  {
    id: 'order-reconcile',
    name: 'order-reconcile.sql',
    dialect: 'tsql',
    icon: 'query-tsql',
    env: 'Production',
    sid: 'SID 64',
    accentVar: 'var(--varia-connection-red)',
    dirty: true,
    dbLabel: 'PROD-SQL-01 (SalesDB)'
  },
  {
    id: 'sql-vs-bq',
    name: 'sql-vs-bq.sql',
    dialect: 'cross',
    icon: 'query-cross-engine',
    accentVar: 'var(--varia-documentTabs-crossEngineIconForeground)',
    swatches: ['var(--varia-connection-red)', 'var(--varia-connection-purple)', 'var(--varia-connection-default)'],
    multiSummary: '1 SQL + 2 BQ',
    dbLabel: '1 SQL Server + 2 BigQuery'
  }
]

const splitGroup1Tabs: readonly PreviewTabDef[] = [
  {
    id: 'prod-fix',
    name: 'prod-fix.sql',
    dialect: 'tsql',
    icon: 'query-tsql',
    env: 'Production',
    sid: 'SID 64',
    accentVar: 'var(--varia-connection-red)',
    dirty: true,
    dbLabel: 'PROD-SQL-01 · SalesDB'
  },
  {
    id: 'dev-check',
    name: 'dev-check.sql',
    dialect: 'tsql',
    icon: 'query-tsql',
    env: 'Development',
    sid: 'SID 71',
    accentVar: 'var(--varia-connection-blue)',
    dbLabel: 'DEV-SQL-01 · SalesDB'
  }
]

const splitGroup2Tabs: readonly PreviewTabDef[] = [
  {
    id: 'cohort',
    name: 'cohort.bq.sql',
    dialect: 'bigquery',
    icon: 'query-bigquery',
    sid: 'US',
    accentVar: 'var(--varia-connection-purple)',
    dbLabel: 'analytics-prod-bq · sales_us'
  },
  {
    id: 'daily-kpis',
    name: 'daily-kpis.bq.sql',
    dialect: 'bigquery',
    icon: 'query-bigquery',
    sid: 'US',
    accentVar: 'var(--varia-connection-purple)',
    dbLabel: 'analytics-prod-bq · sales_us'
  }
]

const styleOrder: readonly ActiveTabEmphasis[] = [
  'abCombined',
  'bottomBar',
  'accentWash',
  'floatingPill',
  'leftBar',
  'contrastSplit',
  'baseline'
]

const styleChoices = settingDef('textEditor.editorTab.activeTabEmphasis')
const styleName = (id: ActiveTabEmphasis) => (styleChoices.type === 'enum' && styleChoices.values.find(choice => choice.value === id)?.label) || id

const fallbackDarkTheme = resolveBuiltin('dark')

const opacityRange = (value: number, min: number, max: number) => ({
  value, min, max, style: { '--tab-range-fill': `${100 * (value - min) / (max - min)}%` } as CSSProperties
})

function PreviewTab({
  tab,
  active,
  onSelect
}: {
  readonly tab: PreviewTabDef
  readonly active: boolean
  readonly onSelect: () => void
}) {
  return <div className="dv-tab">
    <div
      className={active ? 'query-tab active' : 'query-tab'}
      data-query=""
      data-dialect={tab.dialect}
      data-pinned={tab.pinned || undefined}
      data-dirty={tab.dirty || undefined}
      data-tab-accent=""
      style={{ '--tab-accent': tab.accentVar } as CSSProperties}
    >
      <button type="button" className="tab-select" onClick={onSelect}>
        <Icon name={tab.icon} className="tab-icon" />
        <span className="tab-content">
          <span className="tab-title">
            <span className="tab-name">{tab.name}</span>
          </span>
          <span className="tab-metadata">
            {tab.swatches && tab.swatches.length > 0 && <span className="tab-swatch-stack" aria-hidden="true">
              {tab.swatches.map((bg, idx) => <span key={idx} className="tab-swatch" style={{ backgroundColor: bg }} />)}
            </span>}
            {tab.env && <EnvironmentTag environment={tab.env} place="tab" />}
            {tab.multiSummary && <span className="tab-multi-summary">{tab.multiSummary}</span>}
            {tab.sid && <span className="tab-sid">{tab.sid}</span>}
          </span>
        </span>
        {tab.dirty && <span className="dirty-dot" aria-hidden="true" />}
      </button>
      <span className="tab-pin" aria-hidden="true"><Icon name={tab.pinned ? 'pinned' : 'pin'} /></span>
      <span className="tab-close" aria-hidden="true"><Icon name="close" /></span>
    </div>
  </div>
}

/**
 * Interactive Tab Studio inside Tools › Options › Text Editor › Editor Tab and Status Bar:
 * docked multi-environment & split-group preview, 7-style gallery, contextual per-style controls,
 * Calm Pro custom color swatches, and live WCAG contrast verification.
 */
export default function EditorTabOptionsPreview({
  draft,
  theme,
  errors,
  correcting,
  onChange,
  onReset,
  onFocusKey,
  onBlurKey,
  onHoverKey
}: Props) {
  const [selectedDenseIdx, setSelectedDenseIdx] = useState(2)
  const [focusedGroup, setFocusedGroup] = useState<1 | 2>(1)
  const [group1ActiveIdx, setGroup1ActiveIdx] = useState(0)
  const [group2ActiveIdx, setGroup2ActiveIdx] = useState(0)

  const presentation = tabEmphasisPresentation(tabEmphasisInputFromSettings(draft))
  const spec = tabStyleSpecs[presentation.styleId]
  const activeTheme = theme ?? fallbackDarkTheme
  const rawCustomColor = String(draft['textEditor.editorTab.indicatorCustomColor'] ?? presentation.customColor)
  const customColorError = errors?.get('textEditor.editorTab.indicatorCustomColor')
    ?? valueProblem(settingDef('textEditor.editorTab.indicatorCustomColor'), rawCustomColor)
  // A color that cannot be saved stops OK, so its field shows whatever the mode.
  const showCustomColor = presentation.colorMode === 'custom' || customColorError !== undefined || correcting === 'textEditor.editorTab.indicatorCustomColor'

  const tintHexForContrast = presentation.colorMode === 'custom'
    ? presentation.customColor
    : presentation.colorMode === 'connectionColor'
      ? worstCaseProdRedHex
      : activeTheme.colors['tab.activeBorderTop']
  const effectiveWashPct = presentation.styleId === 'baseline' ? 0 : presentation.washPct
  const titleContrast = activeTabTitleContrast(activeTheme, tintHexForContrast, effectiveWashPct)
  const contrastGrade = titleContrast >= 7 ? 'AAA' : 'AA'

  const isStyleDefaults = presentation.styleId === 'abCombined'
    && presentation.colorMode === 'themeAccent'
    && presentation.thicknessPx === spec.barH
    && presentation.washPct === spec.washPct
    && presentation.framePct === spec.framePct
    && presentation.inactiveOp === spec.inactiveOp
    && presentation.stripePct === spec.stripePct
    && presentation.showDialectIcons
    && presentation.iconTint === 'dialectTinted'
    && presentation.unfocusedMode === 'muted'

  const applyStylePreset = (nextStyle: ActiveTabEmphasis) => {
    const nextSpec = tabStyleSpecs[nextStyle]
    onChange('textEditor.editorTab.activeTabEmphasis', nextStyle)
    if (nextSpec.controls.includes('barH')) onChange('textEditor.editorTab.indicatorThicknessPx', nextSpec.barH)
    if (nextSpec.controls.includes('wash')) onChange('textEditor.editorTab.activeWashOpacity', String(nextSpec.washPct))
    if (nextSpec.controls.includes('frame')) onChange('textEditor.editorTab.activeFrameOpacity', String(nextSpec.framePct))
    if (nextSpec.controls.includes('inactiveOp')) onChange('textEditor.editorTab.inactiveTabOpacity', String(nextSpec.inactiveOp))
    if (nextSpec.controls.includes('stripePct')) onChange('textEditor.editorTab.inactiveConnectionStripeOpacity', String(nextSpec.stripePct))
  }

  const resetCurrentStyleDefaults = () => {
    onReset('textEditor.editorTab.indicatorColorMode')
    onReset('textEditor.editorTab.indicatorCustomColor')
    onReset('textEditor.editorTab.showDialectIcons')
    onReset('textEditor.editorTab.dialectIconColoring')
    onReset('textEditor.editorTab.unfocusedSplitEmphasis')
    applyStylePreset(presentation.styleId)
  }

  const thicknessDef = settingDef('textEditor.editorTab.indicatorThicknessPx')
  const colorModeDef = settingDef('textEditor.editorTab.indicatorColorMode')
  const iconTintDef = settingDef('textEditor.editorTab.dialectIconColoring')
  const unfocusedDef = settingDef('textEditor.editorTab.unfocusedSplitEmphasis')

  const activeDenseTab = densePreviewTabs[selectedDenseIdx] ?? densePreviewTabs[0]
  const barLabel = presentation.styleId === 'leftBar'
    ? 'Left Accent Bar Width'
    : presentation.styleId === 'contrastSplit'
      ? 'Top Focus Bar Thickness'
      : 'Bottom Indicator Bar Thickness'
  const frameLabel = presentation.styleId === 'floatingPill'
    ? 'Pill Outline Ring Opacity'
    : 'Active Side Hairline Opacity'
  const stripeLabel = presentation.styleId === 'contrastSplit'
    ? 'Inactive Bottom Connection Stripe'
    : 'Inactive Top Connection Stripe'

  const groupState = (group: 1 | 2) => <span className="status-pill" data-tone={focusedGroup === group ? 'info' : 'neutral'}>
    {focusedGroup === group ? 'Focused' : 'Unfocused'}
  </span>

  const rowHover = (key: SettingKey) => ({
    'data-studio-row': key,
    // The custom color's row is inside the color mode's: a field speaks for the row nearest to it.
    onFocus: (event: FocusEvent<HTMLElement>) => { if (event.target.closest('[data-studio-row]') === event.currentTarget) onFocusKey(key) },
    onPointerOver: (event: PointerEvent<HTMLElement>) => { if ((event.target as Element).closest('[data-studio-row]') === event.currentTarget) onHoverKey(key) }
  })

  return <section className="tab-studio" aria-label="Editor Tab Emphasis Studio">
    {/* Docked Live Preview */}
    <div className="tab-studio-preview-card">
      <div className="tab-studio-preview-head">
        <span className="tab-studio-preview-title">
          <span className="tab-studio-live-dot" aria-hidden="true" />
          Live Preview — {styleName(presentation.styleId)}{spec.isDefault ? ' · Default' : ''}
        </span>
        <span className="status-pill" data-tone="success" title="Minimum active tab title WCAG contrast across theme surfaces">
          <Icon name="check" />
          Title Contrast: {titleContrast.toFixed(1)}:1 {contrastGrade}
        </span>
      </div>

      {/* Multi-Environment Tab Strip + QueryBar seam */}
      <div className="tab-studio-frame">
        <div className="tab-studio-frame-hdr">
          <span><strong>Multi-Environment Tab Strip</strong> · Click a tab to make it active</span>
        </div>
        <div
          className="editor-groups tab-studio-groups"
          {...presentation.attributes}
          style={presentation.cssVariables as CSSProperties}
        >
          <div className="dv-groupview dv-active-group">
            <div className="dv-tabs-and-actions-container">
              <div className="dv-tabs-container tab-studio-tabs-row">
                {densePreviewTabs.map((tab, idx) => (
                  <PreviewTab
                    key={tab.id}
                    tab={tab}
                    active={idx === selectedDenseIdx}
                    onSelect={() => setSelectedDenseIdx(idx)}
                  />
                ))}
              </div>
            </div>
            <div
              className="query-bar tab-studio-query-bar"
              data-connection-accent=""
              style={{ '--query-bar-accent': activeDenseTab.accentVar } as CSSProperties}
            >
              <button type="button" className="ui-button primary" data-control-size="dense" tabIndex={-1}>
                <Icon name="play" />Execute
              </button>
              <span className="query-scope">All</span>
              <span className="query-bar-sep" aria-hidden="true" />
              <span className="tab-studio-db-label">{activeDenseTab.dbLabel}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Dialect Icon Legend */}
      <div
        className="tab-studio-legend"
        data-dialect-icons={presentation.attributes['data-dialect-icons']}
        data-icon-tint={presentation.attributes['data-icon-tint']}
      >
        <div className="tab-studio-legend-icons">
          <span className="tab-studio-legend-item" data-dialect="tsql"><Icon name="query-tsql" className="tab-icon" /> T-SQL</span>
          <span className="tab-studio-legend-item" data-dialect="bigquery"><Icon name="query-bigquery" className="tab-icon" /> BigQuery</span>
          <span className="tab-studio-legend-item" data-dialect="cross"><Icon name="query-cross-engine" className="tab-icon" /> Cross-Engine</span>
          {!presentation.showDialectIcons && <span className="tab-studio-hint">(dialect icons hidden)</span>}
        </div>
      </div>
    </div>

    {/* Split Editor Groups (Focused vs. Unfocused): stays in view while the settings below it change */}
    <div className="tab-studio-pinned"><div className="tab-studio-frame">
      <div className="tab-studio-frame-hdr tab-studio-split-hdr">
        <span><strong>Split Editor Groups</strong>{groupState(1)}</span>
        <span><span>Click a group to focus it</span>{groupState(2)}</span>
      </div>
      <div
        className="editor-groups tab-studio-split-grid"
        {...presentation.attributes}
        style={presentation.cssVariables as CSSProperties}
      >
        <div
          className={focusedGroup === 1 ? 'dv-groupview dv-active-group tab-studio-split-group' : 'dv-groupview tab-studio-split-group'}
          onClick={() => setFocusedGroup(1)}
        >
          <div className="dv-tabs-and-actions-container">
            <div className="dv-tabs-container tab-studio-tabs-row">
              {splitGroup1Tabs.map((tab, idx) => (
                <PreviewTab
                  key={tab.id}
                  tab={tab}
                  active={idx === group1ActiveIdx}
                  onSelect={() => { setFocusedGroup(1); setGroup1ActiveIdx(idx) }}
                />
              ))}
            </div>
          </div>
        </div>
        <div
          className={focusedGroup === 2 ? 'dv-groupview dv-active-group tab-studio-split-group' : 'dv-groupview tab-studio-split-group'}
          onClick={() => setFocusedGroup(2)}
        >
          <div className="dv-tabs-and-actions-container">
            <div className="dv-tabs-container tab-studio-tabs-row">
              {splitGroup2Tabs.map((tab, idx) => (
                <PreviewTab
                  key={tab.id}
                  tab={tab}
                  active={idx === group2ActiveIdx}
                  onSelect={() => { setFocusedGroup(2); setGroup2ActiveIdx(idx) }}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div></div>

    {/* 7-Style Gallery */}
    <div className="options-group" role="group" aria-label="Active tab emphasis">
      <div className="options-section-head">
        <h4 className="options-category">Active tab emphasis</h4>
        <div className="tab-studio-sec-actions">
          <span className="status-pill" data-tone={isStyleDefaults ? 'neutral' : 'info'}>
            {isStyleDefaults ? 'Defaults' : 'Customized'}
          </span>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            data-control-size="dense"
            onClick={resetCurrentStyleDefaults}
          >
            Reset Style Defaults
          </button>
        </div>
      </div>
      <RadioCards
        id={controlId('textEditor.editorTab.activeTabEmphasis')}
        label="Active Tab Emphasis Style"
        className="tab-style-gallery"
        value={presentation.styleId}
        // A style brings its own opacities, so the arrow keys must not choose one on the way past.
        manual
        onChange={applyStylePreset}
        {...rowHover('textEditor.editorTab.activeTabEmphasis')}
        cards={styleOrder.map(styleId => {
          const item = tabStyleSpecs[styleId]
          return { value: styleId, className: `tab-style-card${presentation.styleId === styleId ? ' is-active' : ''}${item.span2 ? ' is-span-2' : ''}`, content: <>
            <span className="tab-style-card-top">
              <span className="tab-style-card-title">{styleName(styleId)}</span>
              {item.isDefault && <span className="status-pill" data-tone="success">Default</span>}
            </span>
            <span className="tab-style-thumb" data-thumb-style={styleId} aria-hidden="true">
              <span className="tab-style-thumb-item is-left" />
              <span className="tab-style-thumb-item is-act" />
              <span className="tab-style-thumb-item is-right" />
            </span>
            {item.span2 && <span className="tab-style-card-sub">{item.description}</span>}
          </> }
        })}
      />
    </div>

    {/* Contextual Per-Style Appearance Controls */}
    <div className="options-group" role="group" aria-label={`Customize ${styleName(presentation.styleId)}`}>
      <div className="options-section-head">
        <h4 className="options-category">Customize {styleName(presentation.styleId)}</h4>
      </div>
      <div className="tab-studio-controls">
        {spec.controls.includes('color') && colorModeDef.type === 'enum' && (
          <div className="tab-studio-ctrl-row" {...rowHover('textEditor.editorTab.indicatorColorMode')}>
            <div className="tab-studio-ctrl-head">
              <label id={`${controlId('textEditor.editorTab.indicatorColorMode')}-label`}>Focus Indicator Color</label>
            </div>
            <Segmented
              id={controlId('textEditor.editorTab.indicatorColorMode')}
              labelledBy={`${controlId('textEditor.editorTab.indicatorColorMode')}-label`}
              segments={colorModeDef.values}
              value={presentation.colorMode}
              onChange={value => onChange('textEditor.editorTab.indicatorColorMode', value)}
              onFocus={() => onFocusKey('textEditor.editorTab.indicatorColorMode')}
              dataSetting="textEditor.editorTab.indicatorColorMode"
            />
            {showCustomColor && (
              <div className="tab-studio-swatch-row" {...rowHover('textEditor.editorTab.indicatorCustomColor')}
                onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onBlurKey?.('textEditor.editorTab.indicatorCustomColor') }}>
                {calmTabAccentSwatches.map(sw => {
                  const selected = presentation.customColor === sw.hex.toLowerCase()
                  return <button
                    key={sw.hex}
                    type="button"
                    className={selected ? 'tab-studio-swatch is-active' : 'tab-studio-swatch'}
                    style={{ backgroundColor: sw.hex }}
                    aria-label={`${sw.name} (${sw.hex})`}
                    aria-pressed={selected}
                    title={`${sw.name} (${sw.hex})`}
                    onClick={() => onChange('textEditor.editorTab.indicatorCustomColor', sw.hex)}
                  />
                })}
                <input
                  type="color"
                  className="tab-studio-color-picker"
                  aria-label="Pick Custom Indicator Color"
                  value={presentation.customColor}
                  onChange={event => onChange('textEditor.editorTab.indicatorCustomColor', event.target.value)}
                  onFocus={() => onFocusKey('textEditor.editorTab.indicatorCustomColor')}
                />
                <input
                  id={controlId('textEditor.editorTab.indicatorCustomColor')}
                  type="text"
                  className="ui-field tab-studio-hex-input"
                  data-control-size="dense"
                  aria-label="Custom Indicator Color Hex"
                  data-setting="textEditor.editorTab.indicatorCustomColor"
                  maxLength={7}
                  value={rawCustomColor}
                  aria-invalid={customColorError ? true : undefined}
                  aria-errormessage={customColorError ? `${controlId('textEditor.editorTab.indicatorCustomColor')}-error` : undefined}
                  onChange={event => onChange('textEditor.editorTab.indicatorCustomColor', event.target.value)}
                  onFocus={() => onFocusKey('textEditor.editorTab.indicatorCustomColor')}
                />
                {customColorError && (
                  <span className="options-field-error" id={`${controlId('textEditor.editorTab.indicatorCustomColor')}-error`}>
                    {customColorError}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {spec.controls.includes('barH') && thicknessDef.type === 'enum' && (
          <div className="options-form-row" {...rowHover('textEditor.editorTab.indicatorThicknessPx')}>
            <div className="options-row-meta"><label className="options-label" htmlFor={controlId('textEditor.editorTab.indicatorThicknessPx')}>{barLabel}</label></div>
            <div className="options-row-controls"><select
              id={controlId('textEditor.editorTab.indicatorThicknessPx')}
              className="ui-field options-control"
              data-control-size="dense"
              data-setting="textEditor.editorTab.indicatorThicknessPx"
              value={presentation.thicknessPx}
              onChange={event => onChange('textEditor.editorTab.indicatorThicknessPx', event.target.value)}
              onFocus={() => onFocusKey('textEditor.editorTab.indicatorThicknessPx')}
            >
              {thicknessDef.values.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </select></div>
          </div>
        )}

        {spec.controls.includes('wash') && (
          <div className="tab-studio-ctrl-row" {...rowHover('textEditor.editorTab.activeWashOpacity')}>
            <div className="tab-studio-ctrl-head">
              <label htmlFor={controlId('textEditor.editorTab.activeWashOpacity')}>
                Active Tab Wash Opacity <span className="tab-studio-hint">(max 30% for contrast)</span>
              </label>
              <span className="tab-studio-ctrl-val">{presentation.washPct}%</span>
            </div>
            <input
              id={controlId('textEditor.editorTab.activeWashOpacity')}
              type="range"
              className="tab-studio-range"
              data-setting="textEditor.editorTab.activeWashOpacity"
              step={1}
              {...opacityRange(presentation.washPct, 0, 30)}
              onChange={event => onChange('textEditor.editorTab.activeWashOpacity', event.target.value)}
              onFocus={() => onFocusKey('textEditor.editorTab.activeWashOpacity')}
            />
          </div>
        )}

        {spec.controls.includes('frame') && (
          <div className="tab-studio-ctrl-row" {...rowHover('textEditor.editorTab.activeFrameOpacity')}>
            <div className="tab-studio-ctrl-head">
              <label htmlFor={controlId('textEditor.editorTab.activeFrameOpacity')}>{frameLabel}</label>
              <span className="tab-studio-ctrl-val">{presentation.framePct}%</span>
            </div>
            <input
              id={controlId('textEditor.editorTab.activeFrameOpacity')}
              type="range"
              className="tab-studio-range"
              data-setting="textEditor.editorTab.activeFrameOpacity"
              step={1}
              {...opacityRange(presentation.framePct, 0, 80)}
              onChange={event => onChange('textEditor.editorTab.activeFrameOpacity', event.target.value)}
              onFocus={() => onFocusKey('textEditor.editorTab.activeFrameOpacity')}
            />
          </div>
        )}

        {spec.controls.includes('inactiveOp') && (
          <div className="tab-studio-ctrl-row" {...rowHover('textEditor.editorTab.inactiveTabOpacity')}>
            <div className="tab-studio-ctrl-head">
              <label htmlFor={controlId('textEditor.editorTab.inactiveTabOpacity')}>Inactive Tab Opacity</label>
              <span className="tab-studio-ctrl-val">{presentation.inactiveOp}%</span>
            </div>
            <input
              id={controlId('textEditor.editorTab.inactiveTabOpacity')}
              type="range"
              className="tab-studio-range"
              data-setting="textEditor.editorTab.inactiveTabOpacity"
              step={1}
              {...opacityRange(presentation.inactiveOp, 45, 100)}
              onChange={event => onChange('textEditor.editorTab.inactiveTabOpacity', event.target.value)}
              onFocus={() => onFocusKey('textEditor.editorTab.inactiveTabOpacity')}
            />
          </div>
        )}

        {spec.controls.includes('stripePct') && (
          <div className="tab-studio-ctrl-row" {...rowHover('textEditor.editorTab.inactiveConnectionStripeOpacity')}>
            <div className="tab-studio-ctrl-head">
              <label htmlFor={controlId('textEditor.editorTab.inactiveConnectionStripeOpacity')}>{stripeLabel}</label>
              <span className="tab-studio-ctrl-val">{presentation.stripePct}%</span>
            </div>
            <input
              id={controlId('textEditor.editorTab.inactiveConnectionStripeOpacity')}
              type="range"
              className="tab-studio-range"
              data-setting="textEditor.editorTab.inactiveConnectionStripeOpacity"
              step={1}
              {...opacityRange(presentation.stripePct, 0, 100)}
              onChange={event => onChange('textEditor.editorTab.inactiveConnectionStripeOpacity', event.target.value)}
              onFocus={() => onFocusKey('textEditor.editorTab.inactiveConnectionStripeOpacity')}
            />
          </div>
        )}
      </div>
    </div>

    {/* Query Tab Icons & Split Groups */}
    <div className="options-group" role="group" aria-label="Query tab icons &amp; split groups">
      <div className="options-section-head">
        <h4 className="options-category">Query tab icons &amp; split groups</h4>
      </div>
      <div className="tab-studio-controls">
        <div className="options-form-row" {...rowHover('textEditor.editorTab.showDialectIcons')}>
          <div className="options-row-meta"><label className="options-label" htmlFor={controlId('textEditor.editorTab.showDialectIcons')}>Show dialect icons on query tabs</label></div>
          <div className="options-row-controls"><Switch
            id={controlId('textEditor.editorTab.showDialectIcons')}
            checked={presentation.showDialectIcons}
            data-setting="textEditor.editorTab.showDialectIcons"
            onFocus={() => onFocusKey('textEditor.editorTab.showDialectIcons')}
            onChange={checked => onChange('textEditor.editorTab.showDialectIcons', String(checked))}
          /></div>
        </div>

        {iconTintDef.type === 'enum' && (
          <div className="options-form-row" data-disabled={!presentation.showDialectIcons || undefined} {...rowHover('textEditor.editorTab.dialectIconColoring')}>
            <div className="options-row-meta"><span className="options-label" id={`${controlId('textEditor.editorTab.dialectIconColoring')}-label`}>{iconTintDef.label}</span></div>
            <div className="options-row-controls"><Segmented
              id={controlId('textEditor.editorTab.dialectIconColoring')}
              labelledBy={`${controlId('textEditor.editorTab.dialectIconColoring')}-label`}
              segments={iconTintDef.values}
              value={presentation.iconTint}
              disabled={!presentation.showDialectIcons}
              dataSetting="textEditor.editorTab.dialectIconColoring"
              onFocus={() => onFocusKey('textEditor.editorTab.dialectIconColoring')}
              onChange={value => onChange('textEditor.editorTab.dialectIconColoring', value)}
            /></div>
          </div>
        )}

        {unfocusedDef.type === 'enum' && (
          <div className="options-form-row" {...rowHover('textEditor.editorTab.unfocusedSplitEmphasis')}>
            <div className="options-row-meta"><span className="options-label" id={`${controlId('textEditor.editorTab.unfocusedSplitEmphasis')}-label`}>{unfocusedDef.label}</span></div>
            <div className="options-row-controls"><Segmented
              id={controlId('textEditor.editorTab.unfocusedSplitEmphasis')}
              labelledBy={`${controlId('textEditor.editorTab.unfocusedSplitEmphasis')}-label`}
              segments={unfocusedDef.values}
              value={presentation.unfocusedMode}
              dataSetting="textEditor.editorTab.unfocusedSplitEmphasis"
              onFocus={() => onFocusKey('textEditor.editorTab.unfocusedSplitEmphasis')}
              onChange={value => onChange('textEditor.editorTab.unfocusedSplitEmphasis', value)}
            /></div>
          </div>
        )}
      </div>
    </div>
  </section>
}
