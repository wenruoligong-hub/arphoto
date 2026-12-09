import './style.css'
import { api, ApiError, pair, savedScene, sceneAsset, upload, type Engine, type Generation, type Job, type Projection, type Scene } from './api'
import { InteractionStateMachine } from './state-machine'
import type { Studio } from './studio'
import { capacity, el, jsonDownload, megabytes, number, paintIcons, seconds, toast } from './ui'

const page = location.pathname === '/marker' ? 'marker' : location.pathname === '/diagnostics' ? 'diagnostics' : location.pathname === '/display' ? 'display' : 'home'
const cardDiagnostic = page === 'diagnostics' && new URLSearchParams(location.search).get('anchor') === 'card'
el(page === 'home' ? 'home' : `${page}-page`).hidden = false
document.body.dataset.page=page
document.querySelector(`.nav nav a[href="${location.pathname}"]`)?.setAttribute('aria-current','page')
paintIcons()

const states = new InteractionStateMachine()
let studio: Studio | undefined
let scenes: Scene[] = []
let maxBytes = 30*1024*1024
let paired = false
let activeJob: Job | undefined
let uploading: AbortController | undefined
let localPhoto: string | undefined
let selection = 0
let refreshTimer: number | undefined
let resultScene: Scene | undefined
let lastScene: string | undefined
let cachedReport: Record<string, unknown> = {}
let serverReport: Record<string, unknown> = {}
let diagTimer: number | undefined
let openVersion = 0
const connection = el('connection')
const pairDialog = el<HTMLDialogElement>('pair-dialog')
const input = el<HTMLInputElement>('photo-input')
const dropzone = el('dropzone')
const library = el('library')

const engineSelect = el<HTMLSelectElement>('engine')
const projectionSelect = el<HTMLSelectElement>('projection')
const profileSelect = el<HTMLSelectElement>('profile')
const budgetSelect = el<HTMLSelectElement>('point-budget')
const fovSelect = el<HTMLSelectElement>('generation-fov')
const remoteConsent = el<HTMLInputElement>('remote-consent')
const projectionLabels: Record<Projection, string> = {
  perspective: '普通透视', wide: '广角', panorama: '360° 全景（2:1）',
}
let engines: Engine[] = []

function updateGeneration() {
  const engine = engines.find(item => item.id === engineSelect.value)
  const projections: Projection[] = engine?.projections ?? ['perspective']
  const previous = projectionSelect.value as Projection
  projectionSelect.replaceChildren(...projections.map(id => new Option(projectionLabels[id], id)))
  if (projections.includes(previous)) projectionSelect.value = previous
  el('projection-label').hidden = projections.length < 2
  el('profile-label').hidden = engineSelect.value !== 'sharp'
  // Marble and multi-view estimate the camera themselves; the server rejects an angle for them.
  el('fov-label').hidden = engineSelect.value === 'marble' || engineSelect.value === 'multiview' || projectionSelect.value === 'panorama'
  el('remote-consent-label').hidden = !engine?.remote
  el('generation-info').textContent = engine?.remote
    ? `Mac 会把所选照片发送至 ${engine.label} 推理服务。`
    : '照片上传到已配对的 Mac，由 Apple SHARP 在本机重建。'
}

engineSelect.addEventListener('change', () => {
  remoteConsent.checked = false
  updateGeneration()
})
projectionSelect.addEventListener('change', updateGeneration)
profileSelect.addEventListener('change', () => {
  if (profileSelect.value === 'patch' && Number(budgetSelect.value) <= 1_000_000) budgetSelect.value = '2000000'
})
budgetSelect.addEventListener('change', () => {
  if (profileSelect.value === 'patch' && !budgetSelect.value) budgetSelect.value = '2000000'
})

function showEngines(options: Engine[]) {
  engines = options
  const previous = engineSelect.value
  engineSelect.replaceChildren(...engines.map(item => {
    const choice = new Option(item.available ? item.label : `${item.label} · ${item.reason ?? '不可用'}`, item.id)
    choice.disabled = !item.available
    return choice
  }))
  const preferred = engines.find(item => item.id === previous && item.available)
  engineSelect.value = preferred?.id ?? 'sharp'
  updateGeneration()
}

