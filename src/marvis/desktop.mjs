// Import login state from the local Marvis desktop client on Windows.
//
// The client stores login state encrypted; while it runs, plaintext lives in process memory.
// This module only reads memory (ReadProcessMemory) through an all-ASCII C# helper compiled
// by Windows PowerShell. It never writes to, injects into or hooks the target process.

import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WX_TTL_MS, ttlFor } from "./expiry.mjs"
import { deviceGuid } from "./login.mjs"

/** Whether a Marvis desktop process is currently running. */
export async function desktopAvailable() {
  try {
    return findPids().length > 0
  } catch {
    return false
  }
}

function findPids() {
  const pids = []
  for (const name of ["Marvis.exe", "MarvisAgent.exe"]) {
    try {
      const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      })
      for (const m of out.matchAll(/"[^"]+","(\d+)"/g)) pids.push(Number(m[1]))
    } catch {
      /* not installed or not running */
    }
  }
  return pids
}

/** C# memory scanner; compiled with Add-Type -Path. Keep ASCII-only. */
const CS = `
using System;
using System.Text;
using System.Runtime.InteropServices;

public class MarvisMemScan
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(int access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int VirtualQueryEx(IntPtr h, IntPtr addr, ref MBI mbi, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);

    [StructLayout(LayoutKind.Sequential)]
    public struct MBI
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public uint Pad1;
        public IntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
        public uint Pad2;
    }

    private static bool Readable(uint p)
    {
        switch (p)
        {
            case 0x02: case 0x04: case 0x06: case 0x08:
            case 0x20: case 0x40: case 0x80:
            case 0x42: case 0x44: case 0x60: case 0x62: case 0x64:
                return true;
            default:
                return false;
        }
    }

    // Scan committed readable regions for needle, append every hit region.
    public static string Scan(int pid, string needle)
    {
        IntPtr h = OpenProcess(0x0410, false, pid);
        if (h == IntPtr.Zero) return string.Empty;

        StringBuilder sb = new StringBuilder();
        long addr = 0;
        MBI mbi = new MBI();
        const long MAX_REGION = 64L * 1024 * 1024;

        while (VirtualQueryEx(h, new IntPtr(addr), ref mbi, Marshal.SizeOf(typeof(MBI))) != 0)
        {
            long size = (long)mbi.RegionSize;
            if (mbi.State == 0x1000 && size > 0 && size < MAX_REGION && Readable(mbi.Protect))
            {
                byte[] buf = new byte[size];
                IntPtr read;
                if (ReadProcessMemory(h, new IntPtr(addr), buf, (int)size, out read))
                {
                    string s = Encoding.UTF8.GetString(buf, 0, (int)read);
                    if (s.IndexOf(needle, StringComparison.Ordinal) >= 0) sb.Append(s);
                }
            }
            addr += size;
            if (addr > 0x7FFFFFFFFFFFL) break;
        }
        CloseHandle(h);
        return sb.ToString();
    }
}
`

/** PowerShell runner script. Keep ASCII-only (Windows PowerShell reads it as ANSI). */
function ps1(pid) {
  return [
    "$ErrorActionPreference = 'Stop'",
    // -Path infers the language from the extension; do not also pass -Language.
    "Add-Type -Path (Join-Path $PSScriptRoot 'Scan.cs')",
    `$text = [MarvisMemScan]::Scan(${pid}, 'accesstoken=')`,
    `if ([string]::IsNullOrEmpty($text)) { $text = [MarvisMemScan]::Scan(${pid}, 'accessToken') }`,
    "$b = [System.Text.Encoding]::UTF8.GetBytes($text)",
    "[Console]::Out.Write([Convert]::ToBase64String($b))",
    "",
  ].join("\r\n")
}

/** Read login state from a running Marvis desktop process. */
export async function importFromDesktop() {
  if (process.platform !== "win32") {
    throw new Error("「从本机导入」只支持 Windows。请改用 QQ / 微信 登录。")
  }
  const pids = findPids()
  if (!pids.length) {
    throw new Error("没找到运行中的 Marvis 客户端。请先打开 Marvis 并登录，或改用 QQ / 微信 登录。")
  }

  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-scan-"))
  try {
    writeFileSync(join(dir, "Scan.cs"), CS, "utf8")

    let lastErr = ""
    for (const pid of pids) {
      writeFileSync(join(dir, "run.ps1"), ps1(pid), "utf8")
      let b64 = ""
      try {
        b64 = execFileSync(
          "powershell",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1")],
          { encoding: "utf8", windowsHide: true, timeout: 180_000, maxBuffer: 128 * 1024 * 1024 },
        ).trim()
      } catch (err) {
        lastErr = String(err?.stderr ?? "").trim() || String(err?.message ?? err)
        continue
      }
      const text = b64 ? Buffer.from(b64, "base64").toString("utf8") : ""
      const acct = parseLoginState(text)
      if (acct) return acct
    }

    throw new Error(
      "读到了 Marvis 进程，但里面没有登录态。请在 Marvis 客户端里登录一次再试，或改用 QQ / 微信 登录。" +
        (lastErr ? `（最后一次错误：${lastErr.slice(0, 200)}）` : ""),
    )
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore temp cleanup failure */
    }
  }
}

/** Extract a login state from raw process memory text. */
export function parseLoginState(text) {
  if (!text) return null
  const guid = deviceGuid()

  // Shape 1: cookie string.
  const cookie = /openid=([0-9A-Fa-f]{16,64});\s*accesstoken=([^;\s]+);\s*(?:refreshtoken=([^;\s]+);\s*)?(?:logintype=([A-Za-z]+))?/
  let m = cookie.exec(text)
  if (m) {
    const expire = /access_token_expire_time=(\d{10})/.exec(text)
    const memGuid = /guid=([0-9a-fA-F]{32})/.exec(text)
    const loginType = /^WX/i.test(m[4] ?? "") ? "2" : "1"
    return {
      openid: m[1],
      accessToken: m[2],
      refreshToken: m[3] || undefined,
      loginType,
      guid: memGuid ? memGuid[1].toLowerCase() : guid,
      expiresAt: expire ? Number(expire[1]) * 1000 : Date.now() + ttlFor(loginType),
    }
  }

  // Shape 2: structured object text {"openid":"...","accessToken":"..."}.
  const json = /"openid"\s*:\s*"([0-9A-Fa-f]{16,64})"[\s\S]{0,600}?"accessToken"\s*:\s*"([^"]+)"/
  m = json.exec(text)
  if (m) {
    const rt = /"refreshToken"\s*:\s*"([^"]+)"/.exec(text)
    return {
      openid: m[1],
      accessToken: m[2],
      refreshToken: rt?.[1],
      loginType: "1",
      guid,
      expiresAt: Date.now() + WX_TTL_MS,
    }
  }
  return null
}
