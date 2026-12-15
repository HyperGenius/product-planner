# サイドメニュー開閉ボタンの配置（Issue #785）

## 背景
開閉ボタン（`SidebarTrigger`）をメイン領域の左端に `absolute` で浮かせて置いていたため、ページタイトルに被って見づらかった。

## 仕様
- 開閉ボタンは `AuthenticatedLayout`（`frontend/src/components/layout/authenticated-layout.tsx`）のヘッダー左端に置く
- ボタンと、ページタイトルの間に縦の区切り線（`Separator`）を挟む
- 浮かせる配置（`absolute` + `top-1/14`）は使わない。ボタンはヘッダーの流れの中に置き、本文やタイトルと重ならないようにする
