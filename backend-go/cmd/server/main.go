// Command server は PlaceProcess を HTTP で公開する（Cloud Run 向け。Issue #767）。
package main

import (
	"context"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/HyperGenius/product-planner/backend-go/internal/server"
)

// shutdownGrace は SIGTERM を受けてから、処理中のリクエストを待つ時間（Cloud Run の猶予に収まる値）。
const shutdownGrace = 10 * time.Second

func main() {
	logger := server.NewLogger(os.Stdout)

	cfg, err := server.LoadConfig(os.Getenv)
	if err != nil {
		logger.Error("設定が正しくないため起動しません", "error", err.Error())
		os.Exit(1)
	}
	srv, err := server.New(cfg, logger)
	if err != nil {
		logger.Error("サーバーを作れません", "error", err.Error())
		os.Exit(1)
	}

	ln, err := net.Listen("tcp", ":"+cfg.Port)
	if err != nil {
		logger.Error("待ち受けに失敗しました", "error", err.Error())
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	logger.Info("起動しました", "port", cfg.Port)
	if err := server.Run(ctx, srv.HTTPServer(""), ln, shutdownGrace); err != nil {
		logger.Error("異常終了しました", "error", err.Error())
		os.Exit(1)
	}
	logger.Info("終了しました")
}