function connectionState(value: 'online'|'needs-pair'|'offline', title: string) {
  connection.dataset.linkState = value
  el('connection-text').textContent = title
  connection.setAttribute('aria-label', title)
}

async function connect(code?: string) {
  try {
    try {
      await api('health')
    } catch {
      connectionState('offline','Mac 服务不可用')
      if (page === 'display') el('display-status').textContent='Mac 服务不可用，请检查局域网连接。'
      return false
    }
    if (code) {
      await pair(code)
      if (pairDialog.open) pairDialog.close()
    }
    const info = await api<{ max_upload_bytes: number; engines: Engine[] }>('capabilities')
    maxBytes = info.max_upload_bytes
    if (info.engines?.length) showEngines(info.engines)
    el('upload-formats').textContent = `JPG · PNG · WebP · HEIC/HEIF　/　最多 ${Math.round(maxBytes/1024/1024)} MB`
    paired = true
    connectionState('online','已连接 Mac')
    await refreshLibrary()
    if (page === 'display') {
      const id=new URLSearchParams(location.search).get('scene')
      const scene=id ? scenes.find(item=>item.id===id) : scenes.find(item=>item.demo)
      if (scene) {
        const { showPhotoDisplay }=await import('./photo-display')
        await showPhotoDisplay(scene)
      } else {
        el('display-pair').hidden=true
        el('display-status').textContent='场景不可用。请返回场景库打开要展示的照片。'
      }
      return true
    }
    const pending = await api<Job[]>('jobs')
    const userJob = pending.find(job => !job.demo)
    if (userJob && !activeJob && !uploading && page === 'home') {
      activeJob = userJob
      states.to('GENERATING')
      showJob(userJob)
      void watchJob(userJob.id, selection)
    }
    serverReport = await api<Record<string, unknown>>('diagnostics').catch(() => ({}))
    return true
  } catch (error) {
    paired = false
    connectionState('needs-pair','连接 Mac')
    if (page === 'display') {
      el('display-status').textContent='连接 Mac 后打开这张照片。'
      el('display-pair').hidden=false
    }
    if (code) throw error
    return false
  }
}

function showPair(message?: string) {
  el('pair-error').textContent = message ?? ''
  if (!pairDialog.open) pairDialog.showModal()
}

async function refreshLibrary() {
  try {
    scenes = await api<Scene[]>('scenes')
    renderLibrary()
    return scenes
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      paired = false
      connectionState('needs-pair','连接 Mac')
    }
    throw error
  }
}

function renderLibrary() {
  const own = scenes.filter(scene => !scene.demo)
  library.replaceChildren()
  el('scene-count').textContent = own.length ? `${own.length} 个场景` : ''
  if (!own.length) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = paired ? '生成的空间照片会出现在这里。' : '连接 Mac 后可查看你的空间照片。'
    library.append(empty)
    return
  }
  for (const scene of own) {
    const button = document.createElement('button')
    button.className = 'scene-card'
    button.type = 'button'
    const img = new Image(72,64)
    img.loading = 'lazy'
    img.src = scene.assets['thumbnail.webp']
    img.alt = ''
    const content = document.createElement('span')
    const title = document.createElement('strong')
    title.textContent = scene.title
    const info = document.createElement('small')
    const asset = sceneAsset(scene, 'detail')
    const engine = scene.generation?.engine
    const model = engines.find(model => model.id === engine)?.label ?? (engine === 'multiview' ? '多视角场景' : 'Apple SHARP')
    info.textContent = `${lastScene === scene.id ? '上次打开 · ' : ''}${model} · ${asset.label} · ${megabytes(asset.bytes)}`
    content.append(title,info)
    button.append(img,content)
    button.addEventListener('click', () => { void open(scene) })
    library.append(button)
  }
}

