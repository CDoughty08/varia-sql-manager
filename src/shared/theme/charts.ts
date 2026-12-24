import type { ColorKey } from './registry'

// The chart keys the renderer's ChartView draws with, in one place for it and for the contrast pairs that hold them.

/** The categorical series colors in the order a chart hands them out: five hues from their own palette slots. */
export const chartCategorical = ['charts.blue', 'charts.orange', 'charts.green', 'charts.yellow', 'charts.purple'] as const satisfies readonly ColorKey[]
/** Every color a series may take: the categorical five and gray for "Other". Status colors are never series (C-critic
 *  amendment 6): a series of failures says so in its label, not in red. */
export const chartSeriesColors = [...chartCategorical, 'charts.gray'] as const satisfies readonly ColorKey[]
export type ChartSeriesColor = typeof chartSeriesColors[number]
/** Status marks a chart may draw over its series (a failed execution on a timeline) and the outcome of a run in a run
 *  history; never a series' color. */
export const chartStatusColors = ['charts.red', 'charts.succeeded'] as const satisfies readonly ColorKey[]
export type ChartStatusColor = typeof chartStatusColors[number]
/** What a chart may sit on: a document, a card in the output panel's colors, a widget, or a metric tile (the states kit's
 *  Tile, whose chart slot takes a sparkline), or a menu (the status bar Memory panel's sparkline). Its end markers are ringed in this color and its stacked bands are parted by
 *  it. */
export const chartSurfaces = ['editor.background', 'panel.background', 'editorWidget.background', 'tile.background', 'menu.background'] as const satisfies readonly ColorKey[]
export type ChartSurface = typeof chartSurfaces[number]
