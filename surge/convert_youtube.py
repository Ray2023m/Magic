#!/usr/bin/env python3
"""把 TomCatXue/MyCookieCenter 的 Loon YouTube_Ad 插件自动转化成 Surge 模块。

上游: https://github.com/TomCatXue/MyCookieCenter/blob/main/loon/YouTube_Ad.plugin
输出: surge/modules/YouTube.sgmodule（固定文件名，版本号写在模块 #!name 里）

转化规则（机械转换，不改上游脚本本身）:
- [Argument] switch/select -> #!arguments / #!arguments-desc
- [Rule] 原样保留，丢弃 Surge 不支持的 PROTOCOL,QUIC 一条（UDP 443 已覆盖）
- [Rewrite] request reject -> [URL Rewrite] _ reject；
  Alt-Svc 响应头剥离 Surge 无对应写法，直接丢弃：Surge 对命中 MITM
  hostname 的 QUIC 默认自动拦截（auto-quic-block），另有 [Rule] 的
  UDP 443 REJECT 兜底。不要用 force-http-engine-hosts:443 代替，
  那会让 Surge 把 443 的 TLS 连接当明文 HTTP 处理，干扰 MITM
- [Script] request/response -> Surge http-request/http-response，
  参数 {${x}} -> argument JSON（select 型加引号，switch 型原样）
- [MitM] hostname -> [MITM] %APPEND%（丢弃 rr* 这类 Surge 不支持的通配，已被 *.googlevideo.com 覆盖）
- script-path 的 ?v= 换成本脚本对上游 JS 内容算的 sha256 前 8 位：
  上游只改 JS 没 bump 插件版本时，模块也会变，Surge 会重新拉脚本

上游结构大改（解析不到脚本/版本/参数对不上）时直接报错退出，不产出坏模块。
输出不含生成时间戳：上游没变，输出逐字节不变，工作流就不会空提交。

--skip-if-unchanged（工作流用）：先算上游插件 + 其引用 JS 的内容哈希，
与 surge/youtube-upstream.sha256 里记录的已同步哈希比对；相同说明上游
没更新，直接跳过不转化；不同才转化，并把新哈希写回记录文件一并提交。
"""

import argparse
import hashlib
import re
import sys
import time
import urllib.request
from pathlib import Path

UPSTREAM_URL = (
    "https://raw.githubusercontent.com/TomCatXue/MyCookieCenter/"
    "main/loon/YouTube_Ad.plugin"
)
MODULE_NAME = "YouTube.sgmodule"
OLD_MODULE_GLOB = "YouTube.AdBlock.TomCatXue-v*.sgmodule"  # 旧带版本号文件名，清理用
HASH_NAME = "youtube-upstream.sha256"  # 已同步上游内容哈希，脚本同级目录

_fetch_cache = {}


def fetch(url: str) -> bytes:
    if url in _fetch_cache:
        return _fetch_cache[url]
    last_err = None
    for attempt in range(3):  # 拉取抖动重试，别一次失败就整条工作流挂掉
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "youtube-surge-sync"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
            _fetch_cache[url] = data
            return data
        except Exception as e:
            last_err = e
            if attempt < 2:
                time.sleep(5 * (attempt + 1))
    raise last_err


def upstream_hash(plugin_bytes: bytes, hash_scripts: bool = True) -> str:
    """上游内容哈希：插件文件本身 + 其 [Script] 引用的 JS 内容。

    上游只改 JS 没 bump 插件版本也算更新；插件注释之类无关改动也会
    触发一次转化，转化结果不变时只更新哈希记录，不会空提交模块。
    """
    h = hashlib.sha256(plugin_bytes)
    if hash_scripts:
        text = plugin_bytes.decode("utf-8")
        urls = sorted({u.split("?")[0] for u in
                       re.findall(r'script\("(https?://[^"]+)"', text)})
        for url in urls:
            h.update(url.encode("utf-8"))
            h.update(fetch(url))
    return h.hexdigest()


def fail(msg: str) -> None:
    print(f"转化失败: {msg}", file=sys.stderr)
    sys.exit(1)


def parse_plugin(text: str) -> dict:
    meta, sections, current = {}, {}, None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("#!"):
            m = re.match(r"#!(\w+)\s*=\s*(.*)", line)
            if m:
                meta[m.group(1)] = m.group(2).strip()
            continue
        m = re.match(r"\[(\w+)\]", line)
        if m:
            current = m.group(1)
            sections.setdefault(current, [])
            continue
        if current and line and not line.startswith("#"):
            sections[current].append(line)
    return {"meta": meta, "sections": sections}


