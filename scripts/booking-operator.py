"""以本人的 Google 登入操作 Booking 業務介面。"""
import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

ORIGIN = "https://booking-operations-522022301929.asia-east1.run.app"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", help="rules、preview、recompute 或 Booking 業務名稱，例如 outreach.updateRule")
    parser.add_argument("--input", type=Path, help="操作參數的 UTF-8 JSON 檔")
    args = parser.parse_args()
    paths = {"rules": "/v1/rules/view", "preview": "/v1/schedule/preview", "recompute": "/v1/schedule/recompute"}
    if args.operation not in paths:
        import re
        if not re.fullmatch(r"(booking|outreach|messaging)\.[A-Za-z][A-Za-z0-9]*", args.operation):
            parser.error("請提供有效的 Booking 業務名稱")
    gcloud = shutil.which("gcloud.cmd") or shutil.which("gcloud")
    if not gcloud:
        parser.error("請先安裝 Google Cloud CLI 並用自己的 Google 帳號登入")
    result = subprocess.run([gcloud, "auth", "print-identity-token"], capture_output=True, text=True)
    if result.returncode or not result.stdout.strip():
        parser.exit(1, "請先以自己的 Google 帳號執行 gcloud auth login\n")
    path = paths.get(args.operation, "/v1/operations/" + args.operation)
    method = "GET" if args.operation == "rules" else "POST"
    body = None
    if method == "POST":
        value = json.loads(args.input.read_text(encoding="utf-8-sig")) if args.input else {}
        body = json.dumps(value, ensure_ascii=False).encode()
    request = Request(ORIGIN + path, data=body, method=method,
                      headers={"Authorization": "Bearer " + result.stdout.strip(), "Content-Type": "application/json"})
    try:
        with build_opener(NoRedirect()).open(request, timeout=150) as response:
            print(json.dumps(json.load(response), ensure_ascii=False, indent=2))
    except HTTPError as exc:
        parser.exit(1, f"Booking 回應 HTTP {exc.code}，請核對登入身分、操作名稱及參數。\n")
    except URLError:
        parser.exit(1, "無法連上 Booking 業務入口。\n")


if __name__ == "__main__":
    main()