const jobLabel: Record<string, string> = {
  queued: '等待 Mac 开始重建',
  preprocessing: '正在校正照片方向和色彩',
  loading: '正在加载 Apple SHARP 权重',
  inference: '正在推理三维高斯场景',
  exporting: '正在导出原始 PLY',
  optimizing: '正在生成手机端模型和缩略图',
  completed: '三维重建已完成',
  cancelled: '任务已取消',
  failed: '重建未完成',
}
function showJob(job: Job) {
  const running = !['completed','failed','cancelled'].includes(job.stage)
  el('generation').hidden = false
  el('upload-progress').hidden = true
  el('job-cancel').hidden = !running
  el('job-open').hidden = job.stage !== 'completed' || !resultScene
  el('job-title').textContent = job.title
  let info = ''
  if (resultScene && job.id === resultScene.id && job.stage === 'completed') {
    const asset = sceneAsset(resultScene, 'detail')
    const { effective_gaussians, target_gaussians, gaussians, total_seconds } = resultScene.metadata
    const counts = effective_gaussians === undefined ? `${number.format(asset.splats)} 高斯`
      : `${number.format(effective_gaussians)} 有效 / ${number.format(gaussians)} 输出高斯`
    const target = target_gaussians ? ` · 上限 ${number.format(target_gaussians)}` : ''
    info = `${job.cached ? '命中缓存 · ' : ''}${asset.label} · ${megabytes(asset.bytes)} · ${seconds(total_seconds)} · ${counts}${target}`
  }
  el('job-stage').textContent = [jobLabel[job.stage] || job.stage, job.error || info || job.device?.toUpperCase()].filter(Boolean).join(' · ')
}

async function watchJob(id: string, captured: number, immediate?: Job) {
  clearTimeout(refreshTimer)
  if (captured !== selection) return
  try {
    const job = immediate ?? await api<Job>(`jobs/${id}`)
    if (captured !== selection) return
    if (activeJob?.cached) job.cached = true
    activeJob = job
    if (job.stage === 'completed') {
      resultScene = await api<Scene>(`scenes/${id}`)
      if (captured !== selection) return
      const image = el<HTMLImageElement>('job-photo')
      image.src = resultScene.assets['photo.jpg']
      image.hidden = false
      if (el('studio').hidden) states.to('SCENE_READY')
      await refreshLibrary()
    } else if (job.stage === 'cancelled' || job.stage === 'failed') {
      if (el('studio').hidden) states.to(scenes.length ? 'SCENE_READY' : 'IDLE')
    } else {
      refreshTimer = window.setTimeout(() => { void watchJob(id,captured) }, 750)
    }
    showJob(job)
  } catch (error) {
    if (captured !== selection) return
    el('job-stage').textContent = `${(error as Error).message} 正在重新连接…`
    refreshTimer = window.setTimeout(() => { void watchJob(id,captured) }, 2400)
  }
}

