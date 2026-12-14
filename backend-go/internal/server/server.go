package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"github.com/HyperGenius/product-planner/backend-go/scheduler"
)

// MaxBodyBytes はリクエストのボディの上限。本番の実測は 1 設備 72 行・約 7 KB なので余裕がある。
const MaxBodyBytes = 1 << 20

// SecretHeader は共有シークレットを載せるヘッダー。
const SecretHeader = "X-Internal-Secret"

// エラーの code（error.schema.json）。
const (
	codeUnauthorized      = "unauthorized"
	codePayloadTooLarge   = "payload_too_large"
	codeInvalidRequest    = "invalid_request"
	codeCalculationFailed = "calculation_failed"
	codeInternal          = "internal"
	codeNotFound          = "not_found"
	codeMethodNotAllowed  = "method_not_allowed"
)

// タイムアウト。遅いクライアントに接続を占有されないための値で、計算は数 ms なので十分に短くしている。
// Cloud Run の既定のリクエストのタイムアウト（300 秒）より十分に短い。
const (
	readHeaderTimeout = 5 * time.Second
	readTimeout       = 10 * time.Second
	writeTimeout      = 15 * time.Second
	idleTimeout       = 60 * time.Second
)

type placeFunc func(scheduler.PlaceRequest) (scheduler.PlaceResponse, error)

// Server は PlaceProcess の HTTP ハンドラ。
type Server struct {
	secrets [][sha256.Size]byte
	log     *slog.Logger
	place   placeFunc // テストで差し替える
}

// New は設定からハンドラを作る。
func New(cfg Config, logger *slog.Logger) (*Server, error) {
	return newServer(cfg, logger, scheduler.PlaceProcess)
}

func newServer(cfg Config, logger *slog.Logger, place placeFunc) (*Server, error) {
	if cfg.Secret == "" {
		return nil, errNotConfigured
	}
	s := &Server{log: logger, place: place}
	s.secrets = append(s.secrets, sha256.Sum256([]byte(cfg.Secret)))
	if cfg.SecretNext != "" {
		s.secrets = append(s.secrets, sha256.Sum256([]byte(cfg.SecretNext)))
	}
	return s, nil
}

// HTTPServer は Cloud Run 向けのタイムアウトを設定した http.Server を返す。
func (s *Server) HTTPServer(addr string) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           s,
		ReadHeaderTimeout: readHeaderTimeout,
		ReadTimeout:       readTimeout,
		WriteTimeout:      writeTimeout,
		IdleTimeout:       idleTimeout,
	}
}

