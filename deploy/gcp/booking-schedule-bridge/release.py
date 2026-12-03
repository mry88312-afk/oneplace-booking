"""在正式 VM 由管理者經 stdin 呼叫。僅操作這次 Booking 切換的候選與 Caddy 檔案。"""
import copy
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import urllib.request

TAG = "bf7827e56749"
OLD = "booking-tracking-public-c46f343581be"
NEW = "booking-core-" + TAG
OLD_PORT = "32811"
OLD_SHA = "bb4055b5cfaccd70a2a8d5f7f57bb1ce0bf547fe726fbe33e92d4bef432a45e8"
NEW_SHA = "bf7827e567498f62d0aaef6ac020ea055573e3b143643811d8ecc3f08b6017dd"
SITE = Path("/etc/caddy/sites/booking.caddy")
DIR = Path("/var/lib/oneplace/booking-core-" + TAG)

def run(*args):
    return subprocess.check_output(args, text=True).strip()

def inspect(name):
    return json.loads(run("docker", "inspect", name))[0]

class Engine(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect("/var/run/docker.sock")

def create(config):
    engine = Engine("localhost")
    engine.request("POST", "/v1.56/containers/create?name=" + NEW, json.dumps(config),
                   {"Content-Type": "application/json"})
    resp = engine.getresponse()
    if resp.status != 201:
        raise RuntimeError("建立候選失敗 HTTP " + str(resp.status))
    resp.read()
    engine.close()

def get(port, path):
    with urllib.request.urlopen("http://127.0.0.1:" + port + path, timeout=8) as r:
        return r.status, hashlib.sha256(r.read()).hexdigest()

def state():
    return SITE.read_text()

def validate_old(s):
    assert s.count("127.0.0.1:" + OLD_PORT) == 5
    assert s.count("X-OnePlace-Release c46f343581be") == 1
    assert s.count("127.0.0.1:32800") == 1

def updated(s, port):
    validate_old(s)
    return s.replace("127.0.0.1:" + OLD_PORT, "127.0.0.1:" + port).replace(
        "X-OnePlace-Release c46f343581be", "X-OnePlace-Release " + TAG)

def app_port():
    return inspect(NEW)["NetworkSettings"]["Ports"]["3000/tcp"][0]["HostPort"]

def stage(ref):
    assert re.fullmatch(r"asia-east1-docker\.pkg\.dev/oneplace-20261029/booking-control/booking-core-patch@sha256:[a-f0-9]{64}", ref)
    validate_old(state())
    old = inspect(OLD)
    assert old["State"]["Running"] and old["Image"] == "sha256:9c850bb8852485b617534ba64ab652739670e804e4e9828974adb25f4fbb46f1"
    assert run("docker", "exec", OLD, "sha256sum", "/app/dist/index.js").split()[0] == OLD_SHA
    assert run("docker", "image", "inspect", ref, "--format", "{{.Id}}")
    mount = {"Type": "image", "Source": ref, "Target": "/app/booking-core", "ReadOnly": True}
    test_mount = "type=image,source=" + ref + ",target=/app/booking-core,readonly"
    assert run("docker","run","--rm","--read-only","--network","none","--mount",test_mount,
               "--entrypoint","sha256sum",old["Image"],"/app/booking-core/index.js").split()[0] == NEW_SHA
    config = copy.deepcopy(old["Config"])
    host = copy.deepcopy(old["HostConfig"])
    assert config["User"] == "node" and host["ReadonlyRootfs"] and host["NetworkMode"] == "one824-booking"
    assert not any(e.startswith("BOOKING_RULES_SERVICE_ENABLED=") for e in config["Env"])
    config.update(Hostname="", Image=old["Image"], Cmd=["node", "/app/booking-core/index.js"])
    config["Env"].append("BOOKING_RULES_SERVICE_ENABLED=true")
    host["Mounts"] = list(host.get("Mounts") or []) + [mount]
    host["PortBindings"] = {"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":""}]}
    host["LogConfig"] = {"Type":"json-file","Config":{"max-size":"4m","max-file":"3"}}
    socket_dir = "/run/oneplace-booking-private/bridge"
    assert (Path(socket_dir)/"operations.sock").is_socket()
    host["Mounts"].append({"Type":"bind","Source":socket_dir,"Target":"/run/booking-schedule","ReadOnly":True})
    config["HostConfig"] = host
    create(config)
    try:
        run("docker", "start", NEW)
        port = app_port()
        for _ in range(20):
            try:
                get(port, "/healthz")
                break
            except OSError:
                time.sleep(1)
        for path in ["/admin","/book/checkout"]:
            assert get(port,path) == get(OLD_PORT,path)
        assert run("docker","exec",NEW,"sha256sum","/app/booking-core/index.js").split()[0] == NEW_SHA
        assert inspect(NEW)["Config"]["Env"] == config["Env"]
        probe = """const s=require('node:net').createConnection('/run/booking-schedule/operations.sock');
s.setTimeout(145000,()=>s.destroy(new Error('timeout')));
s.on('connect',()=>s.write('preview\\n'));
let v='';s.on('data',c=>v+=c);
s.on('end',()=>{const d=JSON.parse(v); for(const k of ['accepted','candidates']) if(!Number.isSafeInteger(d[k])||d[k]<0)process.exit(1);console.log(d.accepted,d.candidates)})"""
        print("專用 socket 預覽（通過、候選）",run("docker","exec",NEW,"node","-e",probe))
    except BaseException:
        run("docker","rm","-f",NEW)
        raise
    print("候選後台已驗證，連接埠",port)

def apply_config(content, expected):
    assert state() == expected
    SITE.write_text(content)
    try:
        run("caddy","validate","--config","/etc/caddy/Caddyfile")
        run("systemctl","reload","caddy")
    except BaseException:
        SITE.write_text(expected)
        run("systemctl","reload","caddy")
        raise

def activate():
    before = state()
    new = updated(before, app_port())
    DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    backup = DIR / "before.caddy"
    if backup.exists():
        assert backup.read_text() == before
    else:
        backup.write_text(before)
    assert inspect(NEW)["State"]["Running"]
    apply_config(new,before)
    try:
        check = run("curl","-fsS","--resolve","booking.oneplace.com.tw:443:127.0.0.1","-D","-","-o","/dev/null","https://booking.oneplace.com.tw/book/checkout")
        assert ("x-oneplace-release: " + TAG) in check.lower()
    except BaseException:
        apply_config(before,new)
        raise
    print("後台流量已切換",TAG)

if __name__ == "__main__":
    assert os.geteuid() == 0
    action = sys.argv[1]
    if action == "stage":
        stage(sys.argv[2])
    elif action == "activate":
        activate()
    elif action == "rollback":
        before = (DIR/"before.caddy").read_text()
        assert inspect(OLD)["State"]["Running"]
        apply_config(before, updated(before,app_port()))
        print("後台流量已回復")
    else:
        raise ValueError("請選 stage、activate 或 rollback")
