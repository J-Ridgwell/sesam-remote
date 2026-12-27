# RDP with xrdp on Linux

xrdp provides a separate desktop session on many Linux systems, including Debian, Fedora, Linux Mint and Raspberry Pi OS. It can be used with desktops such as Xfce and KDE.

## Set up xrdp

On Debian or Ubuntu, run these commands on the remote computer.

```
sudo apt install xrdp
sudo systemctl enable --now xrdp
```

On Fedora, install the package with `sudo dnf install xrdp` and use the same service command. Check that the firewall allows your client to reach the RDP port.

## Connect in Sesam

Choose **Windows PC or another RDP server** and use port 3389 unless the server uses a different port. Enter your Linux username and password.

## Troubleshooting

- **Black screen after sign-in.** You may be signed in locally with the same account. Save your work, sign out on the remote computer and reconnect.
- **Unknown certificate.** xrdp often uses a self-signed certificate. Compare its fingerprint with the one on the remote computer before trusting it.
