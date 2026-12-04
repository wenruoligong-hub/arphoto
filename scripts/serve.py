"""Process entry point that binds only loopback and the selected Wi-Fi IP."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from hashlib import sha256
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import socket
import sys
import threading
from uuid import NAMESPACE_URL, uuid5

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
TLS = ROOT / "data/tls"
CONNECT = ROOT / "data/connect"


def sockets(ip, port):
    for candidate in (port, 0):
        bound = []
        try:
            for address in ("127.0.0.1", ip):
                sock = socket.socket()
                bound.append(sock)
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind((address, candidate))
                candidate = sock.getsockname()[1]
            return bound, candidate
        except OSError:
            for sock in bound:
                sock.close()
    raise RuntimeError("Could not bind the HTTPS service on loopback and Wi-Fi")


def certificate_profile(cert: bytes):
    fingerprint = sha256(cert).hexdigest()
    parent = {
        "PayloadType": "Configuration",
        "PayloadVersion": 1,
        "PayloadIdentifier": "local.spatial-photo.ca",
        "PayloadUUID": str(uuid5(NAMESPACE_URL, f"spatial-photo:{fingerprint}")),
        "PayloadDisplayName": "Spatial Photo LAN CA",
        "PayloadDescription": "Root certificate used for Spatial Photo on the local Wi-Fi network.",
        "PayloadOrganization": "Spatial Photo",
        "PayloadRemovalDisallowed": False,
    }
    root = {
        "PayloadType": "com.apple.security.root",
        "PayloadVersion": 1,
        "PayloadIdentifier": "local.spatial-photo.ca.certificate",
        "PayloadUUID": str(uuid5(NAMESPACE_URL, f"spatial-photo:certificate:{fingerprint}")),
        "PayloadDisplayName": "Spatial Photo Root CA",
        "PayloadCertificateFileName": "spatial-photo-ca.cer",
        "PayloadContent": cert,
    }
    return plistlib.dumps({**parent, "PayloadContent": [root]})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("ip")
    args = parser.parse_args()
    ip = str(ipaddress.IPv4Address(args.ip))
    if not ipaddress.ip_address(ip).is_private or ipaddress.ip_address(ip).is_loopback:
        parser.error("Select a private Wi-Fi IPv4 address")
    env = os.environ
    env["SPATIAL_HOSTS"] = f"localhost,127.0.0.1,{ip}"
    env["SPATIAL_PAIR_CODE"] = (TLS / "pairing.txt").read_text().strip()
    listeners, port = sockets(ip, int(env.get("SPATIAL_PORT", "8443")))
    ca = (TLS / "spatial-photo-ca.cer").read_bytes()
    profile = certificate_profile(ca)
    profile_name = "spatial-photo-ca.mobileconfig"
    (TLS / profile_name).write_bytes(profile)
    downloads = {
        f"/{profile_name}": (profile, "application/x-apple-aspen-config"),
        "/spatial-photo-ca.cer": (ca, "application/x-x509-ca-cert"),
    }

    class CertificateServer(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in downloads or self.headers.get("Host") != f"{ip}:{self.server.server_port}":
                self.send_error(404)
                return
            content, media_type = downloads[self.path]
            self.send_response(200)
            self.send_header("Content-Type", media_type)
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(content)

    try:
        ca_server = ThreadingHTTPServer((ip, int(env.get("SPATIAL_CA_PORT", "8764"))), CertificateServer)
    except OSError:
        ca_server = ThreadingHTTPServer((ip, 0), CertificateServer)
    threading.Thread(target=ca_server.serve_forever, daemon=True).start()
    local = f"https://127.0.0.1:{port}"
    mobile = f"https://{ip}:{port}"
    os.environ["SPATIAL_MOBILE_ORIGIN"] = mobile
    state = {
        "pid": os.getpid(), "local": local, "mobile": mobile,
        "certificate": f"http://{ip}:{ca_server.server_port}/{profile_name}",
        "certificate_sha256": sha256(ca).hexdigest(),
    }
    import qrcode
    import uvicorn
    qr = qrcode.QRCode(box_size=8, border=4)
    qr.add_data(f"{mobile}/#pair={env['SPATIAL_PAIR_CODE']}")
    qr.make_image().save(CONNECT / "iphone-qr.png")
    qr_ca = qrcode.make(state["certificate"])
    qr_ca.save(CONNECT / "certificate-qr.png")
    temporary = CONNECT / "server.tmp"
    temporary.write_text(json.dumps(state))
    temporary.replace(CONNECT / "server.json")

    config = uvicorn.Config("backend.app.main:create_app", factory=True, proxy_headers=False,
                            ssl_certfile=str(TLS / "server.pem"),
                            ssl_keyfile=str(TLS / "server-key.pem"), access_log=False)
    try:
        uvicorn.Server(config).run(sockets=listeners)
    finally:
        ca_server.shutdown()
        ca_server.server_close()


if __name__ == "__main__":
    main()
