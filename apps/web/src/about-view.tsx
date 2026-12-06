import { ArrowRight } from 'lucide-react'

export function AboutView() {
  return <section className="about-intro" aria-labelledby="about-title">
    <h1 id="about-title"><span>From signal</span><span>to swap.</span></h1>
    <p>Kantora evaluates signed market research, checks Treasury limits and settles eligible swaps on Hedera Testnet and Ethereum Sepolia (Uniswap v4).</p>
    <div className="about-actions">
      <a className="solid-button" href="#/activity">See a Trader decision<ArrowRight size={17} aria-hidden="true"/></a>
      <a className="about-trader" href="#/research">Browse paid signals</a>
      <a className="about-trader" href="/llms.txt">x402 API guide</a>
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
