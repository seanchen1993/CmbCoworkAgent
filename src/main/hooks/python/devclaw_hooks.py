"""Host functions available to DevClaw command hooks (Python 3 standard library)."""

import http.client
import json
import os
import socket


def _call(name, args):
    port = os.environ.get("DEVCLAW_HOOK_PORT")
    token = os.environ.get("DEVCLAW_HOOK_TOKEN")
    if not port or not token:
        return {"ok": False, "reason": "bridge_unavailable"}
    try:
        body = json.dumps({"idOrAlias": name, "args": args}, allow_nan=False,
                          ensure_ascii=False).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        return {"ok": False, "reason": "invalid_input"}

    conn = None
    try:
        conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=12)
        conn.request("POST", "/call", body, {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json"
        })
        response = conn.getresponse()
        if response.status == 200:
            return json.load(response)["result"]
        if response.status == 413:
            return {"ok": False, "reason": "invalid_input"}
    except (TimeoutError, socket.timeout):
        return {"ok": False, "reason": "timeout"}
    except (OSError, http.client.HTTPException, ValueError, OverflowError, KeyError):
        pass
    finally:
        if conn is not None:
            conn.close()
    return {"ok": False, "reason": "bridge_unavailable"}


def decide(state, questions, timeout_ms=None):
    """Evaluate up to 12 named questions. The caller decides how to use answers."""
    args = {"state": state, "questions": questions}
    if timeout_ms is not None:
        args["timeoutMs"] = timeout_ms
    return _call("decide", args)


def get_changed_diff(files=None):
    """Read changes relative to HEAD for all or some of this turn's paths."""
    return _call("get_changed_diff", {} if files is None else {"files": files})
