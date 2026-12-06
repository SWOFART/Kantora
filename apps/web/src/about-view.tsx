import { ArrowRight } from 'lucide-react'

export function AboutView() {
  return <section className="about-intro" aria-labelledby="about-title">
    <h1 id="about-title"><span>Buy a signal.</span><span>Check the source.</span></h1>
    <p>Signed market research over x402. Autonomous execution gated by Treasury limits on Hedera &amp; Uniswap v4.</p>
    <div className="about-actions">
      <a className="solid-button" href="#/research">Browse signals<ArrowRight size={17} aria-hidden="true"/></a>
      <a className="about-trader" href="#/activity">See our Trader’s decisions</a>
      <a className="about-trader" href="#/watch">Whale wallets &amp; X</a>
      <a className="about-trader" href="/llms.txt">Agent API (llms.txt)</a>
    </div>
    <div className="about-credits">
      <span>Built with</span>
      <ul>
        <li>
          <a href="https://hedera.com/" aria-label="Hedera" target="_blank" rel="noreferrer">
            <img src="/brands/hedera.png" width="44" height="44" alt=""/>
          </a>
        </li>
        <li>
          <a href="https://docs.uniswap.org/contracts/v4/overview" aria-label="Uniswap" target="_blank" rel="noreferrer">
            <img src="/brands/uniswap.svg" width="44" height="44" alt=""/>
          </a>
        </li>
        <li>
          <a href="#/agents/research.kantora.eth" aria-label="ENS">
            <img src="/brands/ens.svg" width="44" height="44" alt=""/>
          </a>
        </li>
      </ul>
    </div>
  </section>
}
