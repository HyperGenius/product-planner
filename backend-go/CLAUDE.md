# CLAUDE.md — `backend-go/` での作業ガイドライン

Python バックエンドの計算部分を Go で再実装する場所（Issue #758）。**本番のバックエンドは Python のまま**で、ここはまだ本番から呼ばれない。
経緯と範囲は [docs/features/go-calendar-port.md](../docs/features/go-calendar-port.md)。

## 移植の基本方針

- **Python 実装を正とする**。Go 側で「直す」のでなく、まず同じ結果にする。Python の挙動が仕様か不具合か分からないときも
  そのまま再現し、差を直すかどうかは別 Issue で決める（例: 開始が休憩中のときの `calculate_remaining_work_minutes`）
- 移すのは **DB に触れない計算**だけ。リポジトリ（`schedule_repo` / `product_repo` 等）を呼ぶ関数は対象外
- Python 側の計算を変えたら、Go にも同じ変更を入れ、`golden.json` を作り直して通ることを確かめる（二重実装なので片方だけ変えない）

## 突き合わせテスト

- 期待値は Python が作る。`golden.json` は Git に入れず、リポジトリルートから次で生成してから `go test ./...` を実行する
  ```bash
  backend/.venv/bin/python -I backend-go/testdata/gen_golden.py
  cd backend-go && go test ./...
  ```
  `golden.json` が無いと突き合わせのテストは skip されるので、**通ったと言う前に生成してあるか確かめる**
- 移植したロジックを足したら `gen_golden.py` にもケースを足す。**足したケースがテストの検出力を持つか**は、Go のコードをわざと
  壊して落ちるかで確かめる（許容誤差 0.01→0.02 は最初のケースでは検出できず、境界の値を足して検出できた）
- 比べ方: 時刻は同一時刻か（`Equal`）で比べ、`isoformat` と RFC3339 の表記差は問わない。例外はメッセージでなく有無で比べる
  （メッセージは言語で違う）。浮動小数点は `1e-9` 以内で比べる
- `gen_golden.py` の入力は固定の組み合わせと固定シードの乱数だけにし、再生成しても同じ出力にする
- `gen_golden.py` は `backend/pyproject.toml` の ruff 設定に従う。変えたらリポジトリルートから
  `backend/.venv/bin/ruff check --config=backend/pyproject.toml backend-go/testdata/gen_golden.py` と `ruff format` を通す
  （pre-commit は `backend-go/` を対象にしない）

## Python と合わせるときの落とし穴

- **タイムゾーン**: 稼働時間（9:00-17:00）と休憩（12:00-13:00）は JST。入力は `In(JST)` で変換してから判定する。
  distroless / scratch のイメージには tzdata が無いので `time/tzdata` を埋め込んである（外さない）。
  Python の naive な日時は JST の壁時計時刻として扱われるが、Go の入力は RFC3339（オフセット付き）に統一する
- **所要時間（分）→ `time.Duration`**: Python の `timedelta(minutes=x)` はマイクロ秒に丸める（偶数丸め）。Go で
  `time.Duration(x * float64(time.Minute))` と切り捨てると結果がずれる（`minutes()` を使う）。`total_seconds()` も
  マイクロ秒を `1e6` で割る形で合わせる（`totalSeconds()`）
- **許容誤差と演算順**: 残り時間の判定は `0.01` 分の許容誤差（`epsilon`）で、境界の `<` / `<=` と足し引きの順まで Python と揃える。
  変えると 420.005 分のような境界の所要時間で結果が変わる
- **曜日**: Python の `weekday() >= 5` は土日。Go の `time.Weekday` は日曜が 0 なので `Saturday` / `Sunday` を明示して比べる
- **休日の優先順位**: 稼働日の上書き → 休日 → 土日。日付は JST の暦日 `"2006-01-02"` をキーにする

## 開発ツール

- Go のバージョンは `go.mod` に従う。`gofmt -l .`（出力が空）と `go vet ./...` を通してからコミットする
- `go test ./...` はリポジトリではなく `backend-go/` で実行する。CI の Go ジョブはまだ無いので、手元で通す