def parse_arguments(lines: list) -> list:
    args = []
    for line in lines:
        m = re.match(r"(\w+)\s*=\s*(switch|select)\s*,\s*(.+)", line)
        if not m:
            fail(f"[Argument] 无法解析: {line}")
        name, kind, rest = m.groups()
        # rest 形如: false, true, tag=..., desc=...  或  "zh-CN", "zh-CN", "en-US", tag=..., desc=...
        default = rest.split(",")[0].strip().strip('"')
        tag = re.search(r"tag=([^,]+)", rest)
        desc = re.search(r"desc=(.+)$", rest)
        args.append({
            "name": name, "kind": kind, "default": default,
            "tag": tag.group(1).strip() if tag else name,
            "desc": desc.group(1).strip() if desc else "",
        })
    if not args:
        fail("[Argument] 为空")
    return args


def unescape_pattern(pat: str) -> str:
    return pat.replace("\\/", "/")


def parse_rewrites(lines: list) -> list:
    out = []
    for line in lines:
        if "Alt-Svc" in line:
            continue  # Surge 无对应写法，靠 auto-quic-block + UDP REJECT 兜底
        m = re.match(r"request if \$\{url\} ~= /(.+)/i then reject\(\d+\)", line)
        if not m:
            fail(f"[Rewrite] 无法解析（上游可能改了结构）: {line}")
        out.append(unescape_pattern(m.group(1)))
    return out


SCRIPT_RE = re.compile(
    r"(request|response) if \$\{url\} ~= /(.+)/i then script\(\"([^\"]+)\""
    r"(?:\s*,\s*\{((?:\$\{\w+\}(?:\s*,\s*)?)+)\})?\) with (.+)$"
)


def script_slug(kind: str, pattern: str, url: str, index: int) -> str:
    stem = Path(url.split("?")[0]).stem  # youtube_request / youtube_response / youtube_key / youtube_ump
    suffix = stem.removeprefix("youtube_")
    if kind == "request":
        m = re.search(r"/v1/(?:player/)?(\w+)\(\?:", pattern) or \
            re.search(r"googlevideo\\\.com/(\w+)\(\?:", pattern)
        return f"youtube.request.{m.group(1)}" if m else f"youtube.request.{suffix}{index}"
    if suffix == "response":
        return "youtube.response"
    return f"youtube.response.{suffix}"


def parse_scripts(lines: list, arg_kinds: dict, hash_scripts: bool) -> list:
    scripts, seen_names = [], set()
    hash_cache = {}
    for i, line in enumerate(lines):
        m = SCRIPT_RE.match(line)
        if not m:
            fail(f"[Script] 无法解析（上游可能改了结构）: {line}")
        kind, pattern, url, arg_vars, opts = m.groups()
        pattern = unescape_pattern(pattern)
        try:
            re.compile(pattern)
        except re.error as e:
            fail(f"脚本正则不合法: {pattern} ({e})")

        if hash_scripts:
            base = url.split("?")[0]
            if base not in hash_cache:
                try:
                    hash_cache[base] = hashlib.sha256(fetch(base)).hexdigest()[:8]
                except Exception as e:  # 拉不到就保留上游 ?v=，不阻塞转化
                    print(f"警告: 脚本内容拉取失败，保留上游 ?v=: {base} ({e})",
                          file=sys.stderr)
                    hash_cache[base] = None
            if hash_cache[base]:
                url = f"{base}?v={hash_cache[base]}"

        argument = ""
        if arg_vars:
            names = re.findall(r"\$\{(\w+)\}", arg_vars)
            parts = []
            for n in names:
                if n not in arg_kinds:
                    fail(f"脚本引用了未声明的参数: {n}")
                # Surge 的 argument 引号内不做反斜杠转义（对照 Maasea 原版
                # YouTube.Enhance.sgmodule 的写法）：写 \" 会把反斜杠原样
                # 传给脚本，JSON.parse 失败、开关全部失效
                if arg_kinds[n] == "select":
                    parts.append('"' + n + '":"{{{' + n + '}}}"')
                else:
                    parts.append('"' + n + '":{{{' + n + '}}}')
            argument = ',argument="{' + ",".join(parts) + '}"'

        name = script_slug(kind, pattern, url, i)
        if name in seen_names:
            name = f"{name}{i}"
        seen_names.add(name)
        scripts.append(
            f"{name} = type=http-{kind},pattern={pattern},requires-body=1,"
            f"binary-body-mode=1,max-size=-1,timeout=10,script-path={url}{argument}"
        )
    if not scripts:
        fail("[Script] 为空")
    return scripts


