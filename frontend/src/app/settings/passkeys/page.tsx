"use client"

import { useState } from "react"
import { format } from "date-fns"
import { Fingerprint, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { PageHelp, PageHelpSection } from "@/components/page-help"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  useDeletePasskey,
  useIsSharedDevice,
  usePasskeys,
  usePasskeySupported,
  useRegisterPasskey,
} from "@/hooks/use-passkeys"
import { isPasskeyCancelled, passkeyErrorMessage } from "@/lib/passkey"

const formatDate = (timestamp: string) => format(new Date(timestamp), "yyyy/MM/dd")

/**
 * 自分のパスキーの設定ページ（Issue #836）
 * URL: /settings/passkeys
 *
 * ロール制限はない。信頼済みの共有端末では登録のボタンを出さない
 * （端末のロックを解除できる人が、登録した本人としてログインできてしまうため）。
 */
export default function PasskeysPage() {
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const isSupported = usePasskeySupported()
  const { data: isSharedDevice } = useIsSharedDevice()
  const { data: passkeys, isLoading, error } = usePasskeys()
  const registerMutation = useRegisterPasskey()
  const deleteMutation = useDeletePasskey()

  // 共有端末かどうかを確かめられない間も出さない
  const canRegister = isSupported && isSharedDevice === false

  const handleRegister = () => {
    registerMutation.mutate(undefined, {
      onSuccess: () => toast.success("登録しました。次から顔認証・指紋認証でログインできます"),
      onError: (err) => {
        if (isPasskeyCancelled(err)) return
        toast.error(passkeyErrorMessage(err, "登録に失敗しました"))
      },
    })
  }

  const handleDelete = () => {
    if (!deletingId) return
    deleteMutation.mutate(deletingId, {
      onSuccess: () => {
        toast.success("削除しました")
        setDeletingId(null)
      },
      onError: () => toast.error("削除に失敗しました"),
    })
  }

  return (
    <div className="max-w-lg space-y-6">
      <div className="flex items-center gap-2">
        <h1 className="text-2xl font-bold">顔・指紋認証</h1>
        <PageHelp title="顔・指紋認証">
          <PageHelpSection title="登録する端末">
            <p>自分だけが使うスマートフォンやPCで登録します。工場の共有端末ではPINを使います。</p>
          </PageHelpSection>
          <PageHelpSection title="保存される場所">
            <p>
              端末の「パスキー」として、iPhoneはiCloudキーチェーン、AndroidはGoogleパスワードマネージャーに保存されます。
              顔や指紋の情報は端末の中だけで使われます。
            </p>
          </PageHelpSection>
          <PageHelpSection title="端末をなくしたとき">
            <p>別の端末でログインし、この画面でなくした端末を削除します。</p>
          </PageHelpSection>
        </PageHelp>
      </div>

      {canRegister && (
        <Button onClick={handleRegister} disabled={registerMutation.isPending} className="h-11 w-full sm:w-auto">
          <Fingerprint className="h-4 w-4" />
          {registerMutation.isPending ? "登録中..." : "この端末を登録する"}
        </Button>
      )}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">登録済みの端末</h2>
        {isLoading && <p className="text-sm text-muted-foreground">読み込み中...</p>}
        {error && <p className="text-sm text-destructive">登録済みの端末を取得できませんでした</p>}
        {passkeys?.length === 0 && <p className="text-sm text-muted-foreground">登録済みの端末はありません</p>}
        {passkeys && passkeys.length > 0 && (
          <ul className="divide-y rounded-md border">
            {passkeys.map((passkey) => {
              const name = passkey.friendly_name || "パスキー"
              return (
                <li key={passkey.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{name}</p>
                    <p className="text-xs text-muted-foreground">
                      登録 {formatDate(passkey.created_at)}
                      {passkey.last_used_at && `・最後のログイン ${formatDate(passkey.last_used_at)}`}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`${name}を削除する`}
                    onClick={() => setDeletingId(passkey.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <AlertDialog open={deletingId !== null} onOpenChange={(open) => !open && setDeletingId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>この端末の登録を削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>次のログインからパスワードが必要になります。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <Button variant="destructive" onClick={handleDelete} disabled={deleteMutation.isPending}>
              {deleteMutation.isPending ? "削除中..." : "削除する"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
