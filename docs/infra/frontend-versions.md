# フロントエンドのバージョン（Node.js・Next.js・React・TypeScript）

役割・いまの版・上げるときの制約と順番をまとめる。最終確認: 2026-12-26。版を上げる PR でこの表も更新する。

## 役割と関係

| 名前 | 役割 | 上げたときに影響する場所 |
| --- | --- | --- |
| Node.js | Next.js・テスト・ビルドを動かす実行環境 | 手元・CI・Vercel の3か所。ほかの全部の土台 |
| Next.js | 画面とサーバー処理の枠組み。対応する React と Node.js の範囲を決める | 本番の動作・ビルド |
| React | 画面の部品を描画するライブラリ | 本番の動作。Radix・TanStack Query 等の UI ライブラリ |
| TypeScript | 型の間違いを見つける道具。ビルドで取り除かれ、本番では動かない | 手元と CI の型チェックだけ |

上げる順番の制約になるのは Node.js。TypeScript はほかと独立して上げられる。

## いまの版と期限

| 名前 | いま | 最新 | サポート |
| --- | --- | --- | --- |
| Node.js | 24（手元・CI・Vercel、Issue #845） | 26（LTS） | 24 は 2028-04-30、26 は 2029-04-30 まで |
| Next.js | 16.5.3（Issue #844） | 16.5.3 | 16 は Active LTS。17 はまだ出ていない。次のメジャーが出ると Maintenance LTS に移り、初回リリースから2年まで |
| React | 19.3.1（Issue #846） | 19.3.1 | 19 が現行のメジャー |
| TypeScript | 7.1（Issue #842） | 7.1 | 現行のメジャー |

Node.js の版は次の2か所に書く。上げるときは両方と `@types/node` をそろえる。

| 場所 | 読むもの |
| --- | --- |
| `frontend/.nvmrc` | 手元（`frontend/` で `nvm install` / `nvm use`）・CI（`node-version-file`） |
| `frontend/package.json` の `engines` | Vercel（Project Settings より優先される） |

Vercel で選べるのは 22・24・26（2026-12-26 時点）。

## 組み合わせの制約

- Next.js 16.5: Node.js 20.9 以上、React 18.2 以上または 19
- `@supabase/supabase-js` 2.110 以降（いま 2.121、Issue #847）・Vitest 5・jsdom の最新: Node.js 22 以上
- Oxlint・Vite: Node.js 20.19 以上

## 計画

| 順 | 内容 | 理由 | 事前の確認（複製で実施） |
| --- | --- | --- | --- |
| 1（済、Issue #844） | Next.js 16.5.3 へのパッチ更新、`es-toolkit` の更新 | 16.5.2 にセキュリティ修正が入っている | React 19.3.1 と一緒に上げて、型チェック・lint・Vitest・build がコードの変更なしで成功 |
| 2（済、Issue #845） | Node.js 24 へ（手元・CI・Vercel・`@types/node` を揃える） | 20 のサポートが終わっている | 24.24 で型チェック・lint・Vitest・build がコードの変更なしで成功 |
| 3（済、Issue #846） | React 19.3 へ | 急ぎの理由はない。画面全体に関わるので単独で上げる | 1 と同じ |
| 4（済、Issue #847） | Vitest 5・jsdom 31・`@vitejs/plugin-react` 6 | Node.js 22 以上が必要なため 2 の後 | - |
| 5 | `@supabase/supabase-js`（Issue #847、本番のログインに関わるため 4 と PR を分ける） | 同上 | - |

- **Node.js 26**: 以前は Vitest が412件失敗したが、4 の後は 26.7 でも1206件すべて通る（2026-12-26 に手元で確認）。24 のサポートが
  2028-04-30 まであるので急がない。上げるときは E2E と Vercel のプレビューも確かめる

## 普段の進め方

- **パッチ（16.5.1 → 16.5.3）**: 月に1度まとめて上げる。セキュリティ修正が出たらすぐ上げる
- **マイナー（19.2 → 19.3）**: 1つずつ上げて、CI とプレビューの画面で確認する
- **メジャー（Next.js 17、Node.js 26）**: Issue を立てて、変更点と UI ライブラリの対応を調べてから上げる。Node.js は偶数番号の LTS を選び、
  期限の半年前までに次へ移る（27 からは毎年のメジャーがすべて LTS になる）

## 参照

- [Node.js のリリース予定](https://github.com/nodejs/release)・[Next.js のサポート方針](https://nextjs.org/support-policy)・
  [Vercel が対応する Node.js](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
- 型チェックと lint の道具: [frontend-dev-tools.md](../features/frontend-dev-tools.md)
