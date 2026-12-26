# CLAUDE.md — `__tests__/integration/` での作業ガイドライン

このディレクトリは `@pytest.mark.integration` を付けたテストを置く場所です。
実行には **ローカル Supabase（`supabase start`）のみ** が必要で、Gmail API・Claude API
などの外部サービスには依存しません。

```bash
supabase start
cd backend && pytest __tests__/integration/ -v --run-integration
```

## このtierを使うべき場面

- RLS ポリシーなど、実際の Postgres（RLS込み）でしか検証できない挙動
- SQL RPC 関数（`supabase/migrations/` 内の `CREATE OR REPLACE FUNCTION ...`）の
  分岐ロジック — ステータス優先順位判定・UNIQUE制約による重複処理・トリガーなど、
  **外部APIの出力に依存しない決定的なDB挙動**
- `unit/` のモックでは検証できない、実際のクエリチェーン（`.eq().neq().gt()` 等の
  組み合わせ）が意図通りのSQLになっているかの確認

これらは「外部APIの精度・揺らぎ」とは無関係な決定的ロジックなので、`e2e/` で
Gmail/Claude API を経由させて検証するとテストが不必要に重く・flakyになる。
まず integration tier で書けないかを検討すること。

## 書き方の型

- テストしたいRPC・クエリを **`admin_db` 相当のクライアントで直接呼ぶ**。
  service層・router層を経由させる必要はない（それらは `unit/` でモック済み）
- RLS検証のように認証ユーザーの視点が必要な場合のみ、`conftest.py` の
  `auth_token` フィクスチャ経由で JWT を使い、`TestClient(app)` 経由でAPIを叩く
  （`test_rls_scenarios.py` を参照）
- テストデータは各テストで作成し、teardownで確実に削除する
  （`yield` フィクスチャ + `finally`、または明示的な `.delete()`）。
  他のテストや開発中のデータと衝突しないよう、識別用の一意な値
  （`uuid.uuid4()` 等）をテナントID・注文番号等に含める
- **RLS で「他テナントの行が見えない」を確かめるときは、検索をテスト内のテナントに絞る**
  （`.in_("tenant_id", [own_id, other_id])`）。ログインユーザーは seed 済みの `TEST_TENANT_ID` の
  テナントにも所属しているので、絞らずに「見える行がすべて own のもの」と書くと、開発中に
  seed 済みテナントへ溜まった行（cron の実行記録等）で失敗する（Issue #571）
- **ユーザー JWT で直接書けないことを確かめるとき、失敗の形は2通りある**。GRANT はあってポリシーが無い
  UPDATE / DELETE はエラーにならず0件、`REVOKE` や列単位の `GRANT` で権限を絞ったものは `42501`。
  マイグレーションで権限を絞ったら、そのテーブルに直接書くテストの期待値も直す
  （CI は結合テストを走らせないので、手元で流さないと気づけない。Issue #827）
- **teardown の削除順は外部キーの向きに合わせる**。`orders` は複数の子テーブルから参照され、
  中には `ON DELETE CASCADE` でないもの（例: `orders.source_attachment_id → order_attachments(id)`
  は `NO ACTION`）がある。子を先に消すと `23503` で teardown が ERROR になる。
  基本は「参照している側（子）→ 参照される側（親）」の順で、`orders` は `order_attachments`
  より**先**に消す（`order_attachments.order_id` の `ON DELETE CASCADE` が実添付行を巻き取り、
  残る `order_id IS NULL` のステージング行を後から消す）。teardown 内の例外は
  テスト本体が pass していても ERROR 扱いになるので、削除順は実DBで一度確認すること

## 現状の制約

- `conftest.py` の `TEST_USER_EMAIL` / `TEST_TENANT_ID` は事前にDBへ手動seedしておく
  前提のプレースホルダ。新しいシナリオを追加する際、既存ユーザーで足りない場合は
  seed方法をコメントで明記するか、テスト内で管理者クライアントを使ってセットアップ
  してから通常クライアントで検証する2段構成にする
- CI では自動実行されない（`--run-integration` を明示しない限りスキップされる）ため、
  実装者が手元でローカルSupabaseを起動して実行することが前提
