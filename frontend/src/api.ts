export type Projection = 'perspective' | 'wide' | 'panorama'
export type Generation = {
  engine: string; projection: Projection; profile: 'native' | 'patch';
  budget?: number; fov?: number; remote_consent?: boolean
}
export type Engine = {
  id: string; label: string; remote: boolean; available: boolean; reason?: string; projections: Projection[]
}
export type Job = {
  id: string; title: string; created: string; updated: string; stage: string;
  error?: string; device?: string; demo: boolean; cached?: boolean; generation?: Generation
}
export type Metadata = {
  image_size: [number, number]; focal_px: number;
  bounds: [[number,number,number], [number,number,number]];
  display_bounds: [[number,number,number], [number,number,number]];
  center: [number,number,number]; preview_origin?: [number,number,number]; mobile_gaussians: number; gaussians: number;
  original_bytes: number; mobile_bytes: number; detail_gaussians?: number; detail_bytes?: number; total_seconds: number;
  preview_gaussians?: number; preview_bytes?: number; spz_bytes?: number;
  effective_gaussians?: number; target_gaussians?: number | null;
  /** Deepest camera depth along the photo axis before holes open (scene units); see backend/app/walk.py. */
  walk_depth?: number | null;
  roam_gaussians?: number; roam_bytes?: number; roam_padding?: number; ar_gaussians?: number; ar_bytes?: number;
  /** Present when the support layer is a multi-view scene aligned under this SHARP scene. */
  fusion?: { version: string; multiview_scene: string; support_gaussians: number };
  inference_seconds: number; device: string
  multiview?: { views: number; registered: number; points: number; reprojection_error_px: number; train_steps: number; trained_gaussians: number }
}
export type Scene = Job & {
  assets: Record<'photo.jpg'|'thumbnail.webp'|'original.ply'|'mobile.compressed.ply'|'metadata.json', string>
    & { 'ar.compressed.ply'?: string; 'detail.compressed.ply'?: string; 'roam-v1.compressed.ply'?: string; 'preview.compressed.ply'?: string; 'original.spz'?: string }
  metadata: Metadata
}

export function hasRoomPreview(scene?: Scene) {
  const generation = scene?.generation
  return generation?.projection === 'panorama' || generation?.engine === 'flashworld' || generation?.engine === 'marble'
}

export type SceneAsset = 'detail' | 'mobile' | 'original' | 'preview' | 'spz' | 'ar'

export function sceneAsset(scene: Scene, asset: SceneAsset) {
  const { metadata, assets } = scene
  if (asset === 'ar' && assets['ar.compressed.ply'] && metadata.ar_gaussians && metadata.ar_bytes) {
    return { kind: 'ar' as const, label: 'AR', url: assets['ar.compressed.ply'],
      splats: metadata.ar_gaussians, bytes: metadata.ar_bytes }
  }
  if (asset === 'ar') asset = 'original'
  if (asset === 'spz' && assets['original.spz'] && metadata.spz_bytes) {
    return { kind: 'spz' as const, label: 'SPZ', url: assets['original.spz'],
      splats: metadata.gaussians, bytes: metadata.spz_bytes }
  }
  if (asset === 'preview' && assets['preview.compressed.ply'] && metadata.preview_gaussians && metadata.preview_bytes) {
    return { kind: 'preview' as const, label: '流畅', url: assets['preview.compressed.ply'],
      splats: metadata.preview_gaussians, bytes: metadata.preview_bytes }
  }
  if (asset === 'original' || asset === 'spz') {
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

export function upload(photo: File, progress: (percent: number | undefined) => void, signal: AbortSignal, generation?: Generation): Promise<Job> {
  return new Promise((resolve,reject) => {
    const form = new FormData()
    form.append('photo', photo)
    if (generation) form.append('generation', JSON.stringify(generation))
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
