# RDP with Windows

Windows Pro and Enterprise can accept incoming Remote Desktop connections. Windows Home does not include the Remote Desktop host.

## Set up the PC

1. Open **Settings › System › Remote Desktop** and turn on Remote Desktop.
2. Check **Remote Desktop users**. Administrators normally have access. Add the account you plan to use if needed.
3. Check that the PC is reachable from your device. The usual RDP port is 3389.

## Connect in Sesam

Select RDP and enter the Windows account name. For a Microsoft account, use its email address. Leave the domain empty unless your organization uses a Windows domain. Check the certificate fingerprint on the first connection.

## PIN only or passwordless sign-in

A Windows Hello PIN, face scan or fingerprint cannot be entered as a password in Sesam. If your Microsoft account has a password, use it with the email address. If the PC usually uses a PIN, sign in on the PC once with the password under **Sign-in options**.

For a passwordless Microsoft account, you can keep your current sign-in method and use a separate local account for remote access. An administrator can add a local user to **Remote Desktop Users**. That user gets a separate desktop.

For example, run the following in an administrator PowerShell window on a PC you manage. Replace `remoteuser` with your chosen account name.

```powershell
$pw = Read-Host -AsSecureString "Remote access password"
New-LocalUser -Name "remoteuser" -Password $pw
Add-LocalGroupMember -SID "S-1-5-32-555" -Member "remoteuser"
```

Enter that local username and password in Sesam.
