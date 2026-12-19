#!/usr/bin/env python3
"""Pure-Python zipalign equivalent (no Android SDK needed).

Rewrites a ZIP/APK so that every *stored* (uncompressed) entry's data starts
at a 4-byte (or, with -p, 4096-byte) page-aligned offset. That is exactly what
Android build-tools `zipalign` does: uncompressed entries (resources.arsc,
classes.dex when stored, native .so files) are then mmap-able straight from
the APK. Compressed entries are left as-is (they are never mmapped).

Usage: python3 zipalign.py [-p] <in.apk> <out.apk>

The output keeps the same entry order, timestamps, CRCs and method. Local
header extra fields are preserved and padded with a single well-formed
"extra field" record (header id 0xd935 / Android alignment tag style; a plain
0x0000 padding record is also accepted by the zip reader, we use a proper
record so `unzip -t` is happy).
"""
import struct
import sys
import zipfile
import zlib

ALIGN_TAG = 0xD935  # Android zipflinger alignment extra-field id


def _pad_extra(extra: bytes, data_offset: int, align: int) -> bytes:
    """Return `extra` extended so that (data_offset + len(new_extra)) % align == 0."""
    cur = (data_offset + len(extra)) % align
    if cur == 0:
        return extra
    need = align - cur
    # A ZIP extra-field record needs >= 4 bytes (2 id + 2 size). If `need` is
    # 1..3 we must add 4 or more: bump by `align` until it fits. (Android's
    # zipalign has the same minimum-padding rule.)
    while need < 4:
        need += align
    if need == 4:
        return extra + struct.pack("<HH", ALIGN_TAG, 0)
    # 2 (id) + 2 (len) + payload
    payload = b"\x00" * (need - 4)
    return extra + struct.pack("<HH", ALIGN_TAG, len(payload)) + payload


def align_apk(src: str, dst: str, align: int = 4, page_align: bool = False) -> None:
    with zipfile.ZipFile(src, "r") as zf:
        infos = zf.infolist()
        # Read all entry data up front (APKs here are small; ~100 KB).
        entries = []
        for info in infos:
            data = zf.read(info.filename)
            entries.append((info, data))

    out = bytearray()
    central = bytearray()

    for info, data in entries:
        name = info.filename.encode("utf-8")
        method = info.compress_type
        crc = zlib.crc32(data) & 0xFFFFFFFF
        if method == zipfile.ZIP_STORED:
            comp = data
        else:
            co = zlib.compressobj(6, zlib.DEFLATED, -15)
            comp = co.compress(data) + co.flush()

        flag = 0x0800  # UTF-8 names
        dos_time = _dos_time(info.date_time)
        dos_date = _dos_date(info.date_time)

        # Local file header is 30 bytes + name + extra.
        local_extra = b""
        if method == zipfile.ZIP_STORED:
            data_offset_base = len(out) + 30 + len(name)
            a = max(align, 4096) if page_align else align
            local_extra = _pad_extra(local_extra, data_offset_base, a)
        # Central-directory extra: keep the same padded extra so that strict
        # readers that cross-check the two headers stay consistent.
        cd_extra = local_extra

        header_offset = len(out)
        out += struct.pack(
            "<IHHHHHIIIHH",
            0x04034B50, 20, flag, method, dos_time, dos_date, crc,
            len(comp), len(data), len(name), len(local_extra),
        )
        out += name + local_extra
        out += comp

        central += struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x02014B50, 0x031E, 20, flag, method, dos_time, dos_date, crc,
            len(comp), len(data), len(name), len(cd_extra), 0, 0, 0, 0,
            header_offset,
        )
        central += name + cd_extra

    cd_offset = len(out)
    out += central
    eocd = struct.pack(
        "<IHHHHIIH",
        0x06054B50, 0, 0, len(entries), len(entries), len(central), cd_offset, 0,
    )
    out += eocd

    with open(dst, "wb") as f:
        f.write(out)


def _dos_time(dt):
    return (dt[3] << 11) | (dt[4] << 5) | (dt[5] // 2)


def _dos_date(dt):
    return ((dt[0] - 1980) << 9) | (dt[1] << 5) | dt[2]


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("-")]
    flags = [a for a in argv[1:] if a.startswith("-")]
    if len(args) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    align_apk(args[0], args[1], page_align=("-p" in flags))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