def convert(text: str, hash_scripts: bool = True) -> tuple:
    plugin = parse_plugin(text)
    meta, sections = plugin["meta"], plugin["sections"]
    version = meta.get("version")
    if not version:
        fail("上游插件没有 #!version")
    for sec in ("Argument", "Rule", "Rewrite", "Script", "MitM"):
        if sec not in sections:
            fail(f"上游插件缺少 [{sec}] 段")

    args = parse_arguments(sections["Argument"])
    arg_kinds = {a["name"]: a["kind"] for a in args}
    rules = [r for r in sections["Rule"] if "PROTOCOL,QUIC" not in r]
    if not rules:
        fail("[Rule] 过滤后为空")
    rewrites = parse_rewrites(sections["Rewrite"])
    scripts = parse_scripts(sections["Script"], arg_kinds, hash_scripts)

    mitm_line = next((l for l in sections["MitM"] if l.startswith("hostname")), "")
    hostnames = [h.strip() for h in mitm_line.split("=", 1)[1].split(",")]
    # Surge hostname 通配只认 *. 前缀；rr*.googlevideo.com 已被 *.googlevideo.com 覆盖
    hostnames = [h for h in hostnames if "*" not in h or h.startswith("*.")]
    if not hostnames:
        fail("[MitM] hostname 为空")

    arguments = ",".join(f"{a['name']}:{a['default']}" for a in args)
    arguments_desc = "开关填 true/false，默认全关（去广告核心始终开启）：" + "；".join(
        f"{a['name']} {a['tag']}" for a in args
    ) + "。"

    lines = [
        f"#!name=YouTube 去广告 (TomCatXue v{version} Surge 改写版)",
        f"#!desc={meta.get('desc', '')} 覆盖 player/ad_break 中插广告切片。"
        "需开启 MitM、Rewrite 与脚本，并安装信任证书；不要与 Maasea 版同时启用。",
        f"#!author={meta.get('author', '')}, TomCatXue (Loon 原版); Surge 自动转化",
        "#!homepage=https://github.com/TomCatXue/MyCookieCenter",
        f"#!arguments={arguments}",
        f"#!arguments-desc={arguments_desc}",
        "",
        "[Rule]",
        "# 封锁 YouTube 的 QUIC (UDP 443)，强迫回退 TCP/HTTPS，确保 MitM 捕获",
        *rules,
        "",
        "[URL Rewrite]",
        "# 拦截官方广告统计与跟踪上报",
        *[f"{p} _ reject" for p in rewrites],
        "",
        "[Script]",
        *scripts,
        "",
        "[MITM]",
        "hostname = %APPEND% " + ", ".join(hostnames),
        "",
    ]
    return version, "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", help="本地上游插件文件（默认从上游仓库拉取）")
    ap.add_argument("--out-dir", default=str(Path(__file__).parent / "modules"),
                    help="输出目录（默认脚本同级 modules/）")
    ap.add_argument("--no-script-hash", action="store_true",
                    help="不拉脚本内容算哈希，保留上游 ?v=")
    ap.add_argument("--skip-if-unchanged", action="store_true",
                    help="上游哈希与已同步记录相同就跳过转化（工作流用）")
    ns = ap.parse_args()

    plugin_bytes = (Path(ns.input).read_bytes() if ns.input
                    else fetch(UPSTREAM_URL))
    hash_file = Path(__file__).parent / HASH_NAME
    new_hash = None
    if ns.skip_if_unchanged:
        new_hash = upstream_hash(plugin_bytes,
                                 hash_scripts=not ns.no_script_hash)
        old_hash = (hash_file.read_text(encoding="utf-8").strip()
                    if hash_file.exists() else "")
        if new_hash == old_hash:
            print(f"上游无更新（哈希 {new_hash[:12]} 未变），跳过转化")
            return
        print(f"上游有更新（哈希 {old_hash[:12] or '无记录'} -> "
              f"{new_hash[:12]}），开始转化")

    version, module = convert(plugin_bytes.decode("utf-8"),
                              hash_scripts=not ns.no_script_hash)

    out_dir = Path(ns.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / MODULE_NAME
    # 清掉旧带版本号的文件名，modules/ 里只留固定名一份
    for old in out_dir.glob(OLD_MODULE_GLOB):
        old.unlink()
        print(f"删除旧版: {old.name}")
    if out.exists() and out.read_text(encoding="utf-8") == module:
        print(f"模块无变化: {out.name} (v{version})")
    else:
        out.write_text(module, encoding="utf-8")
        print(f"已生成: {out} (v{version})")
    if new_hash is not None:
        hash_file.write_text(new_hash + "\n", encoding="utf-8")
        print(f"已记录上游哈希: {hash_file.name}")


if __name__ == "__main__":
    main()