// reqInfo はリクエストごとのログの内容。**入力の値は入れない**（実データ・顧客情報をログに出さない）。
type reqInfo struct {
	route      string
	requestID  string
	candidates int
	placement  string
	machineID  *int64
	errCode    string
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// ServeHTTP は recover とログを巻き、ルーティングする。
func (s *Server) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	start := time.Now()
	w := &statusWriter{ResponseWriter: rw}
	info := &reqInfo{route: "unknown"}

	defer func() {
		if rec := recover(); rec != nil {
			// スタックはログにだけ出す。panic の値は入力を含みうるので出さない。
			s.log.Error("panic", "route", info.route, "stack", string(debug.Stack()))
			info.errCode = codeInternal
			if w.status == 0 {
				writeError(w, http.StatusInternalServerError, codeInternal, "内部エラーです", "")
			}
		}
		attrs := []any{
			"route", info.route,
			"status", w.status,
			"duration_ms", float64(time.Since(start).Microseconds()) / 1000,
		}
		if info.requestID != "" {
			attrs = append(attrs, "request_id", info.requestID)
		}
		if info.route == routePlace {
			attrs = append(attrs, "candidates", info.candidates)
			if info.placement != "" {
				attrs = append(attrs, "placement", info.placement)
			}
			if info.machineID != nil {
				attrs = append(attrs, "machine_id", *info.machineID)
			}
		}
		if info.errCode != "" {
			attrs = append(attrs, "error_code", info.errCode)
		}
		s.log.Info("request", attrs...)
	}()

	switch r.URL.Path {
	// /healthz は使わない: Cloud Run の手前（Google Front End）が奪い、コンテナに届かず 404 になる（Issue #773）
	case "/health":
		info.route = routeHealth
		if r.Method != http.MethodGet {
			s.methodNotAllowed(w, info, http.MethodGet)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	case "/v1/scheduler/place-process":
		info.route = routePlace
		if r.Method != http.MethodPost {
			s.methodNotAllowed(w, info, http.MethodPost)
			return
		}
		s.handlePlace(w, r, info)
	default:
		info.errCode = codeNotFound
		writeError(w, http.StatusNotFound, codeNotFound, "見つかりません", "")
	}
}

const (
	routeHealth = "health"
	routePlace  = "place-process"
)

func (s *Server) methodNotAllowed(w http.ResponseWriter, info *reqInfo, allow string) {
	info.errCode = codeMethodNotAllowed
	w.Header().Set("Allow", allow)
	writeError(w, http.StatusMethodNotAllowed, codeMethodNotAllowed, "許可されていないメソッドです", "")
}

func (s *Server) handlePlace(w http.ResponseWriter, r *http.Request, info *reqInfo) {
	// 認証はボディを読む前に行う（未認証のリクエストにボディを読ませない）。
	if !s.authorized(r.Header.Get(SecretHeader)) {
		info.errCode = codeUnauthorized
		writeError(w, http.StatusUnauthorized, codeUnauthorized, "認証に失敗しました", "")
		return
	}
	if !isJSON(r.Header.Get("Content-Type")) {
		info.errCode = codeInvalidRequest
		writeError(w, http.StatusBadRequest, codeInvalidRequest, "Content-Type は application/json である必要があります", "")
		return
	}
	if r.ContentLength > MaxBodyBytes {
		info.errCode = codePayloadTooLarge
		writeError(w, http.StatusRequestEntityTooLarge, codePayloadTooLarge, "リクエストが大きすぎます", "")
		return
	}

	req, status, code, msg, field := decodeRequest(w, r)
	if code != "" {
		info.errCode = code
		writeError(w, status, code, msg, field)
		return
	}
	info.requestID = req.RequestID
	info.candidates = len(req.Candidates)

	resp, err := s.place(req)
	if err != nil {
		var reqErr *scheduler.RequestError
		switch {
		case errors.As(err, &reqErr):
			info.errCode = codeInvalidRequest
			writeError(w, http.StatusBadRequest, codeInvalidRequest, reqErr.Message, reqErr.Field)
		case scheduler.IsCalculationError(err):
			// カレンダー計算のメッセージには入力の値が入るので、返さず・ログにも出さない。
			info.errCode = codeCalculationFailed
			writeError(w, http.StatusUnprocessableEntity, codeCalculationFailed, "カレンダー計算に失敗しました", "")
		default:
			info.errCode = codeInternal
			s.log.Error("place failed", "route", info.route, "error_type", errorType(err))
			writeError(w, http.StatusInternalServerError, codeInternal, "内部エラーです", "")
		}
		return
	}
	info.placement = resp.Placement
	info.machineID = resp.MachineID
	writeJSON(w, http.StatusOK, resp)
}

// authorized は共有シークレット（現在・次のどちらか）に一致するかを、定数時間で比べる。
// 長さの違いが時間に出ないよう、ハッシュしてから比べる。
func (s *Server) authorized(got string) bool {
	h := sha256.Sum256([]byte(got))
	ok := 0
	for _, want := range s.secrets {
		ok |= subtle.ConstantTimeCompare(h[:], want[:])
	}
	return ok == 1
}

func isJSON(contentType string) bool {
	mt, _, err := mime.ParseMediaType(contentType)
	return err == nil && mt == "application/json"
}

// decodeRequest はボディを上限つきで読み、厳密にデコードする。失敗したときは code が空でない。
func decodeRequest(w http.ResponseWriter, r *http.Request) (req scheduler.PlaceRequest, status int, code, msg, field string) {
	body := http.MaxBytesReader(w, r.Body, MaxBodyBytes)
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()

	fail := func(err error) (scheduler.PlaceRequest, int, string, string, string) {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return scheduler.PlaceRequest{}, http.StatusRequestEntityTooLarge, codePayloadTooLarge, "リクエストが大きすぎます", ""
		}
		m, f := describeDecodeError(err)
		return scheduler.PlaceRequest{}, http.StatusBadRequest, codeInvalidRequest, m, f
	}

	if err := dec.Decode(&req); err != nil {
		return fail(err)
	}
	// ボディの後ろに余計なトークンがあれば不正。
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		if err == nil {
			return scheduler.PlaceRequest{}, http.StatusBadRequest, codeInvalidRequest, "JSON の後ろに余計なデータがあります", ""
		}
		return fail(err)
	}
	return req, 0, "", "", ""
}

// describeDecodeError はデコードの失敗を、入力の値を含めない説明にする。
func describeDecodeError(err error) (msg, field string) {
	var (
		syn  *json.SyntaxError
		typ  *json.UnmarshalTypeError
		perr *time.ParseError
	)
	switch {
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "JSON が途中で終わっています", ""
	case errors.As(err, &syn):
		return "JSON の構文が正しくありません", ""
	case errors.As(err, &typ):
		return "型が正しくありません（期待: " + typ.Type.String() + "）", typ.Field
	case errors.As(err, &perr):
		return "日時は RFC3339（タイムゾーンのオフセット付き）である必要があります", ""
	case strings.HasPrefix(err.Error(), "json: unknown field "):
		name := strings.Trim(strings.TrimPrefix(err.Error(), "json: unknown field "), `"`)
		return "未知のフィールドです", truncate(name, 64)
	default:
		return "リクエストを読み取れません", ""
	}
}

func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// errorType は err の型名。ログに入力の値を出さずに、失敗の種類だけを残すために使う。
func errorType(err error) string { return fmt.Sprintf("%T", err) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		status, b = http.StatusInternalServerError, []byte(`{"error":{"code":"internal","message":"内部エラーです"}}`)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(b, '\n'))
}

type errorBody struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Field   string `json:"field,omitempty"`
	} `json:"error"`
}

func writeError(w http.ResponseWriter, status int, code, message, field string) {
	var b errorBody
	b.Error.Code, b.Error.Message, b.Error.Field = code, message, field
	writeJSON(w, status, b)
}

// Run は ln で待ち受け、ctx が終わったら Shutdown で処理中のリクエストを待って終了する。
func Run(ctx context.Context, srv *http.Server, ln net.Listener, grace time.Duration) error {
	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(ln) }()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), grace)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
