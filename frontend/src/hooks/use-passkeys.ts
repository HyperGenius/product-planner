"use client"

import { useSyncExternalStore } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { fetchDeviceStatus, getStoredDeviceId } from "@/lib/device-auth-client"
import { isPasskeySupported } from "@/lib/passkey"
import { createClient } from "@/utils/supabase/client"

const PASSKEYS_QUERY_KEY = ["passkeys"]

const subscribeNothing = () => () => {}

/** このブラウザでパスキーを使えるか。サーバー側の描画では false にして、表示のずれを防ぐ */
export function usePasskeySupported(): boolean {
  return useSyncExternalStore(subscribeNothing, isPasskeySupported, () => false)
}

/** この端末が信頼済みの共有端末か（ログイン中のブラウザに保存された device_id で調べる） */
export function useIsSharedDevice() {
  return useQuery({
    queryKey: ["is-shared-device"],
    queryFn: async () => {
      const deviceId = getStoredDeviceId()
      if (!deviceId) return false
      return (await fetchDeviceStatus(deviceId)).trusted
    },
  })
}

/** 自分のパスキーの一覧 */
export function usePasskeys() {
  return useQuery({
    queryKey: PASSKEYS_QUERY_KEY,
    queryFn: async () => {
      const { data, error } = await createClient().auth.passkey.list()
      if (error) throw error
      return data
    },
  })
}

/** 使用中の端末にパスキーを作って登録する */
export function useRegisterPasskey() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async () => {
      const { error } = await createClient().auth.registerPasskey()
      if (error) throw error
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PASSKEYS_QUERY_KEY }),
  })
}

export function useDeletePasskey() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (passkeyId: string) => {
      const { error } = await createClient().auth.passkey.delete({ passkeyId })
      if (error) throw error
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PASSKEYS_QUERY_KEY }),
  })
}
