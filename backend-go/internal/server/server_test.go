package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/HyperGenius/product-planner/backend-go/scheduler"
)

const (
	secret     = "current-secret-0123456789abcdefghijklmnop"
	secretNext = "next-secret-0123456789abcdefghijklmnopqrs"
	placePath  = "/v1/scheduler/place-process"
	examples   = "../../../docs/features/go-compute-service/examples"
)

// syncBuffer は slog の出力を、テストから安全に読むためのバッファ。
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func newTestServer(t *testing.T, place placeFunc) (*Server, *syncBuffer) {
	t.Helper()
	logs := &syncBuffer{}
	cfg := Config{Secret: secret, SecretNext: secretNext, Port: "8080"}
	if place == nil {
		place = scheduler.PlaceProcess
	}
	s, err := newServer(cfg, NewLogger(logs), place)
	if err != nil {
		t.Fatal(err)
	}
	return s, logs
}

func do(s *Server, method, path string, body io.Reader, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, body)
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func post(s *Server, body string) *httptest.ResponseRecorder {
	return do(s, http.MethodPost, placePath, strings.NewReader(body), map[string]string{
		SecretHeader: secret, "Content-Type": "application/json",
	})
}

type errResp struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Field   string `json:"field"`
	} `json:"error"`
}

func decodeErr(t *testing.T, w *httptest.ResponseRecorder) errResp {
	t.Helper()
	var e errResp
	if err := json.Unmarshal(w.Body.Bytes(), &e); err != nil {
		t.Fatalf("エラーの形ではない: %v: %s", err, w.Body.String())
	}
	return e
}

func validBody(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(examples, "gap-fill.request.json"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestExamplesOverHTTP(t *testing.T) {
	files, _ := filepath.Glob(filepath.Join(examples, "*.request.json"))
	if len(files) == 0 {
		t.Fatal("例が見つからない")
	}
	s, _ := newTestServer(t, nil)
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			reqBody, _ := os.ReadFile(f)
			wantBody, _ := os.ReadFile(strings.Replace(f, ".request.json", ".response.json", 1))
			w := post(s, string(reqBody))
			if w.Code != http.StatusOK {
				t.Fatalf("status %d: %s", w.Code, w.Body.String())
			}
			if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Errorf("Content-Type: %s", ct)
			}
			var want, got scheduler.PlaceResponse
			if err := json.Unmarshal(wantBody, &want); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if !samePlacement(want, got) {
				t.Errorf("want %s\ngot  %s", wantBody, w.Body.String())
			}
		})
	}
}

func samePlacement(want, got scheduler.PlaceResponse) bool {
	if (want.MachineID == nil) != (got.MachineID == nil) || (want.MachineID != nil && *want.MachineID != *got.MachineID) {
		return false
	}
	if want.Placement != got.Placement || !want.Start.Equal(got.Start) || !want.Completion.Equal(got.Completion) {
		return false
	}
	if len(want.Segments) != len(got.Segments) || len(want.Candidates) != len(got.Candidates) {
		return false
	}
	for i := range want.Segments {
		if !want.Segments[i].Start.Equal(got.Segments[i].Start) || !want.Segments[i].End.Equal(got.Segments[i].End) {
			return false
		}
	}
	return true
}

