# wayvnc on Wayland

Use wayvnc with a supported wlroots desktop such as Sway or labwc. For GNOME on Ubuntu, see **RDP with GNOME**.

## Install wayvnc

On a Debian-based system, install the package and create its configuration folder.

```
sudo apt install wayvnc
mkdir -p ~/.config/wayvnc && cd ~/.config/wayvnc
```

## Configure TLS and sign-in

Use an existing certificate and key or generate a local pair in that folder. Keep the configuration and key private.

```
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -sha384 -days 3650 -nodes -keyout tls_key.pem -out tls_cert.pem -subj /CN=localhost
```

Create `~/.config/wayvnc/config`. Replace the placeholders with the intended listening address, username and a unique password.

```
address=<listening-address>
enable_auth=true
username=<username>
password=<password>
private_key_file=tls_key.pem
certificate_file=tls_cert.pem
```

Start the server in the running Wayland session.

```
wayvnc
```

## Connect in Sesam

Enable **Desktop**, select **VNC** and use the configured port, usually 5900. Enter the username and password from the wayvnc configuration. Compare the certificate fingerprint on the remote machine with the one shown by Sesam before trusting it.
