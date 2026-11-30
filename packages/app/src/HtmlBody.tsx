import { createMemo, createSignal, Show } from "solid-js"

// Renders untrusted email HTML inside a scriptless sandboxed iframe: scripts, forms
// and frames are stripped declaratively, and <meta>/<link> tags are removed so the
// document cannot refresh itself or pull remote stylesheets. allow-same-origin is
// present only so the parent can auto-size the frame — with no allow-scripts the
// document can never execute anything, so same-origin access is inert markup only.
// Remote images (including CSS url() tracking pixels) are inert until the user asks
// to load them.
const INERT_TAGS = "script,iframe,object,embed,form,input,button,meta,link"

function neutralizeCssUrls(css: string) {
  return css.replace(/url\s*\(/gi, "x-url(").replace(/@import\b/gi, "x-import")
}

export function HtmlBody(props: { html: string }) {
  const [images, setImages] = createSignal(false)
  let frame: HTMLIFrameElement | undefined
  const srcdoc = createMemo(() => {
    const doc = new DOMParser().parseFromString(props.html, "text/html")
    for (const el of doc.querySelectorAll(INERT_TAGS)) el.remove()
    for (const el of doc.querySelectorAll("*")) {
      for (const attr of [...el.attributes]) if (attr.name.startsWith("on")) el.removeAttribute(attr.name)
    }
    let blocked = false
    if (!images()) {
      for (const img of doc.querySelectorAll("img")) {
        const remote = img.getAttribute("src")?.startsWith("http") || img.getAttribute("srcset") || img.getAttribute("data-src")?.startsWith("http")
        if (!remote) continue
        blocked = true
        const placeholder = doc.createElement("span")
        placeholder.textContent = "▧"
        placeholder.setAttribute("style", "color:#9aa;padding:0 2px;font-size:12px")
        placeholder.setAttribute("title", "Remote image blocked")
        img.replaceWith(placeholder)
      }
      for (const source of doc.querySelectorAll("source[srcset], source[src]")) {
        if (source.getAttribute("srcset") || source.getAttribute("src")) blocked = true
        source.removeAttribute("srcset")
        source.removeAttribute("src")
      }
      // CSS can fetch remote resources too (backgrounds, fonts, tracking pixels).
      for (const el of doc.querySelectorAll("[style]")) {
        const style = el.getAttribute("style") ?? ""
        if (/url\s*\(|@import/i.test(style)) {
          blocked = true
          el.setAttribute("style", neutralizeCssUrls(style))
        }
      }
      for (const style of doc.querySelectorAll("style")) {
        if (/url\s*\(|@import/i.test(style.textContent ?? "")) {
          blocked = true
          style.textContent = neutralizeCssUrls(style.textContent ?? "")
        }
      }
    }
    const hasRemote = blocked
    const base = `<base target="_blank"><style>body{font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;color:#1a1a1a;margin:12px 14px;line-height:1.5}img{max-width:100%}a{color:#3b5bdb}</style>`
    return { html: `<!doctype html><html><head>${base}</head><body>${doc.body.innerHTML}</body></html>`, hasRemote }
  })
  const resize = () => {
    try {
      const inner = frame?.contentDocument
      if (!inner || !frame) return
      const height = Math.max(inner.documentElement.scrollHeight, inner.body?.scrollHeight ?? 0)
      if (height > 0) frame.style.height = `${Math.min(height + 8, 30000)}px`
    } catch {
      // Defensive: if the frame is ever cross-origin, keep the default height.
    }
  }
  return (
    <div class="html-body">
      <Show when={!images() && srcdoc().hasRemote}>
        <button class="load-images" data-testid="load-images" onClick={() => setImages(true)}>
          Load remote images
        </button>
      </Show>
      <iframe ref={frame} sandbox="allow-popups allow-same-origin" srcdoc={srcdoc().html} class="html-frame" title="Message body" onLoad={resize} />
    </div>
  )
}