func TestHealthzNeedsNoSecret(t *testing.T) {
	s, _ := newTestServer(t, nil)
	w := do(s, http.MethodGet, "/healthz", nil, nil)
	if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != `{"status":"ok"}` {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}

// panicBody は読まれたらテストを落とす。
type panicBody struct{ t *testing.T }

func (p panicBody) Read([]byte) (int, error) {
	p.t.Helper()
	p.t.Error("認証の前にボディが読まれた")
	return 0, io.EOF
}

func TestUnauthorizedDoesNotReadBody(t *testing.T) {
	s, _ := newTestServer(t, nil)
	for name, headers := range map[string]map[string]string{
		"ヘッダーなし": {"Content-Type": "application/json"},
		"不一致":    {SecretHeader: "wrong", "Content-Type": "application/json"},
		"空":      {SecretHeader: "", "Content-Type": "application/json"},
		"前方一致":   {SecretHeader: secret[:len(secret)-1], "Content-Type": "application/json"},
		"後ろに足した": {SecretHeader: secret + "x", "Content-Type": "application/json"},
	} {
		t.Run(name, func(t *testing.T) {
			w := do(s, http.MethodPost, placePath, panicBody{t}, headers)
			if w.Code != http.StatusUnauthorized || decodeErr(t, w).Error.Code != "unauthorized" {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
		})
	}
}

func TestCurrentAndNextSecretsAreAccepted(t *testing.T) {
	s, _ := newTestServer(t, nil)
	for _, sec := range []string{secret, secretNext} {
		w := do(s, http.MethodPost, placePath, strings.NewReader(validBody(t)), map[string]string{
			SecretHeader: sec, "Content-Type": "application/json",
		})
		if w.Code != http.StatusOK {
			t.Errorf("%s...: %d %s", sec[:6], w.Code, w.Body.String())
		}
	}
}

func TestNextSecretIsOptional(t *testing.T) {
	s, err := newServer(Config{Secret: secret}, NewLogger(io.Discard), scheduler.PlaceProcess)
	if err != nil {
		t.Fatal(err)
	}
	w := do(s, http.MethodPost, placePath, strings.NewReader(validBody(t)), map[string]string{
		SecretHeader: "", "Content-Type": "application/json",
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("次の値が無いとき、空のシークレットが通った: %d", w.Code)
	}
}

func TestContentTypeMustBeJSON(t *testing.T) {
	s, _ := newTestServer(t, nil)
	for _, ct := range []string{"", "text/plain", "application/x-www-form-urlencoded"} {
		w := do(s, http.MethodPost, placePath, strings.NewReader(validBody(t)), map[string]string{SecretHeader: secret, "Content-Type": ct})
		if w.Code != http.StatusBadRequest {
			t.Errorf("%q: %d", ct, w.Code)
		}
	}
	w := do(s, http.MethodPost, placePath, strings.NewReader(validBody(t)), map[string]string{SecretHeader: secret, "Content-Type": "application/json; charset=utf-8"})
	if w.Code != http.StatusOK {
		t.Errorf("charset つき: %d", w.Code)
	}
}

func TestPayloadTooLarge(t *testing.T) {
	s, _ := newTestServer(t, nil)
	big := `{"request_id":"` + strings.Repeat("a", MaxBodyBytes) + `"}`

	t.Run("Content-Length あり", func(t *testing.T) {
		w := post(s, big)
		if w.Code != http.StatusRequestEntityTooLarge || decodeErr(t, w).Error.Code != "payload_too_large" {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
	})
	t.Run("チャンク転送（Content-Length なし）", func(t *testing.T) {
		r := httptest.NewRequest(http.MethodPost, placePath, io.MultiReader(strings.NewReader(big)))
		r.Header.Set(SecretHeader, secret)
		r.Header.Set("Content-Type", "application/json")
		if r.ContentLength != -1 {
			t.Fatalf("ContentLength = %d。チャンク転送を再現できていない", r.ContentLength)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
	})
	t.Run("上限ちょうどの手前は通る", func(t *testing.T) {
		// 余白で上限に近づける（JSON として正しい）。
		body := strings.TrimSuffix(strings.TrimSpace(validBody(t)), "}") + strings.Repeat(" ", MaxBodyBytes-len(validBody(t))-10) + "}"
		if len(body) >= MaxBodyBytes {
			t.Fatalf("テストの前提が違う: %d", len(body))
		}
		if w := post(s, body); w.Code != http.StatusOK {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
	})
}

func TestInvalidRequests(t *testing.T) {
	s, _ := newTestServer(t, nil)

	// 正しいボディを JSON として直してから壊す。
	mutate := func(f func(m map[string]any)) string {
		var m map[string]any
		if err := json.Unmarshal([]byte(validBody(t)), &m); err != nil {
			t.Fatal(err)
		}
		f(m)
		b, _ := json.Marshal(m)
		return string(b)
	}
	cand := func(m map[string]any, i int) map[string]any { return m["candidates"].([]any)[i].(map[string]any) }

	cases := []struct {
		name, body, field string
	}{
		{"未知のフィールド", mutate(func(m map[string]any) { m["extra"] = 1 }), "extra"},
		{"候補の未知のフィールド", mutate(func(m map[string]any) { cand(m, 0)["extra"] = 1 }), "extra"},
		{"オフセットの無い日時", mutate(func(m map[string]any) { m["process_start"] = "2026-12-14T09:00:00" }), ""},
		{"所要時間が文字列", mutate(func(m map[string]any) { m["duration_minutes"] = "200" }), "duration_minutes"},
		{"所要時間 0", mutate(func(m map[string]any) { m["duration_minutes"] = 0 }), "duration_minutes"},
		{"設備 ID の重複", mutate(func(m map[string]any) { cand(m, 1)["machine_id"] = cand(m, 0)["machine_id"] }), "candidates[1].machine_id"},
		{"existing が昇順でない", mutate(func(m map[string]any) {
			ex := cand(m, 0)["existing"].([]any)
			ex[0], ex[1] = ex[1], ex[0]
		}), "candidates[0].existing[1].start"},
		{"max_fragments 0", mutate(func(m map[string]any) {
			cand(m, 0)["params"] = map[string]any{"max_fragments": 0}
		}), "candidates[0].params"},
		{"request_id が長すぎる", mutate(func(m map[string]any) { m["request_id"] = strings.Repeat("x", 65) }), "request_id"},
		{"JSON の構文", `{"process_start":`, ""},
		{"空のボディ", ``, ""},
		{"後ろに余計なデータ", validBody(t) + `{}`, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := post(s, c.body)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("status %d: %s", w.Code, w.Body.String())
			}
			e := decodeErr(t, w)
			if e.Error.Code != "invalid_request" || e.Error.Message == "" {
				t.Errorf("%+v", e)
			}
			if c.field != "" && e.Error.Field != c.field {
				t.Errorf("field: want %q, got %q", c.field, e.Error.Field)
			}
		})
	}
}

func TestInvalidMessageDoesNotEchoInput(t *testing.T) {
	s, _ := newTestServer(t, nil)
	w := post(s, `{"process_start":"SENTINEL-NOT-A-DATE","duration_minutes":1,"candidates":[]}`)
	if w.Code != http.StatusBadRequest || strings.Contains(w.Body.String(), "SENTINEL") {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}

func TestCalculationErrorIs422AndHidesDetail(t *testing.T) {
	s, logs := newTestServer(t, func(scheduler.PlaceRequest) (scheduler.PlaceResponse, error) {
		return scheduler.PlaceResponse{}, &scheduler.CalculationError{Err: errors.New("SENTINEL_CALC_DETAIL 123.456分")}
	})
	w := post(s, validBody(t))
	if w.Code != http.StatusUnprocessableEntity || decodeErr(t, w).Error.Code != "calculation_failed" {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "SENTINEL") || strings.Contains(logs.String(), "SENTINEL") {
		t.Errorf("計算エラーの詳細が出ている:\n%s\n%s", w.Body.String(), logs.String())
	}
}

func TestRequestErrorFromPlaceIs400(t *testing.T) {
	s, _ := newTestServer(t, func(scheduler.PlaceRequest) (scheduler.PlaceResponse, error) {
		return scheduler.PlaceResponse{}, &scheduler.RequestError{Field: "candidates[0]", Message: "x"}
	})
	w := post(s, validBody(t))
	e := decodeErr(t, w)
	if w.Code != http.StatusBadRequest || e.Error.Field != "candidates[0]" {
		t.Fatalf("%d %+v", w.Code, e)
	}
}

func TestPanicAndUnknownErrorAre500(t *testing.T) {
	t.Run("panic", func(t *testing.T) {
		s, logs := newTestServer(t, func(scheduler.PlaceRequest) (scheduler.PlaceResponse, error) {
			panic("SENTINEL_PANIC_VALUE")
		})
		w := post(s, validBody(t))
		if w.Code != http.StatusInternalServerError || decodeErr(t, w).Error.Code != "internal" {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
		out := logs.String()
		if !strings.Contains(out, `"stack"`) {
			t.Errorf("スタックがログに無い: %s", out)
		}
		for _, bad := range []string{"SENTINEL_PANIC_VALUE", secret} {
			if strings.Contains(out, bad) || strings.Contains(w.Body.String(), bad) {
				t.Errorf("%q が出ている", bad)
			}
		}
	})
	t.Run("想定外のエラー", func(t *testing.T) {
		s, logs := newTestServer(t, func(scheduler.PlaceRequest) (scheduler.PlaceResponse, error) {
			return scheduler.PlaceResponse{}, errors.New("SENTINEL_UNKNOWN")
		})
		w := post(s, validBody(t))
		if w.Code != http.StatusInternalServerError || strings.Contains(w.Body.String()+logs.String(), "SENTINEL_UNKNOWN") {
			t.Fatalf("%d %s %s", w.Code, w.Body.String(), logs.String())
		}
	})
}

func TestRoutingErrors(t *testing.T) {
	s, _ := newTestServer(t, nil)
	if w := do(s, http.MethodGet, "/nope", nil, nil); w.Code != http.StatusNotFound || decodeErr(t, w).Error.Code != "not_found" {
		t.Errorf("404: %d %s", w.Code, w.Body.String())
	}
	w := do(s, http.MethodGet, placePath, nil, map[string]string{SecretHeader: secret})
	if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != http.MethodPost {
		t.Errorf("GET place: %d Allow=%q", w.Code, w.Header().Get("Allow"))
	}
	w = do(s, http.MethodPost, "/healthz", strings.NewReader("{}"), nil)
	if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != http.MethodGet {
		t.Errorf("POST healthz: %d Allow=%q", w.Code, w.Header().Get("Allow"))
	}
}

// ログに出してよいのは、ルート・status・処理時間・request_id・候補数・placement・machine_id・error_code だけ。
func TestLogsContainNoInputValues(t *testing.T) {
	s, logs := newTestServer(t, nil)
	body := `{"request_id":"rid-1","process_start":"2026-12-14T09:00:00+09:00","duration_minutes":123.456,
		"calendar":{"holidays":["2031-07-07"],"workdays":["2032-08-08"]},
		"candidates":[{"machine_id":42,"params":{"guard_time_minutes":37},"existing":[],"last_end":"2033-09-09T10:00:00+09:00"}]}`
	if w := post(s, body); w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	post(s, `{"duration_minutes":123.456,"secret_like":"`+secret+`"}`) // 400 になる入力
	do(s, http.MethodPost, placePath, strings.NewReader(body), map[string]string{SecretHeader: "wrong-" + secret})

	out := logs.String()
	for _, bad := range []string{secret, secretNext, "wrong-", "123.456", "2031-07-07", "2032-08-08", "2033-09-09", "secret_like"} {
		if strings.Contains(out, bad) {
			t.Errorf("ログに %q が出ている:\n%s", bad, out)
		}
	}

	allowed := map[string]bool{
		"time": true, "severity": true, "message": true, "route": true, "status": true, "duration_ms": true,
		"request_id": true, "candidates": true, "placement": true, "machine_id": true, "error_code": true,
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 3 {
		t.Fatalf("ログは 3 行のはず: %d\n%s", len(lines), out)
	}
	for _, line := range lines {
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("JSON ではない: %s", line)
		}
		for k := range m {
			if !allowed[k] {
				t.Errorf("許可していないキー %q: %s", k, line)
			}
		}
	}
	var first map[string]any
	_ = json.Unmarshal([]byte(lines[0]), &first)
	if first["route"] != "place-process" || first["status"] != float64(200) || first["request_id"] != "rid-1" ||
		first["placement"] != "append" || first["machine_id"] != float64(42) || first["candidates"] != float64(1) {
		t.Errorf("1 行目の内容: %v", first)
	}
}

func TestNewRejectsEmptySecret(t *testing.T) {
	if _, err := New(Config{}, NewLogger(io.Discard)); err == nil {
		t.Fatal("シークレットが空でも作れた")
	}
}

func TestLoadConfig(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	long := strings.Repeat("a", MinSecretLength)

	if c, err := LoadConfig(env(map[string]string{EnvSecret: long})); err != nil || c.Port != "8080" {
		t.Errorf("既定: %+v %v", c, err)
	}
	if c, err := LoadConfig(env(map[string]string{EnvSecret: long, EnvPort: "9000", EnvSecretNext: long + "b"})); err != nil || c.Port != "9000" || c.SecretNext == "" {
		t.Errorf("指定: %+v %v", c, err)
	}
	bad := map[string]map[string]string{
		"未設定":         {},
		"空":           {EnvSecret: ""},
		"短すぎる":        {EnvSecret: long[:MinSecretLength-1]},
		"次が短すぎる":      {EnvSecret: long, EnvSecretNext: "short"},
		"PORT が数値でない": {EnvSecret: long, EnvPort: "abc"},
		"PORT が範囲外":   {EnvSecret: long, EnvPort: "70000"},
		"PORT が 0":    {EnvSecret: long, EnvPort: "0"},
	}
	for name, m := range bad {
		t.Run(name, func(t *testing.T) {
			_, err := LoadConfig(env(m))
			if err == nil {
				t.Fatal("エラーにならなかった")
			}
			if s := m[EnvSecret]; s != "" && strings.Contains(err.Error(), s) {
				t.Errorf("エラーにシークレットの値が入っている: %v", err)
			}
		})
	}
}

// SIGTERM 相当（ctx の取り消し）で、処理中のリクエストを待ってから終了する。
func TestRunWaitsForInflightRequestOnShutdown(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	s, _ := newTestServer(t, func(req scheduler.PlaceRequest) (scheduler.PlaceResponse, error) {
		close(entered)
		<-release
		return scheduler.PlaceProcess(req)
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- Run(ctx, s.HTTPServer(""), ln, 5*time.Second) }()

	type result struct {
		code int
		err  error
	}
	respCh := make(chan result, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, "http://"+ln.Addr().String()+placePath, strings.NewReader(validBody(t)))
		req.Header.Set(SecretHeader, secret)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			respCh <- result{err: err}
			return
		}
		defer func() { _ = resp.Body.Close() }()
		_, _ = io.Copy(io.Discard, resp.Body)
		respCh <- result{code: resp.StatusCode}
	}()

	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("リクエストが届かない")
	}
	cancel() // SIGTERM 相当
	select {
	case err := <-runDone:
		t.Fatalf("処理中なのに終了した: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	close(release)

	select {
	case r := <-respCh:
		if r.err != nil || r.code != http.StatusOK {
			t.Fatalf("処理中のリクエストが完了しなかった: %+v", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("レスポンスが返らない")
	}
	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("終了しない")
	}
	if c, err := net.DialTimeout("tcp", ln.Addr().String(), time.Second); err == nil {
		_ = c.Close()
		t.Error("終了後も接続を受け付けている")
	}
}
