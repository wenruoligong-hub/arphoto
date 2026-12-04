export type Job = {
  id: string; title: string; created: string; updated: string; stage: string;
  error?: string; device?: string; demo: boolean; cached?: boolean
}
export type Metadata = {
  image_size: [number, number]; focal_px: number;
  bounds: [[number,number,number], [number,number,number]];
  display_bounds: [[number,number,number], [number,number,number]];
  center: [number,number,number]; mobile_gaussians: number; gaussians: number;
  original_bytes: number; mobile_bytes: number; detail_gaussians?: number; detail_bytes?: number; total_seconds: number;
  roam_gaussians?: number; roam_bytes?: number;
  inference_seconds: number; device: string
}
export type Scene = Job & {
  assets: Record<'photo.jpg'|'thumbnail.webp'|'original.ply'|'mobile.compressed.ply'|'metadata.json', string>
    & { 'detail.compressed.ply'?: string; 'roam-v1.compressed.ply'?: string }
  metadata: Metadata
}

export type SceneAsset = 'detail' | 'mobile' | 'original'

export function sceneAsset(scene: Scene, asset: SceneAsset) {
  const { metadata, assets } = scene
  if (asset === 'original') {
    return { kind: 'original' as const, label: '原始 PLY', url: assets['original.ply'],
      splats: metadata.gaussians, bytes: metadata.original_bytes }
  }
  if (asset === 'detail' && assets['detail.compressed.ply'] && metadata.detail_gaussians && metadata.detail_bytes) {
    return { kind: 'detail' as const, label: '高清', url: assets['detail.compressed.ply'],
      splats: metadata.detail_gaussians, bytes: metadata.detail_bytes }
  }
  return { kind: 'mobile' as const, label: '移动版', url: assets['mobile.compressed.ply'],
    splats: metadata.mobile_gaussians, bytes: metadata.mobile_bytes }
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export async function api<T>(route: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api/${route}`, { cache: 'no-store', ...options })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new ApiError(response.status, typeof body.detail === 'string' ? body.detail : `请求失败（${response.status}）`)
  }
  return (response.status !== 204 ? await response.json() : undefined) as T
}

export const pair = (code: string) => api('session', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
})

export function upload(photo: File, progress: (percent: number | undefined) => void, signal: AbortSignal): Promise<Job> {
  return new Promise((resolve,reject) => {
    const form = new FormData()
    form.append('photo', photo)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/jobs')
    xhr.timeout = 180_000
    const abort = () => xhr.abort()
    signal.addEventListener('abort', abort, { once: true })
    xhr.upload.onprogress = event => progress(event.lengthComputable ? Math.round(event.loaded/event.total*100) : undefined)
    xhr.onload = () => {
      let response
      try { response = JSON.parse(xhr.responseText) } catch { /* Handle empty error responses. */ }
      if (xhr.status >= 200 && xhr.status < 300 && response) resolve(response as Job)
      else reject(new ApiError(xhr.status, typeof response?.detail === 'string' ? response.detail : '照片上传失败。'))
    }
    xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'))
    xhr.onerror = xhr.ontimeout = () => reject(new ApiError(xhr.status, '网络连接中断，请检查 Mac 服务后重试。'))
    xhr.onloadend = () => signal.removeEventListener('abort', abort)
    xhr.send(form)
  })
}

const db = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('spatial-photo-preferences', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('settings')
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

export async function savedScene(id?: string) {
  if (!globalThis.indexedDB) return
  try {
    const database = await db()
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        const transaction = database.transaction('settings', id ? 'readwrite' : 'readonly')
        const store = transaction.objectStore('settings')
        const request = id ? store.put(id, 'lastScene') : store.get('lastScene')
        transaction.oncomplete = () => resolve(id ?? request.result)
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
      })
    } finally {
      database.close()
    }
  } catch {
    // The Mac library remains available with browser storage disabled.
  }
}
