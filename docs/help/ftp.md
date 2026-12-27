# FTP and FTPS

If your hosting provider uses FTP, enable **Files over FTP** under **Services**. Enter the provider’s username and password or choose saved credentials. If SSH is also enabled, choose the service you want under **Open Files Over**.

## Choose a connection type

- **Explicit FTPS** usually uses port 21. Sesam requests encryption with `AUTH TLS` before sending the password and files.
- **Implicit FTPS** uses encryption from the start, usually on port 990. Choose it if your provider specifies it.
- **Unencrypted FTP** sends passwords and files in plain text. Ask your provider for FTPS or SFTP if a protected connection fails.

If the server does not support `AUTH TLS`, check the service type and port with the provider.

## Check the certificate

Compare the fingerprint on the first connection with the one from your provider. Sesam can remember it under **Settings › Security**. If the provider renews the certificate, check the new fingerprint when prompted.

## Passive and active mode

Start with **Passive**. Sesam opens both the control connection and the data connection. In **Active** mode the server connects back to your computer, which can fail behind a router or firewall.

## Transfer files

You can browse, upload and download files and folders, create files and folders, rename items and delete them. Changing permissions requires server support for `SITE CHMOD`.

If a name is already in use, check whether you want a numbered copy or a replacement. Confirm that a transfer has finished before closing the tab. If the server limits simultaneous connections, transfer one item at a time.
