# Frontend の型チェックと lint（TypeScript 6 と 7 の併用）

型チェックは TypeScript 7（Go 実装）、ESLint と `next build` は TypeScript 6 で動かす（Issue #834）。

## 構成

| `frontend/package.json` の名前 | 実体 | 使うもの |
| --- | --- | --- |
| `@typescript/native` | `typescript` の 7 系 | `npx tsc`（手元・CI の型チェック） |
| `typescript` | `@typescript/typescript6`（6 系） | typescript-eslint・`next build` の型チェック。コマンドは `tsc6` |

- 両方とも npm のエイリアス（`npm:`）で入れている。`@typescript/typescript6` は `tsc` という名前のコマンドを持たないので、`npx tsc` は 7 になる
- 手元の `tsc --noEmit`（キャッシュなし）は約7.5秒（5.9.3）から約1秒になった

## 7 だけにしない理由

- typescript-eslint の対応範囲が `<6.1.0`（8.77.0 時点）で、7 には対応していない
- `next build` の標準の型チェックは TypeScript の JavaScript API を使い、7 では動かない

`experimental.useTypeScriptCli` は設定していない。Next.js は `typescript` という名前のパッケージのコマンドを使うため、
併用構成では有効にしても `tsc6` が動き、速くならない。

## 一本化の条件

ESLint を Oxlint に置き換える（Issue #837）か、typescript-eslint が TypeScript 7 に対応したら、`typescript` を 7 系にして
`@typescript/native` を外す。`next build` のために `experimental.useTypeScriptCli` も有効にする。
