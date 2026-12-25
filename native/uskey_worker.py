# -*- coding: utf-8 -*-
"""常驻出票 worker —— magpie-marvis 插件的真 uskey 通道。

协议（stdin/stdout 各一行一条 JSON）：
  请求  {"id": <n>, "bus": "<bus_info 串>"}
  响应  {"id": <n>, "ok": true, "ticket": "<504 字符 base64>"}   或
        {"id": <n>, "ok": false, "err": "<原因>"}
  探测  {"id": <n>, "ping": true}  →  {"id": <n>, "ok": true, "getter": "0x...", "app_ver": "..."}

启动即加载 DLL 并 init，之后每个请求现签一张票（票一次性，不能复用）。
DPI/路径：native 目录由父进程以环境变量 MARVIS_NATIVE_DIR 指定。
"""
import ctypes, json, os, struct, sys

NATIVE = os.environ.get("MARVIS_NATIVE_DIR") or os.path.join(os.path.dirname(os.path.abspath(__file__)))
APP_KEY = b"0WIN06Y06DKV1IUQ"
APP_VER = b"1.60.3800.108"   # 提取 DLL 时的客户端版本；升级客户端后需同步更新
OUT_LEN = 4096

_state = {"dll": None, "ctx": 0, "getter": 0, "err": ""}


def _r2o(secs, rva):
    for va, memsz, raw in secs:
        if va <= rva < va + memsz:
            return raw + (rva - va)
    return None


def _init():
    if _state["dll"] is not None or _state["err"]:
        return _state
    try:
        if os.name != "nt":
            _state["err"] = "not windows"
            return _state
        fp = os.path.join(NATIVE, "beacon_wrapper.dll")
        if not os.path.exists(fp):
            _state["err"] = "beacon_wrapper.dll not found in %s" % NATIVE
            return _state
        os.add_dll_directory(NATIVE)
        dll = ctypes.WinDLL(fp)
        dll.beacon_init.restype = ctypes.c_int
        dll.beacon_init.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        dll.beacon_get_uskey.restype = ctypes.c_int
        dll.beacon_get_uskey.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int]
        rc = dll.beacon_init(APP_KEY, APP_VER)
        if rc != 0:
            _state["err"] = "beacon_init rc=%d" % rc
            return _state

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.GetModuleHandleW.restype = ctypes.c_void_p
        k32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
        k32.GetProcAddress.restype = ctypes.c_void_p
        k32.GetProcAddress.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        base = k32.GetModuleHandleW("beacon_wrapper.dll")
        addr = k32.GetProcAddress(ctypes.c_void_p(base), b"beacon_get_uskey")
        if not base or not addr:
            _state["err"] = "GetModuleHandle/GetProcAddress failed"
            return _state
        self_rva = addr - base

        data = open(fp, "rb").read()
        pe = struct.unpack_from("<I", data, 0x3C)[0]
        nsec = struct.unpack_from("<H", data, pe + 6)[0]
        optsz = struct.unpack_from("<H", data, pe + 20)[0]
        sb = pe + 24 + optsz
        secs = []
        for i in range(nsec):
            o = sb + i * 40
            vsz, va, rsz, raw = struct.unpack_from("<IIII", data, o + 8)
            secs.append((va, max(vsz, rsz), raw))
        off = _r2o(secs, self_rva)
        if off is None:
            _state["err"] = ".text offset not found"
            return _state
        text_va = secs[0][0]
        lo, hi = text_va, text_va + secs[0][1]

        getter = 0
        end = min(off + 260, len(data) - 5)
        i = off
        while i < end:
            if data[i] == 0xE8:
                rel = struct.unpack_from("<i", data, i + 1)[0]
                tgt = (self_rva + (i - off) + 5 + rel) & 0xFFFFFFFFFFFFFFFF
                if lo <= tgt < hi and tgt != self_rva:
                    getter = tgt
                    break
            i += 1
        if not getter:
            _state["err"] = "ctx getter not found (client upgraded?)"
            return _state

        ctx = ctypes.CFUNCTYPE(ctypes.c_void_p)(base + getter)()
        if not ctx:
            _state["err"] = "ctx=null"
            return _state
        _state.update({"dll": dll, "ctx": ctx, "getter": getter})
        return _state
    except Exception as e:
        _state["err"] = repr(e)
        return _state


def mint(bus):
    st = _init()
    if st["dll"] is None:
        return False, st["err"]
    try:
        ib = ctypes.create_string_buffer(bus.encode("utf-8"), len(bus.encode("utf-8")) + 1)
        ob = ctypes.create_string_buffer(OUT_LEN)
        rc = st["dll"].beacon_get_uskey(ctypes.c_void_p(st["ctx"]), ctypes.cast(ib, ctypes.c_void_p),
                                        ctypes.cast(ob, ctypes.c_void_p), OUT_LEN)
        if rc <= 0:
            return False, "beacon_get_uskey rc=%d" % rc
        raw = bytes(ob.raw)[:rc]
        return True, raw.split(b"\x00")[0].decode("ascii", "replace")
    except Exception as e:
        return False, repr(e)


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        rid = req.get("id")
        if req.get("ping"):
            st = _init()
            out = {"id": rid, "ok": st["dll"] is not None,
                   "getter": ("0x%x" % st["getter"]) if st["getter"] else "",
                   "app_ver": APP_VER.decode(), "err": st["err"]}
        else:
            ok, t = mint(str(req.get("bus") or ""))
            out = {"id": rid, "ok": ok, "ticket": t if ok else "", "err": "" if ok else t}
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
