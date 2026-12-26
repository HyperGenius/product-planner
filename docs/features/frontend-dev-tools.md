# Frontend の型チェックと lint（TypeScript 7、Oxlint）

型チェックは TypeScript 7（Go 実装、Issue #834 / #842）、lint は Oxlint（Issue #837）で動かす。
Node.js・Next.js・React を含む版の一覧と更新計画は [docs/infra/frontend-versions.md](../infra/frontend-versions.md)。

## TypeScript

- `npx tsc` と `next build` の型チェックは、どちらも `typescript` の 7 系で動く
- TypeScript 7 には、6 までの JavaScript API が無い。Next.js 16.5 は `experimental.useTypeScriptCli` が既定で有効で、API ではなく `tsc` コマンドを
  使うので動く。`next.config.ts` でこれを `false` にすると build が失敗する
- `typescript` を `import` して使うツールを足すときは、7 に対応しているかを先に確かめる（typescript-eslint は 8.77.0 時点で未対応）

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
