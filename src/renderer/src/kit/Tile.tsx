import type { ReactNode } from 'react'
import type { IconId } from '../../../shared/icons'
import type { TileTone } from '../../../shared/theme/tones'
import Icon from '../Icon'

interface Props {
  /** What the number is, as SSMS names it ("% Processor Time", "Waiting Tasks"). */
  readonly caption: string
  /** The headline value, already formatted; undefined before the first sample. */
  readonly value?: string
  readonly unit?: string
  /** What a narrow tile draws of `unit`, which the name keeps whole. */
  readonly drawnUnit?: string
  /** One line of context under the value ("avg 18 % · peak 63 %"). */
  readonly context?: string
  /** What a narrow tile draws of `context`, which the name keeps whole. */
  readonly brief?: string
  /** Set when the value crossed a threshold: the outline takes the tone and the caption a glyph. */
  readonly tone?: TileTone
  /** What the tone says out loud, where the value is a count that crossed no threshold. */
  readonly toneText?: string
  /** The value counts failures, so its figure is drawn in the error colour too. */
  readonly failed?: boolean
  /** Reserve one line for the context slot even before a sample supplies it, so tiles keep one height from the first frame. */
  readonly reserveContext?: boolean
  /** The figure is carried over from an earlier sample while waiting for a fresh rate: drawn dimmed, and named as the last known one. */
  readonly stale?: boolean
  /** The sparkline or chart slot (L4's ChartView). */
  readonly children?: ReactNode
}

const toneGlyphs: Readonly<Record<TileTone, IconId>> = { warning: 'warning', critical: 'error' }
const toneWords: Readonly<Record<TileTone, string>> = { warning: 'above its warning threshold', critical: 'above its critical threshold' }

/** The accessible name: "Waiting Tasks: 12, avg 4, above its warning threshold", "…: 12 (last known), avg 4" for a figure
 *  carried over, or "…: no data yet". */
export function tileName({ caption, value, unit, context, tone, toneText, stale }: Omit<Props, 'children' | 'brief' | 'drawnUnit'>): string {
  const reading = value === undefined ? 'no data yet' : unit ? `${value} ${unit}` : value
  return [`${caption}: ${reading}${stale && value !== undefined ? ' (last known)' : ''}`, context, tone && (toneText ?? toneWords[tone])].filter(Boolean).join(', ')
}

/** A count of failures is drawn as a problem only when there is one. */
export const failureTone = (count: number | null | undefined): Pick<Props, 'tone' | 'toneText' | 'failed'> => count ? { tone: 'critical', toneText: 'needs attention', failed: true } : {}

/** A metric tile: caption, headline value and unit, a context line and a chart slot, outlined in its tone past a threshold. */
export default function Tile(props: Props) {
  const { caption, value, unit, drawnUnit = unit, context, brief = context, tone, failed, reserveContext, stale, children } = props
  return <div className="tile" role="group" aria-label={tileName(props)} data-tone={tone} data-failed={failed || undefined} data-stale={stale || undefined}>
    <div className="tile-caption" aria-hidden="true">
      {tone && <Icon name={toneGlyphs[tone]} />}
      <span className="tile-caption-text">{caption}</span>
    </div>
    <p className="tile-value" aria-hidden="true">{value ?? '—'}{value !== undefined && drawnUnit && <span className="tile-unit">{drawnUnit}</span>}</p>
    {(brief || reserveContext) && <div className="tile-context" aria-hidden="true">{brief ?? '\u00A0'}</div>}
    {children && <div className="tile-chart">{children}</div>}
  </div>
}
