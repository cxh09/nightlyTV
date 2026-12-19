// 抓帧生成封面 JPEG dataURL：video(crossorigin) → seek → canvas → toDataURL
// media 协议已带 ACAO 头，canvas 不会被污染
export function captureFrame(src, seek = 1, width = 480, height = 270, quality = 0.75) {
  return new Promise((resolve) => {
    const v = document.createElement('video')
    v.crossOrigin = 'anonymous'
    v.muted = true
    v.preload = 'metadata'
    let settled = false
    const done = (val) => {
      if (settled) return
      settled = true
      v.removeAttribute('src')
      v.load()
      resolve(val)
    }
    v.onloadedmetadata = () => {
      if (!isFinite(v.duration) || !v.videoWidth) return done(null)
      v.currentTime = Math.min(seek, v.duration * 0.1)
    }
    v.onseeked = () => {
      try {
        const c = document.createElement('canvas')
        c.width = width
        c.height = height
        const ctx = c.getContext('2d')
        // cover 方式居中绘制
        const s = Math.max(width / v.videoWidth, height / v.videoHeight)
        const w = v.videoWidth * s
        const h = v.videoHeight * s
        ctx.drawImage(v, (width - w) / 2, (height - h) / 2, w, h)
        done(c.toDataURL('image/jpeg', quality))
      } catch {
        done(null) // 解码/污染等异常
      }
    }
    v.onerror = () => done(null)
    setTimeout(() => done(null), 10000)
    v.src = src
  })
}
