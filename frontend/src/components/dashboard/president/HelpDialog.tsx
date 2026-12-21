"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

/** 社長ダッシュボードの「見方」。カードに書かない定義・判定条件をここにまとめる（Issue #803） */
export function PresidentHelpDialog() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" className="min-h-11" onClick={() => setOpen(true)}>
        見方
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>このページの見方</DialogTitle>
          </DialogHeader>
          <dl className="space-y-3 text-sm leading-relaxed">
            <div>
              <dt className="font-bold">承認依頼</dt>
              <dd>
                シミュレーション済みで、承認を待つ注文です。「納期に間に合わない」の件数は、そのうちシミュ納期が顧客の希望納期を超えるものです。
              </dd>
            </div>
            <div>
              <dt className="font-bold">納期に間に合わない注文</dt>
              <dd>
                工程が納期までに終わらない見込みの注文です。承認待ちはシミュ納期、承認済みは確定納期が希望納期を超えるもの、進捗遅れは日報の実績で計画の終了日時を過ぎても終わっていない工程があるものです。
                「顧客と調整中」「確認済み」にした注文は件数から外れ、「対応中・対応済み」に移ります。
              </dd>
            </div>
            <div>
              <dt className="font-bold">送品の未消し込み</dt>
              <dd>
                送品済みにする注文の件数です。サイドバーの件数と同じです。右の一覧には納期の早い順に5件を出します。
              </dd>
            </div>
          </dl>
        </DialogContent>
      </Dialog>
    </>
  )
}
