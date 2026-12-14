type UploadResult = {
  url: string
  asset?: { id?: string; resourceId?: string }
}
declare global {
  interface Window {
    BenDoAccountId?: string
    ManagedMediaUpload: {
      progressText(event: unknown): string
      upload(file: File, options: {
        target: string
        signal?: AbortSignal
        onProgress(event: unknown): void
      }): Promise<UploadResult>
    }
  }
}

export async function uploadMedia(file: File, target: "asset" | "image" | "media", signal?: AbortSignal, progress?: (text: string) => void) {
  const modulePath = "/managed-media-upload.js"
  await import(/* @vite-ignore */ modulePath)
  const api = window.ManagedMediaUpload
  try {
    return await api.upload(file, { target, signal, onProgress: event => progress?.(api.progressText(event)) })
  } catch (error) {
    if (signal?.aborted) throw new Error("已取消导入。")
    throw error
  }
}
