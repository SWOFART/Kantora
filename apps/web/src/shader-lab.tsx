import { useState, type ReactNode } from 'react'
import { ShaderBackground, type ShaderBackgroundProps } from './craftwork/components/motion/shader-background'
import './shader-lab.css'

const shaders = [
  {id: 'grid', label: 'Dot grid'},
  {id: 'dither', label: 'Dither'},
  {id: 'waves', label: 'Waves'},
  {id: 'grain', label: 'Grain'},
  {id: 'mesh', label: 'Mesh'},
  {id: 'rays', label: 'Light rays'},
  {id: 'warp', label: 'Warp'},
] as const

type ShaderId = (typeof shaders)[number]['id']
type Tone = 'light' | 'dark'

const presets: Record<Tone, {base: string; veil: string; mid: string; edge: string}> = {
  light: {base: '#ededed', veil: '#fafafa', mid: '#cccccc', edge: '#9a9a9a'},
  dark: {base: '#151515', veil: '#252525', mid: '#303030', edge: '#4d4d4d'},
}

function currentParams() {
  const params = new URLSearchParams(location.search)
  return {
    shader: shaders.find(item => item.id === params.get('shader'))?.id ?? 'grid',
    tone: params.get('tone') === 'dark' ? 'dark' as const : 'light' as const,
  }
}

function canRenderWebGL() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return gl !== null
  } catch {
    return false
  }
}

function shaderProps(shader: ShaderId, tone: Tone): ShaderBackgroundProps {
  const {base, veil, mid, edge} = presets[tone]
  switch (shader) {
    case 'grid':
      return {variant: 'dot-grid', colorBack: base, colorFill: edge, size: .22, gapX: 16, gapY: 16, shape: 'square'}
    case 'dither':
      return {variant: 'dithering', colorBack: base, colorFront: mid, size: 3, speed: .1, shape: 'ripple', type: '4x4'}
    case 'waves':
      return {variant: 'waves', colorBack: base, colorFront: mid, rotation: 17, frequency: .51, amplitude: .24, spacing: .55, proportion: .25, softness: .5}
    case 'grain':
      return {variant: 'grain-gradient', colorBack: base, colors: [veil, mid, edge], softness: .68, intensity: .34, noise: .24, shape: 'blob', speed: .12}
    case 'mesh':
      return {variant: 'mesh-gradient', colors: [base, veil, mid, base], distortion: .65, swirl: .18, grainMixer: .07, grainOverlay: .05, speed: .08}
    case 'rays':
      return {variant: 'god-rays', colorBack: base, colorBloom: mid, colors: [veil, mid, edge], intensity: .42, density: .25, bloom: .2, speed: .09}
    case 'warp':
      return {variant: 'warp', colors: [base, mid, veil], proportion: .55, softness: .52, shape: 'stripes', distortion: .22, swirl: .19, speed: .1}
  }
}

export function TuneAtmosphere({defaultView = false}: {defaultView?: boolean}) {
  const {shader, tone} = defaultView ? {shader: 'dither', tone: 'dark'} as const : currentParams()
  const [webGL] = useState(canRenderWebGL)
  return <div className="shader-lab tune-atmosphere" data-tone={tone} data-shader={shader} aria-hidden="true">
    <div className="shader-lab-atmosphere">
      {webGL && <ShaderBackground {...shaderProps(shader, tone)} className="shader-lab-gl"/>}
    </div>
  </div>
}

export default function ShaderLab({children}: {children?: ReactNode}) {
  const [selection, setSelection] = useState(currentParams)
  const [webGL] = useState(canRenderWebGL)
  const {shader, tone} = selection

  function select(nextShader: ShaderId, nextTone: Tone) {
    setSelection({shader: nextShader, tone: nextTone})
    const url = new URL(location.href)
    url.searchParams.set('shader', nextShader)
    url.searchParams.set('tone', nextTone)
    history.replaceState(history.state, '', url)
  }

  return <section className="shader-lab" data-tone={tone} data-shader={shader} aria-label="Shader previews">
    <div className="shader-lab-stage">
      <div className="shader-lab-atmosphere" aria-hidden="true">
        {webGL && <ShaderBackground key={shader} {...shaderProps(shader, tone)} className="shader-lab-gl"/>}
      </div>
      <div className="shader-lab-content">
        {children ?? <h1>What we watch</h1>}
      </div>
    </div>
    <div className="shader-lab-controls">
      <label className="shader-lab-select">
        <span>Background</span>
        <select value={shader} onChange={event => {
          const option = shaders.find(item => item.id === event.target.value)
          if (option) select(option.id, tone)
        }}>
          {shaders.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <fieldset className="shader-lab-tones">
        <legend>Tone</legend>
        {(['light', 'dark'] as const).map(item =>
          <label key={item}>
            <input type="radio" name="shader-tone" checked={tone === item} onChange={() => { select(shader, item); }}/>
            <span>{item === 'light' ? 'Light' : 'Dark'}</span>
          </label>
        )}
      </fieldset>
    </div>
  </section>
}
