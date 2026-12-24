import type { ComponentPropsWithRef } from 'react'
import Icon from '../Icon'

/** The heading of a `<details>`: Varia's chevron in place of the browser's triangle, turned down while it is open. */
export default function Summary({ className, children, ...rest }: ComponentPropsWithRef<'summary'>) {
  return <summary {...rest} className={className ? `ui-summary ${className}` : 'ui-summary'}>
    <Icon name="chevron-right" className="ui-summary-twisty" /><span className="ui-summary-text">{children}</span>
  </summary>
}
