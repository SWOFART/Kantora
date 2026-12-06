import type { ComponentProps, ReactNode } from 'react'
import { ArrowUpRight, ChevronDown } from 'lucide-react'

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

export function PrimaryNav({items, label = 'Main navigation'}: {items: Destination[]; label?: string}) {
  return (
    <nav aria-label={label} className="primary-nav">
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

export function Expandable({title, defaultOpen, children}: {title: string; defaultOpen?: boolean; children: ReactNode}) {
  return (
    <details data-slot="expandable" open={defaultOpen}>
      <summary>{title}<ChevronDown size={16} aria-hidden="true"/></summary>
      <div data-slot="expandable-content">{children}</div>
    </details>
  )
}

export function Empty({children, error = false}: {children: ReactNode; error?: boolean}) {
  return <p role={error ? 'alert' : 'status'} data-slot="empty">{children}</p>
}

export function External({url, children}: {url: string; children: ReactNode}) {
  if (!url.startsWith('https://')) return <>{children}</>
  return <a className="external" href={url} target="_blank" rel="noreferrer">{children}<ArrowUpRight size={14}/></a>
}

export function Fields({items}: {items: [string, ReactNode][]}) {
  return <dl>{items.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
}

export function SkipLink() {
  return <a className="skip" href="#content" onClick={event => {
    event.preventDefault()
    document.getElementById('content')?.focus()
  }}>Skip to content</a>
}
