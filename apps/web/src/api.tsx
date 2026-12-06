import { useEffect, useState, type ReactNode } from 'react'
import { WaitProgress } from './progress'
import { Empty } from './ui-primitives'

type APIResult<T> = {data?: T; loading: boolean; error?: string}

export function useAPI<T>(path: string, revision = 0): APIResult<T> {
  const [result, setResult] = useState<APIResult<T>>({loading: true})
  useEffect(() => {
    const controller = new AbortController()
    setResult({loading: true})
    fetch('/api' + path, {signal: controller.signal}).then(async response => {
      if (!response.ok) throw new Error(response.status === 404 ? 'Record not found.' : 'Could not load data.')
      const data = await response.json() as T
      if (!controller.signal.aborted) setResult({data, loading: false})
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({loading: false, error: error instanceof Error ? error.message : 'Could not load data.'})
    })
    return () => { controller.abort(); }
  }, [path, revision])
  return result
}

export function State<T>({result, children}: {result: APIResult<T>; children: (data: T) => ReactNode}) {
  if (result.loading) return <WaitProgress label="Loading…"/>
  if (result.data === undefined) return <Empty error>{result.error}</Empty>
  return children(result.data)
}
