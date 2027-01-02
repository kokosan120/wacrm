import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined

export function createClient() {
  if (browserClient) return browserClient

  // Fall back to a non-routable placeholder when the public Supabase
  // config is absent (e.g. a CI / preview build without build
  // variables): createBrowserClient throws on a missing URL/key, which
  // used to fail static prerendering of the auth pages and take the
  // whole build down. With real config present this never triggers;
  // without it, auth calls simply fail to connect instead of crashing
  // page render.
  browserClient = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.invalid',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key'
  )

  return browserClient
}
