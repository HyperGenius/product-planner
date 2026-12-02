"""zip 添付から注文書の PDF を取り出す処理の単体テスト（Issue #724）。"""

import io
import zipfile

import pytest
from app.services import zip_attachment_service
from app.services.zip_attachment_service import (
    ZipExtractionError,
    expand_zip_attachments,
    extract_pdfs_from_zip,
    is_zip_attachment,
)


def _zip(
    entries: list[tuple[str, bytes]], *, encrypted: set[str] | None = None
) -> bytes:
    """entries を詰めた zip を作る。encrypted の名前は暗号化フラグだけを立てる。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            archive.writestr(name, data)
    raw = bytearray(buffer.getvalue())
    # zipfile は暗号化した zip を書けないので、読み手が見るセントラルディレクトリの
    # 汎用フラグ（オフセット 8）に暗号化のビットだけを立てる
    offset = raw.find(b"PK\x01\x02")
    while offset != -1:
        name_length = int.from_bytes(raw[offset + 28 : offset + 30], "little")
        name = bytes(raw[offset + 46 : offset + 46 + name_length]).decode()
        if encrypted and name in encrypted:
            raw[offset + 8] |= 0x1
        offset = raw.find(b"PK\x01\x02", offset + 46)
    return bytes(raw)


def _zip_with_cp932_name(name: str, data: bytes) -> bytes:
    """UTF-8 のフラグ無しで、ファイル名を cp932 のバイト列で持つ zip を作る（WinZip が作る形）。

    zipfile は ASCII 以外の名前に UTF-8 のフラグを付けて書くため、同じ長さの ASCII の
    仮の名前で書いてから、ヘッダーの名前のバイト列を cp932 に置き換える。
    """
    encoded = name.encode("cp932")
    placeholder = "A" * (len(encoded) - len(".pdf")) + ".pdf"
    raw = _zip([(placeholder, data)])
    assert (
        raw.count(placeholder.encode()) == 2
    )  # ローカルヘッダーとセントラルディレクトリ
    return raw.replace(placeholder.encode(), encoded)


class TestIsZipAttachment:
    @pytest.mark.parametrize(
        ("filename", "content_type", "expected"),
        [
            ("WinZip Compressed Attachments.zip", "application/octet-stream", True),
            ("ORDERS.ZIP", None, True),
            ("orders", "application/zip", True),
            ("orders", "application/x-zip-compressed", True),
            ("order.pdf", "application/pdf", False),
            ("", "application/octet-stream", False),
            (None, None, False),
        ],
    )
    def test_detects_zip_by_content_type_or_extension(
        self, filename, content_type, expected
    ):
        assert is_zip_attachment(filename, content_type) is expected


class TestExtractPdfsFromZip:
    def test_extracts_pdfs_in_archive_order_and_ignores_other_files(self):
        data = _zip(
            [
                ("b_order.pdf", b"%PDF-B"),
                ("memo.txt", b"hello"),
                ("folder/", b""),
                ("folder/a_order.PDF", b"%PDF-A"),
                ("nested.zip", _zip([("inner.pdf", b"%PDF-INNER")])),
            ]
        )

        pdfs = extract_pdfs_from_zip(data)

        # 入れ子の zip は展開しない。フォルダの中のファイルは名前だけを使う
        assert [(p.filename, p.data) for p in pdfs] == [
            ("b_order.pdf", b"%PDF-B"),
            ("a_order.PDF", b"%PDF-A"),
        ]

    def test_reads_cp932_filename_without_utf8_flag(self):
        data = _zip_with_cp932_name("注文書.pdf", b"%PDF-SJIS")

        pdfs = extract_pdfs_from_zip(data)

        assert [p.filename for p in pdfs] == ["注文書.pdf"]
        assert pdfs[0].data == b"%PDF-SJIS"

    def test_reads_utf8_flagged_filename(self):
        data = _zip([("内示注文書.pdf", b"%PDF-UTF8")])

        assert [p.filename for p in extract_pdfs_from_zip(data)] == ["内示注文書.pdf"]

    def test_path_components_are_dropped_from_filename(self):
        data = _zip([("../../etc/order.pdf", b"%PDF-1")])

        assert [p.filename for p in extract_pdfs_from_zip(data)] == ["order.pdf"]

    def test_skips_encrypted_members(self):
        data = _zip(
            [("secret.pdf", b"%PDF-X"), ("plain.pdf", b"%PDF-Y")],
            encrypted={"secret.pdf"},
        )

        assert [p.filename for p in extract_pdfs_from_zip(data)] == ["plain.pdf"]

    def test_raises_when_only_encrypted_pdfs(self):
        data = _zip([("secret.pdf", b"%PDF-X")], encrypted={"secret.pdf"})

        with pytest.raises(ZipExtractionError):
            extract_pdfs_from_zip(data)

    def test_raises_when_no_pdf(self):
        with pytest.raises(ZipExtractionError):
            extract_pdfs_from_zip(_zip([("memo.txt", b"hello")]))

    @pytest.mark.parametrize("data", [b"", b"not a zip", b"PK\x03\x04broken"])
    def test_raises_when_not_a_readable_zip(self, data):
        with pytest.raises(ZipExtractionError):
            extract_pdfs_from_zip(data)

    def test_raises_when_too_many_members(self, monkeypatch):
        monkeypatch.setattr(zip_attachment_service, "MAX_ZIP_MEMBERS", 2)
        data = _zip([(f"{i}.pdf", b"%PDF") for i in range(3)])

        with pytest.raises(ZipExtractionError):
            extract_pdfs_from_zip(data)

    def test_raises_when_a_pdf_exceeds_size_limit(self, monkeypatch):
        """宣言値ではなく、実際に展開したバイト数で上限を確かめる（zip 爆弾）。"""
        monkeypatch.setattr(zip_attachment_service, "MAX_PDF_BYTES", 10)
        # よく圧縮される中身にして、圧縮後のサイズは小さく展開後だけが大きい形にする
        data = _zip([("ok.pdf", b"%PDF"), ("big.pdf", b"0" * 1000)])

        with pytest.raises(ZipExtractionError):
            extract_pdfs_from_zip(data)

    def test_raises_when_total_size_exceeds_limit(self, monkeypatch):
        monkeypatch.setattr(zip_attachment_service, "MAX_ZIP_TOTAL_BYTES", 15)
        data = _zip([("a.pdf", b"%PDF-AAAA"), ("b.pdf", b"%PDF-BBBB")])

        with pytest.raises(ZipExtractionError):
            extract_pdfs_from_zip(data)


class TestExpandZipAttachments:
    def test_replaces_zip_with_its_pdfs_in_place(self):
        attachments = [
            {
                "filename": "direct.pdf",
                "content_type": "application/pdf",
                "data": b"%PDF-D",
            },
            {
                "filename": "WinZip Compressed Attachments.zip",
                "content_type": "application/octet-stream",
                "data": _zip([("a.pdf", b"%PDF-A"), ("b.pdf", b"%PDF-B")]),
            },
            {"filename": "memo.txt", "content_type": "text/plain", "data": b"hello"},
        ]

        expanded, failed = expand_zip_attachments(attachments)

        assert [(a["filename"], a["content_type"], a["data"]) for a in expanded] == [
            ("direct.pdf", "application/pdf", b"%PDF-D"),
            ("a.pdf", "application/pdf", b"%PDF-A"),
            ("b.pdf", "application/pdf", b"%PDF-B"),
            ("memo.txt", "text/plain", b"hello"),
        ]
        assert failed == []

    def test_keeps_unreadable_zip_as_is_and_reports_it(self):
        broken = {
            "filename": "broken.zip",
            "content_type": "application/zip",
            "data": b"not a zip",
        }

        expanded, failed = expand_zip_attachments([broken])

        assert expanded == [broken]
        assert failed == [broken]
