import { useState } from 'react'
import { OrderBook } from './craftwork/components/charts/order-book'
import { PredictionMarket } from './craftwork/components/motion/prediction-market'
import { Table, type TableColumn } from './craftwork/components/motion/table'

const bids = [
  {price: .61, size: 144},
  {price: .60, size: 320},
  {price: .59, size: 180},
  {price: .58, size: 435},
]

const asks = [
  {price: .63, size: 120},
  {price: .64, size: 240},
  {price: .65, size: 310},
  {price: .66, size: 280},
]

const outcomes = [
  {id: 'yes', label: 'Yes', price: .62},
  {id: 'no', label: 'No', price: .38},
]

type ExampleCheck = {
  id: string
  source: string
  action: string
  result: string
  time: string
}

const checks: ExampleCheck[] = [
  {id: 'wallet-check', source: 'Wallet', action: 'Large transfer', result: 'Reviewed', time: '14:29 UTC'},
  {id: 'news-check', source: 'News', action: 'Market update', result: 'Awaiting review', time: '14:24 UTC'},
  {id: 'x-check', source: 'X', action: 'Account post', result: 'Skipped', time: '14:12 UTC'},
]

const columns: TableColumn<ExampleCheck>[] = [
  {key: 'source', header: 'Source', width: '18%', sortable: true},
  {key: 'action', header: 'Signal', width: '30%', sortable: true},
  {key: 'result', header: 'Result', width: '28%', sortable: true},
  {key: 'time', header: 'Seen', width: '20%', sortable: true},
]

export default function FinanceLab() {
  const [submitted, setSubmitted] = useState(false)

  return (
    <section className="lab-finance grid gap-8" aria-labelledby="finance-lab-title">
      <div className="grid gap-2">
        <h2 id="finance-lab-title">Market components</h2>
        <p className="m-0 text-muted-foreground">Sample data. Orders in this preview are simulated.</p>
      </div>

      <div className="grid min-w-0 items-start gap-6 md:grid-cols-2">
        <section className="grid min-w-0 gap-3" aria-labelledby="finance-book-title">
          <h3 id="finance-book-title">Market depth</h3>
          <OrderBook bids={bids} asks={asks} baseSymbol="SHARES" quoteSymbol="USD" lastPrice={.62}
            levels={4} label="Simulated market depth" className="!max-w-none !rounded-none"/>
        </section>

        <section className="grid min-w-0 gap-3" aria-labelledby="finance-ticket-title">
          <h3 id="finance-ticket-title">Simulate an order</h3>
          <p className="m-0 text-sm text-muted-foreground">Will hourly volume exceed 10,000 shares?</p>
          <PredictionMarket outcomes={outcomes} positions={{yes: 24, no: 16}} quickAmounts={[5, 10, 25]}
            orderTypeLabel="Simulation" balance={100} onValueChange={() => { setSubmitted(false); }}
            onTrade={() => { setSubmitted(true); }} className="!max-w-none !rounded-none"/>
          {submitted && <p className="m-0 text-sm font-medium" role="status">Simulation complete. No order was sent.</p>}
        </section>
      </div>

      <section className="grid min-w-0 gap-3" aria-labelledby="finance-checks-title">
        <h3 id="finance-checks-title">Sample activity</h3>
        <Table data={checks} columns={columns} getRowId={row => row.id}
          defaultSort={{key: 'time', direction: 'desc'}} rowHeight={42} height={180}
          className="min-w-0 !rounded-none"/>
      </section>
    </section>
  )
}