async function choose(file: File) {
  if (!paired) { showPair(); return }
  const engine = engines.find(item => item.id === engineSelect.value)
  if (file.size > maxBytes) { toast(`每张照片最多 ${Math.round(maxBytes/1024/1024)} MB。`); return }
  if (engine && !engine.available) { toast(engine.reason ?? '此模型尚不可用。'); return }
  if (engine?.remote && !remoteConsent.checked) { toast('请先确认远程推理授权。'); return }
  const generation: Generation = {
    engine: engine?.id ?? 'sharp', projection: (projectionSelect.value || 'perspective') as Projection,
    profile: engineSelect.value === 'sharp' && profileSelect.value === 'patch' ? 'patch' : 'native',
    budget: budgetSelect.value ? Number(budgetSelect.value) : undefined,
    fov: !el('fov-label').hidden && fovSelect.value ? Number(fovSelect.value) : undefined,
    remote_consent: !!engine?.remote && remoteConsent.checked,
  }
  if (engine?.remote) remoteConsent.checked = false
  const version = ++selection
  clearTimeout(refreshTimer)
  uploading?.abort()
  resultScene = activeJob = undefined
  states.to('PHOTO_SELECTED')
  if (localPhoto) URL.revokeObjectURL(localPhoto)
  localPhoto = URL.createObjectURL(file)
  const image = el<HTMLImageElement>('job-photo')
  image.onerror = () => { image.hidden = true }
  image.src = localPhoto
  image.hidden = false
  el('generation').hidden = false
  el('job-open').hidden = true
  el('job-cancel').hidden = false
  el('job-title').textContent = file.name
  const progress = el<HTMLProgressElement>('upload-progress')
  progress.hidden = false
  progress.removeAttribute('value')
  const stage = el('job-stage')
  stage.textContent = '正在上传照片'
  uploading = new AbortController()
  try {
    const job = await upload(file, percent => {
      if (version !== selection) return
      if (percent !== undefined) progress.value = percent
      stage.textContent = percent === undefined ? '正在上传照片' :
        percent >= 100 ? '上传完成，正在校验照片' : `正在上传照片 · ${percent}%`
    }, uploading.signal, generation)
    if (version !== selection) return
    activeJob = job
    states.to('GENERATING')
    await watchJob(job.id,version,job)
  } catch (error) {
    if (version !== selection) return
    states.to(scenes.length ? 'SCENE_READY' : 'IDLE')
    stage.textContent = (error as Error).message
    progress.hidden = el('job-cancel').hidden = true
  } finally {
    if (version === selection) uploading = undefined
  }
}

async function open(scene: Scene, diagnostic = false) {
  const version = ++openVersion
  try {
    if (!studio) {
      const { Studio } = await import('./studio')
      if (version !== openVersion) return
      studio ??= new Studio(states, report => {
        cachedReport = report as Record<string, unknown>
        if (page === 'diagnostics') renderDiagnostics()
      }, exportReport)
    }
    await studio.open(scene, diagnostic, diagnostic && cardDiagnostic)
    if (version !== openVersion) return
    lastScene = scene.id
    void savedScene(scene.id)
    renderLibrary()
    if (diagnostic) {
      studio.openDebug()
      toast('轻点「开启 AR」授予相机权限并开始联调。')
    }
  } catch (error) {
    toast(`无法打开场景。 ${(error as Error).message}`)
  }
}

async function example(diagnostic = false) {
  if (!paired) { showPair(); return }
  const demo = scenes.find(item => item.demo) ?? (await refreshLibrary()).find(item => item.demo)
  if (!demo) { toast('Mac 正在生成内置示例，稍后再试。'); return }
  await open(demo,diagnostic)
}

function report() {
  const active = studio && !el('studio').hidden
  return {
    generatedAt: new Date().toISOString(), page, device: capacity(),
    server: serverReport,
    ...(active ? studio?.snapshot() : cachedReport),
    localInteractionHistory: states.history,
  }
}
Object.defineProperty(window, 'spatialDiagnostics', { value: report, configurable: false })
function exportReport() { jsonDownload(report()) }

