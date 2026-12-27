# SSH and SFTP

SSH gives you a remote shell. Sesam also uses it for SFTP file transfers and for sending files and images to a computer with a shared clipboard.

## Enable SSH

On Debian and Ubuntu, install and start the SSH server.

```
sudo apt install openssh-server
sudo systemctl enable --now ssh
```

Check that your device can reach the configured SSH port, usually 22. On a Mac, turn on **System Settings › General › Sharing › Remote Login** and allow the account you plan to use.

## Sign in with a key

Sesam accepts Ed25519, ECDSA and RSA keys in OpenSSH, PEM or PuTTY PPK format (versions 2 and 3). If your key has a passphrase, enter it in the connection’s password field.

On a computer with OpenSSH you can create a key pair with the following command.

```
ssh-keygen -t ed25519
```

Copy the **public** key to the remote account. Replace the example username and server name.

```
ssh-copy-id user@server
```

If Windows does not have `ssh-copy-id`, append the contents of `%USERPROFILE%\.ssh\id_ed25519.pub` to the account’s `~/.ssh/authorized_keys` file on the server.

In Sesam, edit the connection and choose **SSH Key**. Paste the private key or select its file, such as `id_ed25519` without the `.pub` suffix. On iPhone and iPad, use Files to select it. Sesam stores the imported key in the system credential store.

## First connection

Check the host fingerprint before accepting it. For a server using an Ed25519 host key, compare it with the result of this command on the server.

```
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

## Advanced settings

- **File transfer.** Automatic mode tries SFTP first and falls back to SCP if necessary. SCP supports uploads, downloads and creating folders. Renaming and deleting require SFTP.
- **Jump host.** Choose another saved connection to reach the server through it. Connect to the jump host directly first and verify its fingerprint.
- **SSH agent.** On Windows, Sesam can use Pageant or the OpenSSH agent. Only enable agent forwarding for a trusted server.
- **Port forwarding.** Add one rule per line. Rules stay active while the shell is open. For example, `L8080 localhost:80` makes the server’s port 80 available at `localhost:8080` on your computer. `R9000 localhost:3000` forwards remote port 9000 to local port 3000. `D1080` provides a local SOCKS5 proxy.
- **Keepalive and compression.** These options can help on unreliable or low-bandwidth connections.

## Keep a shell running with tmux

Enable **Keep Shell on Server** under **Edit › Services**. Each shell tab uses a separate tmux session. If your device sleeps or changes networks, your programs keep running on the server. When Sesam reconnects, it attaches to the same session.

Sesam configures tmux to scroll through history with the mouse wheel. Mouse selections can be copied to your local clipboard using OSC 52. Hold Option on Mac or Shift on Windows to use local selection. Older tmux versions may support fewer features.

If tmux is unavailable, Sesam opens a regular shell and displays a notice. Use the shell’s **More Actions** menu to see and end saved sessions, including ones without an attached tab.

## Open a remote web service

A remote service might print an address such as `http://localhost:3000`. On a computer, use Command-click on Mac or Ctrl-click on Windows or Linux to open it in your browser through the SSH connection. Use the globe button to manage forwarded services. Closing the shell closes the forwards.

## Trash and Undo

When a file can be moved to the remote Trash, Sesam puts it under `~/.sesam-papierkorb/` on the server. The transfer list offers **Undo**. On a keyboard, Command+Z or Ctrl+Z restores the most recent item. The usual retention period is seven days. Change it under **Settings › General**.

Keep a separate copy before replacing important files. If a replacement fails, check the destination before using Undo, since restoring can replace a newer file. The old copy may still be in Trash.

If the file is on another filesystem, a move to Trash may fail. Sesam asks before permanently deleting an item. Large items over the configured limit also require confirmation. For protected files, Sesam may request administrator approval to back up or restore the original ownership and permissions. FTP deletions are permanent after confirmation.
