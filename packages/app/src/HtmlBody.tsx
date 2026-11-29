import { createMemo, createSignal, Show } from "solid-js"

// Renders untrusted email HTML inside a fully sandboxed iframe: no scripts, no forms,
// no same-origin access — even a malicious message cannot execute in the app origin.
// allow-popups lets links open in a new tab. Remote images are rewritten to inert
// data-remote-src until the user asks to load them (read-receipt privacy).
export function HtmlBody(props: { html: string }) {
  const [images, setImages] = createSignal(false)
  const srcdoc = createMemo(() => {
    const doc = new DOMParser().parseFromString(props.html, "text/html")
    for (const el of doc.querySelectorAll("script,iframe,object,embed,form,input,button")) el.remove()
    for (const el of doc.querySelectorAll("*")) {
      for (const attr of [...el.attributes]) if (attr.name.startsWith("on")) el.removeAttribute(attr.name)
    }
    if (!images()) {
      for (const img of doc.querySelectorAll("img[src^='http']")) {
        img.setAttribute("data-remote-src", img.getAttribute("src") ?? "")
        img.removeAttribute("src")
        img.setAttribute("alt", "[remote image]")
      }
    }
    const hasRemote = doc.querySelector("img[data-remote-src],img[src^='http']") !== null
    const base = `<base target="_blank"><style>body{font-family:inherit;color-scheme:light dark;margin:8px}img{max-width:100%}</style>`
    return { html: `<!doctype html><html><head>${base}</head><body>${doc.body.innerHTML}</body></html>`, hasRemote }
  })
  return (
    <div class="html-body">
      <Show when={!images() && srcdoc().hasRemote}>
        <button class="ghost load-images" data-testid="load-images" onClick={() => setImages(true)}>
          Load remote images
        </button>
      </Show>
      <iframe sandbox="allow-popups" srcdoc={srcdoc().html} class="html-frame" title="Message body" />
    </div>
  )
}
