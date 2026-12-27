# VNC overview

VNC lets you view and control a computer’s screen. Choose the server that matches its desktop.

| Remote desktop | Server |
|---|---|
| Ubuntu with GNOME on Wayland | Use GNOME Remote Desktop over RDP |
| Wayland with Sway or labwc | wayvnc |
| Linux with X11 | x11vnc |
| macOS | Built-in Screen Sharing |

## Connect in Sesam

1. Enable **Desktop**, select **VNC** and check the port. The default is 5900.
2. Enter the account details the server expects. Only fill in **VNC password** if the server has a separate password.
3. With TLS, compare the certificate fingerprint shown by Sesam with the one on the remote computer before confirming it.

Classic VNC can send screen contents without encryption. Use a protected connection such as TLS (VeNCrypt) or Sesam’s **Connect securely over SSH** option. Sesam rejects plain-text password sign-in over an unencrypted connection.
