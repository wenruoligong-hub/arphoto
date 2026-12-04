import type { Scene } from './api'
import { PHOTO_TAG_GAP, PHOTO_TAG_WIDTH } from './photo-geometry'
import { el } from './ui'

let screenLock: WakeLockSentinel | undefined
let requesting = false

async function keepVisible() {
  if (!navigator.wakeLock || document.hidden || screenLock || requesting) return
  requesting=true
  try {
    screenLock=await navigator.wakeLock.request('screen')
    screenLock.addEventListener('release',()=>{ screenLock=undefined },{ once:true })
  } catch {
    // The photo remains usable when the browser declines a screen wake lock.
  } finally {
    requesting=false
  }
}

export async function showPhotoDisplay(scene: Scene) {
  const content=el('display-content')
  const image=el<HTMLImageElement>('display-photo')
  const helper=el<HTMLButtonElement>('display-helper')
  const tag=el('display-tag')
  const status=el('display-status')
  el('display-pair').hidden=true
  image.src=scene.assets['photo.jpg']
  image.alt=scene.title
  try {
    await image.decode()
  } catch {
    status.textContent='照片加载失败。请返回场景库重新打开。'
    return
  }
  tag.style.width=`${PHOTO_TAG_WIDTH*100}%`
  tag.style.marginTop=`${PHOTO_TAG_GAP*100}%`
  const layout=(show: boolean) => {
    tag.hidden=!show
    helper.setAttribute('aria-pressed',String(show))
    helper.textContent=show ? '隐藏辅助标记' : '显示辅助标记'
    content.style.setProperty('--display-ratio',String(image.naturalHeight/image.naturalWidth+
      (show ? PHOTO_TAG_WIDTH+PHOTO_TAG_GAP : 0)))
  }
  helper.onclick=()=> { layout(tag.hidden); void keepVisible() }
  layout(false)
  content.hidden=helper.hidden=false
  status.hidden=true
  document.addEventListener('visibilitychange',keepVisible)
  window.addEventListener('pagehide',()=> { void screenLock?.release().catch(()=>{}) },{ once:true })
  await keepVisible()
}
