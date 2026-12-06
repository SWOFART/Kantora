import { useEffect, useState, type ReactNode } from 'react'
import { WaitProgress } from './progress'
import { Empty } from './ui-primitives'

type APIResult<T> = {data?: T; loading: boolean; error?: string}

export function useAPI<T>(path: string, revision = 0, refreshMs?: number): APIResult<T> {
  const [result, setResult] = useState<APIResult<T>>({loading: true})
  useEffect(() => {
    const controller = new AbortController()
    setResult({loading: true})
    let timer: number | undefined
    async function read() {
      try {
        const response = await fetch('/api' + path, {signal: controller.signal})
        if (!response.ok) throw new Error(response.status === 404 ? 'Record not found.' : 'Could not load data.')
        const data = await response.json() as T
        if (!controller.signal.aborted) setResult({data, loading: false})
      } catch (error) {
        if (!controller.signal.aborted) setResult({loading: false, error: error instanceof Error ? error.message : 'Could not load data.'})
      } finally {
        if (!controller.signal.aborted && refreshMs !== undefined) timer = window.setTimeout(() => { void read() }, refreshMs)
      }
    }
    void read()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [path, revision, refreshMs])
  return result
}

export function State<T>({result, children}: {result: APIResult<T>; children: (data: T) => ReactNode}) {
  if (result.loading) return <WaitProgress label="Loading…"/>
  if (result.data === undefined) return <Empty error>{result.error}</Empty>
  return children(result.data)
}
