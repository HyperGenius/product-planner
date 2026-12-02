"""メールに添付された zip から注文書の PDF を取り出す（Issue #724）。

社内の PC でメール送信時に添付を自動で zip にまとめる設定（WinZip）が有効だと、受け取った
注文書の PDF が zip に入って届く。取り込み（`gmail_service._process_message()`）は zip の中の
PDF を、メールに直接添付された PDF と同じく1ファイル1ステージング行にする（Issue #384 と同じ扱い）。

zip はメールの外部入力なので、次のように扱う。
- 中のファイル数・展開後のサイズに上限を設け、宣言値ではなく実際に読んだバイト数で確かめる（zip 爆弾）
- 入れ子の zip・暗号化されたファイル・PDF 以外は取り出さない
- 中のファイル名はステージング行の `original_filename` にだけ使う（Storage のキーは
  `attachment_service._safe_filename()` が UUID で作るので、`../` 等が入っていても使われない）
- ファイル名は UTF-8 のフラグが無ければ cp932（Windows の日本語ファイル名）で読む
"""

import io
import posixpath
import zipfile
import zlib
from dataclasses import dataclass
from typing import Any

from app.services.pdf_text_service import MAX_PDF_BYTES

# 添付の content-type が zip を表すもの。WinZip は application/octet-stream で送ってくるため、
# 拡張子 .zip でも判定する
ZIP_CONTENT_TYPES = frozenset(
    {
        "application/zip",
        "application/x-zip",
        "application/x-zip-compressed",
        "multipart/x-zip",
    }
)

# 1つの zip から取り出すファイル数・展開後の合計バイト数の上限。注文書をまとめた zip は
# 数件〜十数件（実物は合計 1MB 未満）なので余裕を持たせる。展開した PDF はステージングまで
# メモリに載るので、合計は本番のメモリ（512MB、Issue #660）に収まる大きさにする。
# 1ファイルの上限は PDF の上限（MAX_PDF_BYTES）
MAX_ZIP_MEMBERS = 50
MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024

_PDF_CONTENT_TYPE = "application/pdf"
_READ_CHUNK = 64 * 1024
# 壊れた zip・未対応の圧縮方式を読んだときに zipfile / zlib が送出しうる例外
_ZIP_READ_ERRORS = (
    zipfile.BadZipFile,
    zipfile.LargeZipFile,
    NotImplementedError,
    EOFError,
    OSError,
    ValueError,
    zlib.error,
)


class ZipExtractionError(Exception):
    """zip から PDF を1件も取り出せなかった（壊れている・上限を超える・暗号化・PDF が無い）。"""


@dataclass(frozen=True)
class ExtractedPdf:
    filename: str
    data: bytes


def is_zip_attachment(filename: str | None, content_type: str | None) -> bool:
    """添付が zip か（content-type か拡張子で判定する）。"""
    if content_type and content_type.lower() in ZIP_CONTENT_TYPES:
        return True
    return bool(filename) and str(filename).lower().endswith(".zip")


def _open_zip(data: bytes) -> zipfile.ZipFile:
    """ファイル名を cp932 で読んで開く。cp932 で読めない名前があれば既定（cp437）で開く。

    UTF-8 のフラグが付いた名前は metadata_encoding によらず UTF-8 で読まれる。
    """
    try:
        return zipfile.ZipFile(io.BytesIO(data), metadata_encoding="cp932")
    except UnicodeDecodeError:
        return zipfile.ZipFile(io.BytesIO(data))


def _read_member(archive: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int) -> bytes:
    """メンバーを読み、実際のサイズが limit を超えたら ZipExtractionError にする。

    `ZipInfo.file_size` は zip に書かれた宣言値なので信用せず、読んだバイト数で確かめる。
    """
    buffer = bytearray()
    with archive.open(info) as member:
        while True:
            chunk = member.read(_READ_CHUNK)
            if not chunk:
                break
            buffer.extend(chunk)
            if len(buffer) > limit:
                raise ZipExtractionError("zip member exceeds size limit")
    return bytes(buffer)


def extract_pdfs_from_zip(data: bytes) -> list[ExtractedPdf]:
    """zip に入っている PDF を、zip の中の順に取り出す。

    PDF を1件も取り出せなければ ZipExtractionError を送出する。上限を超える zip は、
    途中まで取り出した分も含めて取り込まない（一部だけ起票すると残りに気づけない）。
    """
    try:
        archive = _open_zip(data)
    except _ZIP_READ_ERRORS as exc:
        raise ZipExtractionError("not a readable zip") from exc

    with archive:
        members = [info for info in archive.infolist() if not info.is_dir()]
        if len(members) > MAX_ZIP_MEMBERS:
            raise ZipExtractionError("too many zip members")

        pdfs: list[ExtractedPdf] = []
        total = 0
        for info in members:
            name = posixpath.basename(info.filename.replace("\\", "/"))
            if not name.lower().endswith(".pdf"):
                continue
            if info.flag_bits & 0x1:
                # 暗号化されたファイルはパスワードが無いと読めない
                continue
            try:
                content = _read_member(
                    archive, info, min(MAX_PDF_BYTES, MAX_ZIP_TOTAL_BYTES - total)
                )
            except _ZIP_READ_ERRORS as exc:
                raise ZipExtractionError("zip member is unreadable") from exc
            total += len(content)
            pdfs.append(ExtractedPdf(filename=name, data=content))

    if not pdfs:
        raise ZipExtractionError("no pdf in zip")
    return pdfs


def expand_zip_attachments(
    attachments: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """添付のうち zip を中の PDF に置き換える。

    返り値は (zip を展開した後の添付, PDF を取り出せなかった zip)。展開した PDF は
    `{"filename", "content_type": "application/pdf", "data"}` の形で、元の zip の位置に入る。
    取り出せなかった zip は元の添付のまま残す（呼び出し側で従来どおり扱えるように）。
    """
    expanded: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    for attachment in attachments:
        if not is_zip_attachment(
            attachment.get("filename"), attachment.get("content_type")
        ):
            expanded.append(attachment)
            continue
        try:
            pdfs = extract_pdfs_from_zip(attachment["data"])
        except ZipExtractionError:
            failed.append(attachment)
            expanded.append(attachment)
            continue
        expanded.extend(
            {
                "filename": pdf.filename,
                "content_type": _PDF_CONTENT_TYPE,
                "data": pdf.data,
            }
            for pdf in pdfs
        )
    return expanded, failed
