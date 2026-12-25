import type { ReactNode } from 'react'

/**
 * What a sample shows for the chosen option, in the room its largest option needs, so choosing another never moves what
 * follows. The other variants lie unseen in the same place and are hidden from assistive technology too; the shown one
 * is always the first element, updated in place, so a status in it is announced. Render no controls in a variant.
 */
export default function Variants<T>({ of, shown, inline, className, children }: {
  readonly of: readonly T[]; readonly shown: number; readonly inline?: boolean; readonly className?: string; readonly children: (variant: T) => ReactNode
}) {
  const Tag = inline ? 'span' : 'div'
  return <Tag className="help-variants">
    <Tag className={className}>{children(of[shown])}</Tag>
    {of.map((variant, index) => index !== shown && <Tag key={index} className={className} aria-hidden="true">{children(variant)}</Tag>)}
  </Tag>
}
