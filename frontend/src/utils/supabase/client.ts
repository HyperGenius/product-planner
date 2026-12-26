/* frontend/src/utils/supabase/client.ts */
import { createBrowserClient } from '@supabase/ssr'

export function createClient() {
    return createBrowserClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
        // パスキーはベータ版の機能で、明示的に有効にしないと使えない（Issue #836）
        { auth: { experimental: { passkey: true } } }
    )
}
