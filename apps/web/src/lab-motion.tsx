import { useId, useRef, useState } from 'react'
import { ArrowDown, ArrowUpRight, ScanLine } from 'lucide-react'
import { ArtGallery } from './craftwork/components/block/art-gallery.jsx'
import {
  CenterMorphModal, CenterMorphModalClose, CenterMorphModalContent, CenterMorphModalTrigger,
} from './craftwork/components/motion/center-morph-modal'
import {
  Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxTrigger,
} from './craftwork/components/motion/combobox'
import { TextReveal } from './craftwork/components/motion/text-reveal'
import { ScrollSpecimen } from './scroll-specimen'
import './lab-motion.css'

const assets = [
  { id: 'coast', title: 'Watch coast', year: 'Photo', path: '/kantora-watch-coast.webp', alt: 'Black-and-white watchtower above a rocky coast' },
  { id: 'mark', title: 'Kantora mark', year: 'Identity', path: '/mark.svg', alt: 'Kantora’s square K mark' },
]

const galleryImages = assets.map(asset => asset.path)
const galleryItems = assets.map(({title, year}) => ({title, year}))
const revealSample = 'A signal is a reason to look closer.'

function supportsWebGL() {
  try {
    const context = document.createElement('canvas').getContext('webgl2')
    context?.getExtension('WEBGL_lose_context')?.loseContext()
    return Boolean(context)
  } catch {
    return false
  }
}

function GalleryExperiment() {
  const [selected, setSelected] = useState(assets[0].id)
  const [interactive, setInteractive] = useState(false)
  const [webgl] = useState(supportsWebGL)
  const active = assets.find(asset => asset.id === selected) ?? assets[0]
  const descriptionId = useId()
  const showingGallery = webgl && interactive

  return (
    <section className="lab-motion-gallery" aria-label="Art gallery experiment">
      <div className="lab-motion-stage" data-asset={active.id}>
        <img className="lab-motion-poster" src={active.path} alt={showingGallery ? '' : active.alt}/>
        {showingGallery && (
          <ArtGallery
            images={galleryImages}
            items={galleryItems}
            cellSize={270}
            zoomLevel={1}
            className="lab-motion-gallery-surface"
          />
        )}
      </div>
      <div className="lab-motion-gallery-controls">
        <Combobox value={selected} onValueChange={value => {
          setSelected(value)
          setInteractive(false)
        }} className="lab-motion-picker">
          <ComboboxTrigger className="lab-motion-combo-trigger">
            <ComboboxInput aria-label="Choose a gallery image" placeholder="Find an image…"/>
          </ComboboxTrigger>
          <ComboboxContent className="lab-motion-combo-popover">
            <ComboboxList>
              {assets.map(asset => <ComboboxItem key={asset.id} value={asset.id}>{asset.title}</ComboboxItem>)}
              <ComboboxEmpty>No matching images.</ComboboxEmpty>
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <div className="lab-motion-gallery-actions">
          {webgl && <button className="plain-button" type="button" aria-pressed={interactive}
            onClick={() => { setInteractive(value => !value); }}>
            <ScanLine size={16} aria-hidden="true"/>
            {interactive ? 'Show still' : 'Explore both images'}
          </button>}
          <CenterMorphModal>
            <CenterMorphModalTrigger>
              <button type="button" className="solid-button">Open image <ArrowUpRight size={15} aria-hidden="true"/></button>
            </CenterMorphModalTrigger>
            <CenterMorphModalContent ariaLabel={active.title} ariaDescribedBy={descriptionId}
              backdropClassName="lab-motion-modal-backdrop" className="lab-motion-modal">
              <img src={active.path} alt={active.alt} data-asset={active.id}/>
              <div className="lab-motion-modal-caption">
                <p id={descriptionId}>{active.title}</p>
                <CenterMorphModalClose><button className="plain-button" type="button">Done</button></CenterMorphModalClose>
              </div>
            </CenterMorphModalContent>
          </CenterMorphModal>
        </div>
      </div>
      {!webgl && <p className="lab-motion-context">Still preview · WebGL unavailable</p>}
    </section>
  )
}

export default function LabMotion() {
  const scrollSample = useRef<HTMLDivElement>(null)
  const [replay, setReplay] = useState(0)

  return (
    <div className="lab-motion">
      <GalleryExperiment/>
      <section className="lab-motion-text" aria-label="Text effects">
        <div className="lab-motion-text-panel">
          <h2>Scroll reveal</h2>
          <div className="lab-motion-scroll" ref={scrollSample} tabIndex={0} aria-label="Scroll to reveal the sample">
            <div className="lab-motion-scroll-cue"><ArrowDown size={16} aria-hidden="true"/> Scroll to reveal</div>
            <ScrollSpecimen container={scrollSample}/>
          </div>
        </div>
        <div className="lab-motion-text-panel lab-motion-replay">
          <h2>Word reveal</h2>
          <div className="lab-motion-word-sample">
            {replay === 0 ? <p className="lab-motion-specimen">{revealSample}</p>
              : <TextReveal key={replay} as="p" text={revealSample} className="lab-motion-specimen"
                split="word" stagger={0.065} yOffset={10} blur={3}/>}
          </div>
          <button type="button" className="plain-button" onClick={() => { setReplay(value => value + 1); }}>
            {replay === 0 ? 'Play reveal' : 'Replay'}
          </button>
        </div>
      </section>
    </div>
  )
}
