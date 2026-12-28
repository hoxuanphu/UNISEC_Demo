from __future__ import annotations

import ipaddress
import os
import socket
import tempfile
from collections.abc import Sequence
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID


def detect_local_ipv4_addresses() -> list[str]:
    found: list[str] = []
    seen: set[str] = set()

    def _add(addr: str) -> None:
        try:
            ip = ipaddress.IPv4Address(addr)
        except ipaddress.AddressValueError:
            return
        if ip.is_loopback or ip.is_unspecified or ip.is_link_local:
            return
        text = str(ip)
        if text not in seen:
            seen.add(text)
            found.append(text)

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 80))
            _add(sock.getsockname()[0])
    except OSError:
        pass

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, family=socket.AF_INET):
            _add(info[4][0])
    except OSError:
        pass

    return found


def _build_san_entries(extra_sans: Sequence[str]) -> list[x509.GeneralName]:
    entries: list[x509.GeneralName] = []
    seen_dns: set[str] = set()
    seen_ips: set[ipaddress.IPv4Address | ipaddress.IPv6Address] = set()

    def _add_san(raw: str) -> None:
        candidate = raw.strip()
        if not candidate:
            return
        try:
            ip = ipaddress.ip_address(candidate)
        except ValueError:
            key = candidate.lower()
            if key not in seen_dns:
                seen_dns.add(key)
                entries.append(x509.DNSName(candidate))
            return
        if ip not in seen_ips:
            seen_ips.add(ip)
            entries.append(x509.IPAddress(ip))

    _add_san("localhost")
    _add_san("127.0.0.1")
    for lan_ip in detect_local_ipv4_addresses():
        _add_san(lan_ip)
    for item in extra_sans:
        _add_san(item)
    return entries


def _write_bytes_atomic(path: Path, data: bytes, *, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".tmp-", delete=False) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        if mode is not None and os.name != "nt":
            os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def generate_local_tls_cert(
    cert_path: Path | str,
    key_path: Path | str,
    extra_sans: Sequence[str] = (),
    validity_days: int = 365,
) -> tuple[Path, Path]:
    if isinstance(validity_days, bool) or validity_days <= 0:
        raise ValueError("validity_days must be a positive integer")

    cert_file = Path(cert_path)
    key_file = Path(key_path)

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, "DEAR Local Field Server"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "DEAR Local"),
        ]
    )
    now = datetime.now(timezone.utc)
    san_entries = _build_san_entries(extra_sans)

    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=validity_days))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
            critical=False,
        )
        .sign(private_key=private_key, algorithm=hashes.SHA256())
    )

    cert_pem = cert.public_bytes(serialization.Encoding.PEM)
    key_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )

    _write_bytes_atomic(cert_file, cert_pem, mode=0o644)
    _write_bytes_atomic(key_file, key_pem, mode=0o600)
    return cert_file, key_file
