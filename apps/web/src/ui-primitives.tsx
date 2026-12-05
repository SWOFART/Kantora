import type { ComponentProps, ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

interface Destination {
  href: string
  label: string
  active: boolean
}

export function Tabs({label, items, variant}: {label: string; items: Destination[]; variant: 'segmented'}) {
  return (
    <nav aria-label={label} data-slot="tabs-list" data-variant={variant}>
      {items.map(({href, label: text, active}) => (
        <a data-slot="tabs-trigger" href={href} key={href} aria-current={active ? 'page' : undefined}>
          {text}
        </a>
      ))}
    </nav>
  )
}

export function PrimaryNav({items}: {items: Destination[]}) {
  return (
    <nav aria-label="Main navigation" className="primary-nav">
      {items.map(({href, label, active}) => (
        <a key={href} href={href} aria-current={active ? 'page' : undefined}>{label}</a>
      ))}
    </nav>
  )
}

export function Timeline({children, ...props}: ComponentProps<'ol'>) {
  return <ol {...props} data-slot="timeline">{children}</ol>
}

export function TimelineItem({children, tone}: {children: ReactNode; tone?: string}) {
  return <li data-tone={tone} data-slot="timeline-item">{children}</li>
}

export function Expandable({title, children}: {title: string; children: ReactNode}) {
  return (
    <details data-slot="expandable">
      <summary>{title}<ChevronDown size={16} aria-hidden="true"/></summary>
      <div data-slot="expandable-content">{children}</div>
    </details>
  )
}

export function Empty({children, error = false}: {children: ReactNode; error?: boolean}) {
  return <p role={error ? 'alert' : 'status'} data-slot="empty">{children}</p>
}
