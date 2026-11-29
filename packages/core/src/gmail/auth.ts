import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Loopback OAuth (RFC 8252): the user's browser completes Google consent on a random
// 127.0.0.1 port and the code never leaves the machine. Tokens live in ~/.inbox with
// owner-only permissions, same as the mailbox itself.
export type GmailTokens = { access_token: string; refresh_token: string; expires_at: number; email?: string }

const SCOPES = "https://www.googleapis.com/auth/gmail.modify"

export function tokenPath(home: string) {
  return join(home, "gmail-auth.json")
}

export function loadTokens(home: string): GmailTokens | null {
  if (!existsSync(tokenPath(home))) return null
  try {
    return JSON.parse(readFileSync(tokenPath(home), "utf8")) as GmailTokens
  } catch {
    return null
  }
}

export function saveTokens(home: string, tokens: GmailTokens) {
  mkdirSync(home, { recursive: true })
  writeFileSync(tokenPath(home), JSON.stringify(tokens, null, 2), { mode: 0o600 })
}

export async function refreshTokens(home: string, tokens: GmailTokens, clientId: string, clientSecret: string): Promise<GmailTokens> {
  if (Date.now() < tokens.expires_at - 60_000) return tokens
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokens.refresh_token,
      grant_type: "refresh_token",
    }),
  })
  if (!response.ok) throw new Error(`token refresh failed: ${response.status}`)
  const data = (await response.json()) as { access_token: string; expires_in: number }
  const next = { ...tokens, access_token: data.access_token, expires_at: Date.now() + data.expires_in * 1000 }
  saveTokens(home, next)
  return next
}

export async function runOAuthFlow(home: string, clientId: string, clientSecret: string): Promise<GmailTokens> {
  const { serve } = await import("bun")
  // PKCE + state even on loopback: the callback listener is unauthenticated, so the
  // code must be bound to this consent request or anyone who can reach the port first
  // could complete the flow with their own authorization code.
  const state = crypto.randomUUID()
  const verifier = crypto.randomUUID() + crypto.randomUUID()
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url")
  let redirectUri = "http://127.0.0.1"
  const codePromise = new Promise<string>((resolve, reject) => {
    const server = serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url)
        const code = url.searchParams.get("code")
        const error = url.searchParams.get("error")
        queueMicrotask(() => server.stop())
        if (error) {
          reject(new Error(`oauth error: ${error}`))
          return new Response("Authorization failed — you can close this tab.")
        }
        if (!code) return new Response("Waiting for redirect…", { status: 400 })
        if (url.searchParams.get("state") !== state) {
          reject(new Error("oauth state mismatch — not completing this flow"))
          return new Response("State mismatch — authorization rejected.", { status: 400 })
        }
        resolve(code)
        return new Response("Inbox is connected — you can close this tab and return to the terminal.")
      },
    })
    redirectUri = `http://127.0.0.1:${server.port}`
    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth")
    authUrl.searchParams.set("client_id", clientId)
    authUrl.searchParams.set("redirect_uri", redirectUri)
    authUrl.searchParams.set("response_type", "code")
    authUrl.searchParams.set("scope", SCOPES)
    authUrl.searchParams.set("access_type", "offline")
    authUrl.searchParams.set("prompt", "consent")
    authUrl.searchParams.set("state", state)
    authUrl.searchParams.set("code_challenge", challenge)
    authUrl.searchParams.set("code_challenge_method", "S256")
    console.log(`\nOpen this URL in your browser to connect Gmail:\n\n  ${authUrl}\n`)
    import("node:child_process").then(({ exec }) => exec(`open "${authUrl}" 2>/dev/null || xdg-open "${authUrl}" 2>/dev/null`)).catch(() => {})
  })
  const code = await codePromise
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    }),
  })
  if (!tokenResponse.ok) throw new Error(`code exchange failed: ${tokenResponse.status} ${await tokenResponse.text()}`)
  const data = (await tokenResponse.json()) as { access_token: string; refresh_token: string; expires_in: number }
  if (!data.refresh_token) throw new Error("no refresh token — revoke app access in Google settings and try again")
  // Fetch the address once so restarts never need a live network for the profile.
  let email: string | undefined
  try {
    const profile = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { authorization: `Bearer ${data.access_token}` } })
    if (profile.ok) email = ((await profile.json()) as { emailAddress: string }).emailAddress
  } catch {}
  const tokens: GmailTokens = { access_token: data.access_token, refresh_token: data.refresh_token, expires_at: Date.now() + data.expires_in * 1000, ...(email ? { email } : {}) }
  saveTokens(home, tokens)
  return tokens
}