let quickWebGL: boolean | undefined
function renderDiagnostics() {
  if (quickWebGL === undefined && !studio) {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('webgl2')
    quickWebGL = !!context
    context?.getExtension('WEBGL_lose_context')?.loseContext()
  }
  const current = report() as ReturnType<typeof report> & {
    camera?: { active: boolean; last: string }; webgl?: string;
    rendering?: { firstFrame: boolean; shaderError: boolean; sampledNonTransparent: boolean };
    hand?: { status: string; maxLandmarks: number }; tracking?: { frames: number };
    endurance?: { elapsed?: number; interrupted?: string }
  }
  const checks = [
    ['安全上下文', current.device.secure ? 'HTTPS 已就绪' : '需要受信任的 HTTPS'],
    ['后置摄像头', current.camera?.active ? '已获取画面' : current.camera?.last ?? '等待授权'],
    ['WebGL 2', current.webgl || (quickWebGL ? '可用' : '不可用')],
    ['WASM', current.hand?.status === 'ready' ? '已执行 MediaPipe WASM' : current.device.wasm ? 'API 可用，等待模型初始化' : '不可用'],
    ['MediaPipe 手势', current.hand?.status === 'ready' ? '模型已初始化' : current.hand?.status === 'failed' ? '初始化失败' : '等待联调'],
    ['手部关键点', current.hand?.maxLandmarks ? `已检测 ${current.hand.maxLandmarks} 点` : '等待手部入镜'],
    [cardDiagnostic ? '定位卡跟踪' : '照片跟踪', current.tracking?.frames ? `已接受 ${current.tracking.frames} 帧` : '等待参考画面入镜'],
    ['高斯渲染', current.rendering?.sampledNonTransparent ? '已检测渲染像素' : current.rendering?.firstFrame ? '已提交绘制' : '等待载入场景'],
    ['粒子 Shader', current.rendering?.shaderError ? '检测到编译异常' : current.rendering?.firstFrame ? '已绘制高斯修改器' : '等待绘制'],
    ['10 分钟稳定性', current.endurance?.interrupted || (current.endurance?.elapsed ? `${current.endurance.elapsed} 秒` : '待测试')],
  ]
  const list = el('diag-checks')
  const signature = JSON.stringify(checks)
  if (list.dataset.last === signature) return
  list.dataset.last = signature
  list.replaceChildren(...checks.map(([name,value]) => {
    const row = document.createElement('div'), label = document.createElement('dt'), text = document.createElement('dd')
    label.textContent = name
    text.textContent = value
    row.append(label,text)
    return row
  }))
}

el('display-pair').addEventListener('click',()=>showPair())
el('print-marker').addEventListener('click', () => window.print())
el('connection').addEventListener('click', () => { if (!paired) showPair(); else toast('已与局域网内的 Mac 配对。') })
el('pair-cancel').addEventListener('click', () => pairDialog.close())
el<HTMLFormElement>('pair-form').addEventListener('submit', event => {
  event.preventDefault()
  const code = el<HTMLInputElement>('pair-code')
  void connect(code.value.trim()).then(ok => {
    if (!ok) el('pair-error').textContent = 'Mac 服务当前无法连接。'
    else code.value = ''
  },error => { el('pair-error').textContent = (error as Error).message })
})
dropzone.addEventListener('click', event => { if (!paired) { event.preventDefault(); showPair() } })
dropzone.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  if (paired) input.click()
  else showPair()
})
dropzone.addEventListener('dragover', event => { event.preventDefault(); dropzone.classList.add('dragging') })
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragging'))
dropzone.addEventListener('drop', event => {
  event.preventDefault()
  dropzone.classList.remove('dragging')
  const files = event.dataTransfer?.files
  if (files && files.length > 1) { toast('请一次拖入一张照片。'); return }
  const file = files?.[0]
  if (file) void choose(file)
})
input.addEventListener('change', () => {
  const file = input.files?.[0]
  input.value = ''
  if (file) void choose(file)
})
el('job-cancel').addEventListener('click', () => {
  if (uploading && !activeJob) { uploading.abort(); return }
  const job = activeJob
  if (job) void api<Job>(`jobs/${job.id}`, { method: 'DELETE' }).then(
    reply => watchJob(reply.id,selection,reply),error => toast((error as Error).message),
  )
})
el('job-open').addEventListener('click', () => { if (resultScene) void open(resultScene) })
el('open-demo').addEventListener('click', () => { void example().catch(error => toast((error as Error).message)) })
el('diag-test').addEventListener('click', () => { void example(true).catch(error => toast((error as Error).message)) })
el('diag-export').addEventListener('click', exportReport)
if (page === 'diagnostics') { renderDiagnostics(); diagTimer = window.setInterval(renderDiagnostics, 850) }
window.addEventListener('pagehide', () => {
  clearInterval(diagTimer)
  if (localPhoto) URL.revokeObjectURL(localPhoto)
})

renderLibrary()
void savedScene().then(value => { lastScene = value; renderLibrary() })
const pairingCode = new URLSearchParams(location.hash.slice(1)).get('pair')
if (pairingCode) history.replaceState(null,'',location.pathname+location.search)
void connect(pairingCode ?? undefined).catch(error => showPair((error as Error).message))
