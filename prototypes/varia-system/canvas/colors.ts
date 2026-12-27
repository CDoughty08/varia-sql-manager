// The dark theme as far as this page needs it. Stage 1a takes these from src/shared/theme instead.
import type { Tone } from './model.ts'

export const colors = {
  background: '#16181d', dots: '#2a2e37', card: '#1c1f25', border: '#3a404d', text: '#f5f6f8', muted: '#9298a4', accent: '#8f9cff',
  order: '#8d939f', failure: '#e66767', always: '#6ea4ea', rows: '#38bdb2'
} as const
export const tones: Record<Tone, string> = { blue: '#6ea4ea', teal: '#38bdb2', purple: '#ab95ea', yellow: '#d8bf5e', orange: '#e09358', grey: '#8d939f', red: '#e66767' }
