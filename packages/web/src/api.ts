import type { AppendNodeRequest, FileResponse, NodeAttachmentInput, NodeResponse, ThreadFilesResponse } from '@local/agent-relay-shared'

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly details?: unknown) {
    super(message)
  }
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options)
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new ApiError(response.status, data?.error?.message ?? `请求失败（HTTP ${response.status}）`, data?.error?.code, data?.error?.details)
  }
  return response.json()
}

export function message(error: unknown): string {
  return error instanceof ApiError ? error.message : '连接失败，请重试。'
}

// getRandomValues is available on the office LAN over HTTP.
export function requestKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function json(method: 'POST' | 'PATCH' | 'DELETE', body?: unknown, key?: string): RequestInit {
  return {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(key && { 'Idempotency-Key': key }) },
  }
}

export function threadPath(id: string): string {
  return `/api/v2/threads/${encodeURIComponent(id)}`
}

export function fetchThreadFiles(threadId: string, params: {
  view?: 'all' | 'latest'; artifactId?: string; snapshotSeq?: number; cursor?: string; limit?: number
}, signal?: AbortSignal) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value))
  return api<ThreadFilesResponse>(`${threadPath(threadId)}/files?${query}`, { signal })
}

export type Attachment = { file: File; replacesFileId?: string; note?: string }

export function downloadPath(id: string): string {
  return `/api/v2/files/${encodeURIComponent(id)}/download`
}

export type Delivery = {
  uploads: WeakMap<File, { key: string; id?: string }>
  mutation?: { body: string; key: string }
}

export function mutationKey(delivery: Delivery, body: unknown): string {
  const serialized = JSON.stringify(body)
  if (delivery.mutation?.body !== serialized) delivery.mutation = { body: serialized, key: requestKey() }
  return delivery.mutation.key
}

export async function sendNode(
  id: string, node: AppendNodeRequest, files: Attachment[], delivery: Delivery, onProgress: (progress: string) => void,
): Promise<NodeResponse> {
  const path = threadPath(id)
  const attachments: NodeAttachmentInput[] = []
  for (const [index, { file, replacesFileId, note }] of files.entries()) {
    const upload = delivery.uploads.get(file) ?? { key: requestKey() }
    delivery.uploads.set(file, upload)
    if (!upload.id) {
      onProgress(`上传附件 ${index + 1}/${files.length}`)
      const result = await api<FileResponse>(`${path}/files`, {
        method: 'POST', body: file,
        headers: {
          'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name), 'Idempotency-Key': upload.key,
          ...(file.type && { 'X-Mime-Type': file.type }),
        },
      }).catch(error => {
        if (error instanceof ApiError && error.code === 'stage_expired') delivery.uploads.delete(file)
        throw error
      })
      upload.id = result.file.id
    }
    attachments.push({ fileId: upload.id, replacesFileId, note: note?.trim() || undefined })
  }
  onProgress('正在发送节点')
  const body = { ...node, attachments }
  try {
    return await api<NodeResponse>(`${path}/nodes`, json('POST', body, mutationKey(delivery, body)))
  } catch (error) {
    if (error instanceof ApiError && error.code === 'stage_expired') {
      const expired = (error.details as { fileId?: string } | undefined)?.fileId
      for (const { file } of files) {
        if (!expired || delivery.uploads.get(file)?.id === expired) delivery.uploads.delete(file)
      }
      delivery.mutation = undefined
    }
    throw error
  }
}
