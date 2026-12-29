#!/usr/bin/env node

// Lets a check borrow the tester's clipboard and puts it back. Failure modes it
// guards: a check writes over an image or a file list it cannot put back; the
// old text reaches a check detail or an artifact; a restore through the app adds
// the old text (maybe a password a manager kept out of history) to Win+V history
// and the cloud clipboard; a restore overwrites something copied during the
// check; PowerShell turns a null string into "", so an empty clipboard is not
// left empty; PowerShell's legacy input encoding corrupts Unicode and makes a
// still-current report look changed; read-after-write verification is skipped.
// The text goes in through stdin, never the command line.

import { spawnSync } from "node:child_process";

export const REPORT_PREFIX = "# Arlet diagnostics report";

const SCRIPT = `
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class ArletE2eClipboard {
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern int CountClipboardFormats();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
  const uint CF_UNICODETEXT = 13;
  const uint GMEM_MOVEABLE = 2;
  static bool Open() {
    for (int attempt = 0; attempt < 40; attempt++) {
      if (OpenClipboard(IntPtr.Zero)) return true;
      Thread.Sleep(25);
    }
    return false;
  }
  static IntPtr Global(byte[] bytes) {
    IntPtr memory = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
    IntPtr pointer = GlobalLock(memory);
    Marshal.Copy(bytes, 0, pointer, bytes.Length);
    GlobalUnlock(memory);
    return memory;
  }
  static string Current() {
    IntPtr data = GetClipboardData(CF_UNICODETEXT);
    if (data == IntPtr.Zero) return null;
    IntPtr pointer = GlobalLock(data);
    try { return Marshal.PtrToStringUni(pointer); } finally { GlobalUnlock(data); }
  }
  // Looks at which formats are there, never at their contents.
  public static string Kind() {
    if (!Open()) return "unknown";
    try {
      if (CountClipboardFormats() == 0) return "empty";
      // CF_BITMAP 2, CF_DIB 8 and CF_HDROP 15: a text restore would lose them.
      if (IsClipboardFormatAvailable(2) || IsClipboardFormatAvailable(8) ||
          IsClipboardFormatAvailable(15)) return "other";
      // The same for the formatting of copied rich text.
      if (IsClipboardFormatAvailable(RegisterClipboardFormat("HTML Format")) ||
          IsClipboardFormatAvailable(RegisterClipboardFormat("Rich Text Format")))
        return "other";
      return IsClipboardFormatAvailable(CF_UNICODETEXT) ? "text" : "other";
    } finally {
      CloseClipboard();
    }
  }
  // Only while the report is still there; anything else was copied since.
  public static string Restore(string prefix, string expected, string text) {
    if (!Open()) return "busy";
    try {
      if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return "changed";
      string current = Current();
      if (current == null) return "read-failed";
      if (expected != null) {
        if (current != expected)
          return current.StartsWith(prefix) ? "report-mismatch" : "changed";
      } else if (!current.StartsWith(prefix)) {
        return "changed";
      }
      if (!EmptyClipboard()) return "failed";
      if (text == null)
        return Current() == null ? "cleared" : "verification-failed";
      if (SetClipboardData(CF_UNICODETEXT, Global(Encoding.Unicode.GetBytes(text + "\\0"))) == IntPtr.Zero) return "failed";
      // Kept out of Win+V history, cloud sync, and clipboard monitors.
      byte[] off = BitConverter.GetBytes(0);
      SetClipboardData(RegisterClipboardFormat("CanIncludeInClipboardHistory"), Global(off));
      SetClipboardData(RegisterClipboardFormat("CanUploadToCloudClipboard"), Global(off));
      SetClipboardData(RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing"), Global(off));
      return Current() == text ? "restored" : "verification-failed";
    } finally {
      CloseClipboard();
    }
  }
}
'@
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($request.action -eq "kind") {
  [ArletE2eClipboard]::Kind()
} else {
  # PowerShell passes $null to a string parameter as "" unless it is NullString.
  [ArletE2eClipboard]::Restore(
    $request.prefix,
    $(if ($null -eq $request.expected) { [NullString]::Value } else { $request.expected }),
    $(if ($null -eq $request.text) { [NullString]::Value } else { $request.text }))
}
`;

/** Runs one request through the script; returns its answer, "busy" or "failed". */
function runClipboardScript(request) {
  try {
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
      {
        input: Buffer.from(JSON.stringify(request), "utf8"),
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      },
    );
    if (result.error?.code === "ETIMEDOUT") return "busy";
    if (result.error || result.status !== 0) return "failed";
    return result.stdout.trim() || "failed";
  } catch {
    return "failed";
  }
}

/**
 * Says whether a check may write the clipboard. Only an empty clipboard or text
 * that reads back through the app's paste command can be put back, so for an
 * image, a file list or anything unreadable the check must not write. `previous`
 * (null when empty) is not enumerable: a detail or artifact cannot carry it.
 */
export async function borrowClipboard(page) {
  const found = runClipboardScript({ action: "kind" });
  const kind = ["empty", "text", "other"].includes(found) ? found : "unknown";
  let previous = null;
  let reason = {
    empty: null,
    text: null,
    other:
      "the clipboard holds an image, files, formatted text or other non-text content",
    unknown: "the clipboard formats could not be inspected",
  }[kind];
  if (kind === "text") {
    const read = await page.evaluate(
      `try {
        return { text: await window.__TAURI_INTERNALS__.invoke("paste_clipboard_text") };
      } catch {
        return {};
      }`,
      { timeoutMs: 3000 },
    );
    if (typeof read.text === "string") previous = read.text;
    else reason = "the clipboard text could not be read back";
  }
  return Object.defineProperty(
    { writable: reason === null, kind, reason },
    "previous",
    { value: previous, enumerable: false },
  );
}

/**
 * What a check just copied, read through the app's paste command. Undefined
 * unless it starts with `prefix`, so nothing else leaves the page.
 */
export async function readCopiedText(page, prefix) {
  const copied = await page.evaluate(
    `try {
      const text = await window.__TAURI_INTERNALS__.invoke("paste_clipboard_text");
      return text.startsWith(${JSON.stringify(prefix)}) ? { copied: text } : {};
    } catch {
      return {};
    }`,
    { timeoutMs: 3000 },
  );
  return copied.copied;
}

/**
 * Restores `previous` (null when the clipboard was empty) if the clipboard still
 * holds the expected report. "changed" is returned only after reading that
 * no Unicode text remains or the current text no longer has the report prefix.
 * Restored text is read back and compared before returning "restored".
 * Failures never throw, so the E2E check can record them.
 */
export function restoreClipboard(previous, expectedReport) {
  return runClipboardScript({
    prefix: REPORT_PREFIX,
    expected: typeof expectedReport === "string" ? expectedReport : null,
    text: typeof previous === "string" ? previous : null,
  });
}
