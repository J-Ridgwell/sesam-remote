# RDP with GNOME on Ubuntu

GNOME Remote Desktop has two ways to connect. **Remote Login** takes you to the computer’s login screen. **Desktop Sharing** shows the desktop of a user who is already signed in.

## Remote Login

In Ubuntu, open **Settings › System › Remote Desktop › Remote Login**. Turn it on and check the username, password and port.

1. In Sesam, choose **RDP** and enter the Remote Login credentials. The usual port is 3389.
2. Compare the certificate fingerprint with the one on the computer.
3. At the GNOME login screen, sign in with your own Ubuntu account. Sesam follows the connection as GNOME hands it over to your session.

### Set up the system service from a terminal

Sesam’s setup script can configure the login screen, sharing, certificates, firewall and an optional virtual monitor. Review each step and compare the fingerprints it prints.

To configure Remote Login manually, enable the system service. Let `grdctl` prompt for credentials to keep passwords out of the command line.

```
sudo grdctl --system rdp enable
sudo grdctl --system rdp set-credentials
```

Set the paths to your existing TLS certificate and private key. Replace the example paths first.

```
sudo grdctl --system rdp set-tls-cert /path/to/certificate.pem
sudo grdctl --system rdp set-tls-key /path/to/key.pem
```

Start the service and check its status.

```
sudo systemctl enable --now gnome-remote-desktop.service
sudo grdctl --system status
```

Check that your device can reach the configured port through the firewall.

## Share a running desktop

In the session you want to share, open **Settings › System › Remote Desktop › Desktop Sharing**. Enable sharing and set a username and password. Use the port shown there, especially if Remote Login is also running. Enter these details in the RDP section of your Sesam connection.

You can also enable sharing from a terminal in that session.

```
grdctl rdp enable
grdctl rdp set-credentials
```

### Sign-in fails after a restart

Automatic login can leave the GNOME login keyring locked. GNOME then cannot read the stored sharing credentials. Unlock the login keyring in **Passwords and Keys**, or sign in locally with your password and try again. Leaving the keyring password blank can expose other saved passwords on disk.

### Computers without a monitor

Desktop Sharing needs a display. If the computer has no connected monitor, use Remote Login or configure a virtual display. A Linux display override needs the correct connector name and an EDID file for that computer. An example kernel setting is shown below.

```
drm.edid_firmware=HDMI-A-1:edid/monitor.bin video=HDMI-A-1:e
```
