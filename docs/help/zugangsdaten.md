# Which credentials do I need?

Start with the username and password for the remote computer. You can leave unused fields empty. By default, Sesam uses the same account across services.

| Field | When to use it |
|---|---|
| **User** and **Password** | Your account for SSH, SFTP, macOS Screen Sharing, wayvnc or RDP. |
| **Separate RDP credentials** | The RDP service uses a different login. GNOME Desktop Sharing and Remote Login often do. |
| **VNC password** | A VNC server asks for a separate password without a username. |
| **SSH key** | You use a private key to sign in to SSH or SFTP. |

## Ubuntu with GNOME

**Remote Login** normally uses port 3389. Open **Settings › System › Remote Desktop › Remote Login** on the computer. Enter those credentials in the RDP section in Sesam. When the GNOME login screen appears, sign in with your regular account.

**Desktop Sharing** shows a session that is already running. Use the credentials and port shown in **Settings › System › Remote Desktop › Desktop Sharing**. The port may be 3390 when Remote Login is also enabled.

## Share credentials across connections

Open **Settings › Credentials** to save an account, then choose it under **Credentials** when you edit a connection. To reuse an existing login, choose **Save as Stored Credentials**. You can then update the password in one place.

A saved profile supplies the username, password and SSH key. Separate RDP and VNC logins stay with the connection. Sesam uses the operating system’s credential store for saved passwords and keys.
