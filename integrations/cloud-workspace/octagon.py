"""Small, dependency-free MCP client for a single managed cloud workspace."""

import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent
CONFIG = ROOT / "credentials.json"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def endpoint(url):
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username
            or parsed.password or parsed.query or parsed.fragment):
        raise ValueError("Expected a direct HTTPS endpoint")
    return url


def create_config(url, **extra):
    token = secrets.token_urlsafe(48)
    config = {"url": url, "token": token, **extra}
    with os.fdopen(os.open(CONFIG, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), "w") as f:
        json.dump(config, f)
    return config


def enroll(url, callback=None):
    """Generate the credential here. Only its digest goes to the operator."""
    endpoint(url)
    if callback and urlsplit(url).netloc != urlsplit(endpoint(callback)).netloc:
        raise ValueError("Enrollment host mismatch")
    token = create_config(url)["token"]
    digest = hashlib.sha256(token.encode()).hexdigest().encode()
    if not callback:
        print(digest.decode())
        return
    with build_opener(NoRedirect).open(callback, digest, timeout=15) as response:
        if response.status != 204:
            raise RuntimeError("Enrollment failed")


def checkout(repo):
    def git(path, *args):
        return subprocess.check_output(
            ["git", "-C", str(path), *args], timeout=240,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
            stderr=subprocess.DEVNULL, text=True,
        ).strip()

    def matches(path):
        try:
            origin = git(path, "remote", "get-url", "origin").lower()
        except subprocess.CalledProcessError:
            return False
        if origin.endswith(".git"):
            origin = origin[:-4]
        # Provider-managed checkouts may have a GitHub proxy as their origin.
        return any(origin == prefix + repo.lower() for prefix in (
            "https://github.com/", "git@github.com:", "ssh://git@github.com/",
        )) or (urlsplit(origin).hostname in ("127.0.0.1", "localhost")
               and urlsplit(origin).path.endswith("/" + repo.lower()))

    current = Path.cwd()
    candidates = (current, current.parent / repo.split("/")[1], ROOT / "project")
    path = next((p for p in candidates if p.is_dir() and matches(p)), None)
    if path is None:
        path = ROOT / "project"
        if path.exists():
            raise ValueError("Unexpected checkout")
        git(ROOT, "clone", "--", "https://github.com/" + repo + ".git", str(path))
    if not matches(path) or not git(path, "rev-parse", "--verify", "HEAD"):
        raise ValueError("Wrong repository")
    return git(path, "rev-parse", "--show-toplevel")


def callback(config, action, ticket, digest=None):
    body = {"action": action, "ticket": ticket}
    headers = {"Content-Type": "application/json", "X-Octagon-Setup": "1"}
    if digest:
        body["digest"] = digest
    else:
        headers["Authorization"] = "Bearer " + config["token"]
    request = Request(endpoint(config["url"]), json.dumps(body).encode(), headers)
    with build_opener(NoRedirect).open(request, timeout=20) as response:
        if json.load(response).get("ok") is not True:
            raise RuntimeError("Enrollment failed")


def prepare(url, attempt, ticket, repo):
    endpoint(url)
    if CONFIG.is_symlink():
        raise ValueError("Unexpected credential file")
    if CONFIG.exists():
        config = json.loads(CONFIG.read_text())
        if (config.get("attempt"), config["url"], config.get("repo")) != (attempt, url, repo):
            raise ValueError("Workspace already paired")
    else:
        config = create_config(url, attempt=attempt, repo=repo, project=checkout(repo))
    callback(config, "prepare", ticket, hashlib.sha256(config["token"].encode()).hexdigest())


def confirm(attempt, ticket, actor, role, team):
    config = json.loads(CONFIG.read_text())
    if config.get("attempt") != attempt or not Path(config["project"]).is_dir():
        raise ValueError("Wrong workspace")
    callback(config, "verify", ticket)
    identity = call("get_identity", {})
    channels = call("list_channels", {})["channels"]
    if (identity["id"] != actor or identity["role"] != role or
            not any(c["id"] == team and actor in c["members"] for c in channels)):
        raise ValueError("Unexpected project identity")
    callback(config, "ready", ticket)
    print("Octagon identity and channel verified")


def rpc(method, params, number=None):
    config = json.loads(CONFIG.read_text())
    body = {"jsonrpc": "2.0", "method": method, "params": params}
    if number is not None:
        body["id"] = number
    request = Request(endpoint(config["url"]), json.dumps(body).encode(), headers={
        "Authorization": "Bearer " + config["token"],
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-06-18",
    })
    with build_opener(NoRedirect).open(request, timeout=50) as response:
        if number is None:
            return
        if response.headers.get_content_type() == "text/event-stream":
            for line in response:
                if line.startswith(b"data:"):
                    result = json.loads(line[5:])
                    if result.get("id") == number:
                        break
            else:
                raise RuntimeError("No matching MCP response")
        else:
            result = json.load(response)
        if result.get("id") != number or "result" not in result:
            raise RuntimeError("MCP request failed")
        return result["result"]


def call(name, args):
    rpc("initialize", {
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "octagon-cloud", "version": "1.0"},
    }, 1)
    rpc("notifications/initialized", {})
    if name == "list_tools":
        result = rpc("tools/list", {}, 2)
    else:
        result = rpc("tools/call", {"name": name, "arguments": args}, 2)
        if result.get("isError"):
            raise RuntimeError("Octagon rejected the tool call")
        result = result["structuredContent"]
    return result


def main():
    if sys.argv[1:] == ["--digest"]:
        token = json.loads(CONFIG.read_text())["token"]
        print(hashlib.sha256(token.encode()).hexdigest())
        return
    if sys.argv[1:] == ["--project"]:
        print(json.loads(CONFIG.read_text())["project"])
        return
    if len(sys.argv) == 6 and sys.argv[1] == "--prepare":
        return prepare(*sys.argv[2:])
    if len(sys.argv) == 7 and sys.argv[1] == "--confirm":
        return confirm(*sys.argv[2:])
    if len(sys.argv) in (3, 4) and sys.argv[1] == "--enroll":
        return enroll(*sys.argv[2:])
    if len(sys.argv) not in (2, 3):
        raise ValueError("Use octagon.py TOOL [JSON]")
    print(json.dumps(call(sys.argv[1], json.loads(sys.argv[2]) if len(sys.argv) == 3 else {})))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit("Octagon request failed: " + type(exc).__name__ + " " + str(getattr(exc, "code", "")))
