"""只代理 Booking 排程的固定操作。systemd 持有監聽 socket，正式身分只在宿主使用。"""
import json
import os
import socket
import urllib.parse
import urllib.request

ORIGIN = "https://booking-recompute-522022301929.asia-east1.run.app"
METADATA = "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/identity"
PATHS = {b"preview\n": "/v1/schedule/preview", b"recompute\n": "/v1/schedule/recompute"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def invoke(path):
    # 不使用宿主的 HTTP 代理，避免將身分送到第三方。
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    query = urllib.parse.urlencode({"audience": ORIGIN})
    identity = urllib.request.Request(METADATA + "?" + query, headers={"Metadata-Flavor": "Google"})
    with http.open(identity, timeout=4) as response:
        if response.headers.get("Metadata-Flavor") != "Google":
            raise ValueError("metadata")
        token = response.read(16385).decode("ascii").strip()
        if not token or len(token) > 16384:
            raise ValueError("identity")
    request = urllib.request.Request(ORIGIN + path, data=b"{}", headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + token})
    with http.open(request, timeout=140) as response:
        data = json.loads(response.read(4097))
    fields = ("accepted", "candidates") if path == PATHS[b"preview\n"] else ("inserted",)
    if any(type(data.get(key)) is not int or data[key] < 0 for key in fields):
        raise ValueError("response")
    return {key: data[key] for key in fields}


def handle(conn, call):
    conn.settimeout(3)
    with conn.makefile("rb") as stream:
        path = PATHS.get(stream.readline(12))
    if path is None:
        result = {"error": "UNKNOWN_OPERATION"}
    else:
        try:
            result = call(path)
        except Exception:
            result = {"error": "BOOKING_OPERATION_FAILED"}
    conn.sendall(json.dumps(result).encode() + b"\n")


def main():
    if int(os.environ["LISTEN_PID"]) != os.getpid() or os.environ["LISTEN_FDS"] != "1":
        raise RuntimeError("需要 systemd 的專用 socket")
    with socket.socket(fileno=3) as listener:
        while True:
            conn, _ = listener.accept()
            with conn:
                try:
                    handle(conn, invoke)
                except OSError:
                    pass


if __name__ == "__main__":
    main()
