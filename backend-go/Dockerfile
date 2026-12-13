# for Cloud Run（Epic #762）。ビルドの文脈は backend-go/（docker build backend-go）
#
# Go の版は go.mod に合わせる。タグを変えると OS の Debian も変わるので、コード名まで固定する
# （backend/Dockerfile と同じ考え方）。食い違いは scripts/check-backend-go-dockerfile.sh が検出する。
FROM golang:1.27.5-trixie AS build

WORKDIR /src

# 依存のダウンロードを、ソースの変更から切り離してキャッシュする。
# go.sum は依存が増えるまで存在しないので、あるときだけコピーする（go.su[m] はファイルが無ければ何にも一致しない）
COPY go.mod go.su[m] ./
RUN go mod download

COPY cmd ./cmd
COPY internal ./internal
COPY calendar ./calendar
COPY scheduler ./scheduler

# 静的な実行ファイル 1 つにする（CGO を使わないので、シェルも libc も無い実行用イメージで動く）。
# time/tzdata は calendar が埋め込んでいるので、実行用イメージに tzdata は要らない
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

# シェル・パッケージマネージャの無い最小のイメージ。タグは latest を使わない
FROM gcr.io/distroless/static-debian13:nonroot

COPY --from=build /out/server /server

# distroless の nonroot（uid 65532）。シークレット（CALC_SERVICE_SECRET）はイメージに入れず、起動時に環境変数で渡す
USER nonroot:nonroot
EXPOSE 8080

# exec 形式にする（シェルを挟むと SIGTERM が届かず、graceful shutdown が効かない）
ENTRYPOINT ["/server"]
