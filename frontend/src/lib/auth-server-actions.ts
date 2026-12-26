/* frontend/src/lib/auth-server-actions.ts */
'use server'

import { createClient } from '@/utils/supabase/server'
import { redirect } from 'next/navigation'

/**
 * ログアウト処理。対象はこの端末だけ（Issue #863）。
 * 既定の `global` は、ほかの端末もログアウトさせるうえ、通信に失敗するとこの端末の Cookie が残る。
 * `local` は通信に失敗しても Cookie を消すので、`error` は記録だけしてログイン画面へ移る。
 */
export async function logout() {
    const supabase = await createClient()
    const { error } = await supabase.auth.signOut({ scope: 'local' })
    if (error) console.error('ログアウトの通信に失敗しました:', error)
    redirect('/login')
}

/**
 * 現在のユーザー情報を取得
 */
export async function getCurrentUser() {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    return user
}
