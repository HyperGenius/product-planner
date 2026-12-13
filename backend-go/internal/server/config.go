// Package server は PlaceProcess を HTTP で公開する（Issue #767）。
// 認証・ボディの上限・エラーの対応・ログは docs/features/go-compute-service-design.md の決定に従う。
package server

import (
	"errors"
	"fmt"
	"strconv"
)

// 設定の環境変数。
const (
	EnvSecret     = "CALC_SERVICE_SECRET"      // 現在の共有シークレット（必須）
	EnvSecretNext = "CALC_SERVICE_SECRET_NEXT" // ローテーション用の次の値（任意）
	EnvPort       = "PORT"                     // Cloud Run が渡す。未設定なら 8080
)

// MinSecretLength は共有シークレットの最小の長さ（文字数）。
const MinSecretLength = 32

// Config はサーバーの設定。
type Config struct {
	Secret     string
	SecretNext string
	Port       string
}

// LoadConfig は環境変数から設定を作る。シークレットが未設定・短すぎるときはエラーにする
// （認証なしで公開されないように、起動を失敗させる）。getenv は os.Getenv を渡す。
func LoadConfig(getenv func(string) string) (Config, error) {
	c := Config{
		Secret:     getenv(EnvSecret),
		SecretNext: getenv(EnvSecretNext),
		Port:       getenv(EnvPort),
	}
	if c.Port == "" {
		c.Port = "8080"
	}
	if n, err := strconv.Atoi(c.Port); err != nil || n < 1 || n > 65535 {
		return Config{}, fmt.Errorf("%s は 1〜65535 の数値である必要があります", EnvPort)
	}
	if c.Secret == "" {
		return Config{}, fmt.Errorf("%s が未設定です", EnvSecret)
	}
	// シークレットの値そのものはエラーに入れない。
	if len(c.Secret) < MinSecretLength {
		return Config{}, fmt.Errorf("%s は %d 文字以上である必要があります", EnvSecret, MinSecretLength)
	}
	if c.SecretNext != "" && len(c.SecretNext) < MinSecretLength {
		return Config{}, fmt.Errorf("%s は %d 文字以上である必要があります（使わないなら空に）", EnvSecretNext, MinSecretLength)
	}
	return c, nil
}

// errNotConfigured は Config が空のまま使われたことを表す（プログラムの誤り）。
var errNotConfigured = errors.New("server: Secret が空です")
