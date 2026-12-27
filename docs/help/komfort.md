# Getting more out of Sesam

## One computer, several services

Each Library entry stores an address and sign-in details. Its buttons open **Desktop** over RDP or VNC, **Shell** over SSH and **Files** over SFTP or FTP. Change the highlighted default under **Edit › Default View**.

When you add a computer, Sesam checks common service ports and enables the ones that respond. Your manual choices take priority. In a session, use the toolbar to switch services or open **More Actions** to set up another service.

If two entries describe the same computer, their context menu can combine complementary services. Sesam backs up the library first. Keep separate entries for different logins to the same service.

## Use the screen in landscape

On a phone, turn the device sideways to hide the bottom tabs during a session. Tap **Library** to return to navigation while staying connected. Rotate upright to bring the tabs back. Full Screen also hides the session toolbar.

## Check connection quality

In a desktop session, open **Connection Quality** from the toolbar or **More Actions**.

- **Time to First Frame** measures the time from the connection attempt to the first desktop image drawn by Sesam.
- **Updates per Second** counts desktop changes received and drawn. A still desktop can show zero.
- **Decoded Data** is the amount of uncompressed image data processed. Network traffic can be much smaller.
- **TCP Connect Time** measures a separate connection check when online checks are enabled. It does not measure how quickly a click appears on screen.

## Wake a computer

When status checks are enabled, a green dot means the computer responded and a gray dot means it did not. Sesam checks periodically while the Library is open.

On the local network, Sesam may learn the computer’s MAC address. You can also enter it under **Edit › Advanced**. Enable Wake-on-LAN on the target computer, then use **Wake and Connect** in Sesam. Sesam waits for a response before connecting.

## Troubleshoot a connection

From the connection menu or disconnect message, choose **Troubleshooting**. Sesam checks the address, service, sign-in and server identity where applicable. Each step has its own result. Review any suggested changes before continuing.

For a computer with only SSH configured, **Enable Desktop** can check the operating system and show available setup steps. Supported systems include Raspberry Pi OS, macOS and Ubuntu with GNOME. Read the proposed changes before approving them.

## Use an SSH tunnel

Choose **Edit › Desktop › Connect securely over SSH** to carry RDP or VNC through SSH. Enable Shell first, open it once and check the host fingerprint.

## Resume after a network change

After an unexpected disconnect, RDP retries after 2, 4, 8, 16 and 30 seconds. Wait for the new desktop image before typing. If you signed out or the server deliberately ended the connection, start a new session.

## Find a command

Press Ctrl+Shift+P or Command+Shift+P on Mac. Type a connection name or action, select a result with the arrow keys and press Enter. Try “Open Desktop”, “Settings” or “Help”.

## SSH snippets and broadcast

Save frequently used commands as snippets from a shell’s **More Actions** menu. A trailing newline can execute the command immediately. Keep passwords out of snippets.

**Send to All Shells** also sends your typing to the connected SSH sessions named in the warning. Local terminals are excluded. New and reconnected sessions stay out of the group until you enable it again. Turn broadcasting off before typing anything private.

## Clipboard history

While Sesam is in the foreground, it can remember up to 25 copied texts, including remote copies. Find an item in the command palette and press Enter to copy it again. The history is kept in memory and clears when you quit.

## Send files

- Drop files on an SSH shell to upload them to its current folder. If the shell does not report its folder, Sesam asks where to put them. A local terminal just inserts the paths.
- Drop files on a remote desktop to send them over SSH. Sesam shows the destination folder. With RDP, you can also use a shared folder where available.
- In Files, the option to follow the shell folder keeps the remote pane in sync with a shell on the same computer when the shell reports folder changes.
