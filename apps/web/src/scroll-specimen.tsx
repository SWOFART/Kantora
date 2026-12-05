import { useEffect, useRef, useState, type RefObject } from 'react'

export function ScrollSpecimen({container}: {container: RefObject<HTMLDivElement | null>}) {
  const sample = useRef<HTMLParagraphElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const paragraph = sample.current
    if (!paragraph) return
    const observer = new IntersectionObserver(([entry]) => { setVisible(entry.isIntersecting); }, {
      root: container.current,
      threshold: 0.6,
    })
    observer.observe(paragraph)
    return () => { observer.disconnect(); }
  }, [container])

  return <p ref={sample} className="lab-motion-specimen scroll-specimen" data-visible={visible}>
    Follow a source, review the signal, then read the result in Activity.
  </p>
}
