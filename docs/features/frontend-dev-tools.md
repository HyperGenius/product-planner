# Frontend の型チェックと lint（TypeScript 6 と 7 の併用、Oxlint）

型チェックは TypeScript 7（Go 実装、Issue #834）、lint は Oxlint（Issue #837）で動かす。`next build` の型チェックだけ TypeScript 6 が残っている。

## TypeScript の構成

| `frontend/package.json` の名前 | 実体 | 使うもの |
| --- | --- | --- |
| `@typescript/native` | `typescript` の 7 系 | `npx tsc`（手元・CI の型チェック） |
| `typescript` | `@typescript/typescript6`（6 系） | `next build` の型チェック。コマンドは `tsc6` |

- 両方とも npm のエイリアス（`npm:`）で入れている。`@typescript/typescript6` は `tsc` という名前のコマンドを持たないので、`npx tsc` は 7 になる
- 手元の `tsc --noEmit`（キャッシュなし）は約7.5秒（5.9.3）から約1秒になった

### 7 への一本化（Issue #842）

ESLint が無くなったので併用の理由は残っていない。Next.js 16.5 は `experimental.useTypeScriptCli` が既定で有効で、`next build` は
`typescript` という名前のパッケージのコマンド（いまは `tsc6`）で型チェックする。`typescript` を 7 系にして `@typescript/native` を外せば、
設定を足さずに `next build` も 7 で動く。

## Oxlint

`npm run lint`（`oxlint --deny-warnings`）。設定は `frontend/.oxlintrc.json`。手元の lint は約23秒（ESLint）から1秒未満になった。

- 有効なルールは `eslint-config-next` で有効だったものを `@oxlint/migrate` で移したもの（78件）。`categories` はオフにしているので、
  Oxlint を上げても有効なルールは勝手に増えない
- 移していないルール

| ルール | 理由 |
| --- | --- |
| `jsx-a11y/role-has-required-aria-props` | `role="combobox"` の `Button` に `aria-controls` を求めるが、Radix の `PopoverTrigger` が開いたときに付けるので誤検知になる |
| `react/require-render-return`・`react/no-deprecated` | Oxlint で試験的な扱い、または未対応。クラスコンポーネントなど古い API 向け |
| `react/jsx-uses-react`・`react/jsx-uses-vars` | 他のルールの補助で、Oxlint では要らない |
| `react-hooks` の `component-hook-factories`・`config`・`gating` | 廃止されたか、React Compiler の設定を変えたときだけ意味がある |

### ESLint との違い

- `react/purity` は描画中の `new Date()` も指摘する（以前の ESLint では出なかった）。「今日」「今」を取る意図的な箇所は、理由を付けて抑制する
- `react/set-state-in-effect` は eslint-plugin-react-hooks 7.1 相当で、以前の 7.0.1 より多く見つける

### 抑制コメント

- 新しく書くときは `// oxlint-disable-next-line <ルール> -- <理由>`
- **`eslint-disable-next-line react-hooks/exhaustive-deps` は書き換えない・消さない**。React Compiler（`babel-plugin-react-compiler`）が
  この文字列を読み、付いているコンポーネントを最適化の対象から外している。`oxlint-disable` に変えると最適化されるようになり、ビルド結果が変わる。
  Oxlint もこの書き方を読む。同じ行で別のルールも抑制するときは `react-hooks/exhaustive-deps, react/purity` のように後ろへ足す
