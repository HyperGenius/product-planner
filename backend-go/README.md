# backend-go

Python バックエンドの計算部分を Go で再実装する学習用の場所（Issue #758）。本番のバックエンドはまだ Python のまま。

| パッケージ | 移植元 |
| --- | --- |
| `calendar/` | `backend/app/utils/calendar.py`（稼働カレンダー・稼働時間の分割） |
| `scheduler/` | `backend/app/scheduler_logic.py` の `_build_gaps` / `_greedy_fill_gaps` と、`_select_best_machine` のうち repo に触れない判断（`PlaceProcess`。入出力は `docs/features/go-compute-service/` のスキーマ） |

## テスト

Python 実装の結果を正として突き合わせる。`golden.json` は Git に入れず、手元で作る。

```bash
backend/.venv/bin/python backend-go/testdata/gen_golden.py   # リポジトリルートから
cd backend-go && go test ./...
```

`golden.json` が無いと突き合わせのテストは skip される。Python 側の計算を変えたら再生成して Go が通ることを確かめる。
