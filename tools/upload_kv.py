#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
upload_kv.py — رفع الكتالوج لـ Cloudflare KV.

بياخد data/catalog.json (نفس ملف البوت القديم) ويرفعه مقسّم:
  meta / sec:m / sec:t / sec:b / sec:w / sec:l / eps:<series_id>

التشغيل:
    export CF_ACCOUNT_ID=xxxxxxxx
    export CF_API_TOKEN=xxxxxxxx      # توكن صلاحيته Workers KV Storage Edit
    export CF_KV_NAMESPACE_ID=xxxxxxxx
    python3 tools/upload_kv.py data/catalog.json
"""
import json
import os
import sys
import urllib.request

ACC = os.environ["CF_ACCOUNT_ID"]
TOKEN = os.environ["CF_API_TOKEN"]
NS = os.environ["CF_KV_NAMESPACE_ID"]

TYP = {"movies": "movie", "series": "series", "books": "book",
       "wallpapers": "wallpaper", "live": "live"}
SHORT = {"movies": "m", "series": "t", "books": "b", "wallpapers": "w", "live": "l"}


def main(path):
    raw = json.load(open(path, encoding="utf-8"))
    bulk = []

    def add(k, v):
        bulk.append({"key": k, "value": json.dumps(v, ensure_ascii=False)})

    add("meta", {"generated_at": raw.get("generated_at"),
                 "site": raw.get("site"), "stats": raw.get("stats")})
    for name, items in (raw.get("sections") or {}).items():
        out = []
        for it in items:
            d = dict(it)
            d.setdefault("type", TYP[name])
            if not d.get("url"):
                d["url"] = d.get("page_url")
            d.pop("page_url", None)
            if name == "series":
                eps = d.pop("episodes", []) or []
                d["eps"] = len(eps)
                add("eps:%s" % d["id"], eps)
            out.append(d)
        add("sec:" + SHORT[name], out)

    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/bulk" % (ACC, NS),
        data=json.dumps(bulk).encode("utf-8"),
        headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"},
        method="PUT")
    with urllib.request.urlopen(req, timeout=120) as r:
        res = json.load(r)
    print(json.dumps(res.get("result"), ensure_ascii=False))
    return 0 if res.get("success") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "data/catalog.json"))
