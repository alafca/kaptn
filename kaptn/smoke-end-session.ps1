# What Windows does at logoff or shutdown, to one daemon only: sends WM_QUERYENDSESSION to the
# hidden window of process $args[0] (smoke.mjs). Prints how many windows got it.
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class EndSession {
  public delegate bool Each(IntPtr w, IntPtr l);
  [DllImport("user32")] public static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32")] public static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr w, StringBuilder s, int n);
  [DllImport("user32")] public static extern IntPtr SendMessage(IntPtr w, uint msg, IntPtr wp, IntPtr lp);
  public static int To(uint pid) {
    int n = 0;
    EnumWindows((w, l) => {
      uint p; GetWindowThreadProcessId(w, out p);
      var c = new StringBuilder(64); GetClassName(w, c, 64);
      if (p == pid && c.ToString() == "kaptn-daemon") { SendMessage(w, 0x11, IntPtr.Zero, IntPtr.Zero); n++; }
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
"@
[EndSession]::To([uint32]$args[0])
