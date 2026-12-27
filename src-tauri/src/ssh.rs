//! SSH-Shell über russh. Ausgabe geht über einen Tauri-Kanal ans Terminal (xterm.js).

use russh::client::{self, Handle, Msg};
use russh::keys::{self, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use crate::forward;
use russh::{ChannelMsg, ChannelWriteHalf, cipher, compression, kex, mac};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ShellEvent {
    Data { data: Vec<u8> },
    Closed { reason: String },
}

/// Befehle für `Shell::probe`: nur Lesen, vcgencmd nur wenn vorhanden (Raspberry Pi OS). Läuft über `posix`.
const PROBE: &str = "printf model=; tr -d \"\\0\" < /proc/device-tree/model 2>/dev/null; echo; (. /etc/os-release 2>/dev/null && echo \"id=$ID\"); \
command -v vcgencmd >/dev/null 2>&1 && { vcgencmd measure_temp; vcgencmd get_throttled; }";

/// Verbindungsaufbau bis zum Schlüsseltausch (TCP und SSH-Begrüssung), wie bei RDP, VNC und FTP begrenzt.
const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// POSIX-Skript über `sh -c` starten: die Login-Shell des Servers kann fish, tcsh oder nushell sein, die `if …; then`,
/// `&&` oder `${…}` nicht kennen. Das Skript enthält keine `'` (und kein `\\`), so reichen alle Shells es unverändert durch.
pub fn posix(script: &str) -> String {
    debug_assert!(!script.contains('\'') && !script.contains("\\\\"), "{script}");
    format!("sh -c '{script}'")
}

#[derive(serde::Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    /// z. B. «Raspberry Pi 5 Model B Rev 1.0», leer ohne Device-Tree.
    pub model: String,
    /// ID aus /etc/os-release (debian, raspbian, ubuntu …).
    pub os_id: String,
    /// Grad Celsius (nur mit vcgencmd).
    pub temp: Option<f32>,
    /// Unterspannung gerade jetzt bzw. seit dem Start (get_throttled Bit 0 bzw. 16).
    pub undervolt_now: bool,
    pub undervolt_since_boot: bool,
}

/// Rechner kurz befragen (eigener exec-Kanal derselben Verbindung): Modell, System, Temperatur, Unterspannung.
pub async fn probe(h: &Handle<Client>) -> Result<Probe, String> {
    let o = crate::scp::Remote::run(h, posix(PROBE)).await?;
    Ok(parse_probe(&String::from_utf8_lossy(&o.out)))
}

pub fn parse_probe(out: &str) -> Probe {
    let mut p = Probe::default();
    for l in out.lines().map(str::trim) {
        if let Some(v) = l.strip_prefix("model=") {
            p.model = v.trim().to_string();
        } else if let Some(v) = l.strip_prefix("id=") {
            p.os_id = v.trim_matches('"').to_string();
        } else if let Some(v) = l.strip_prefix("temp=") {
            p.temp = v.trim_end_matches("'C").parse().ok();
        } else if let Some(v) = l.strip_prefix("throttled=0x") {
            let bits = u32::from_str_radix(v, 16).unwrap_or(0);
            p.undervolt_now = bits & 1 != 0;
            p.undervolt_since_boot = bits & (1 << 16) != 0;
        }
    }
    p
}

pub struct Shell {
    handle: Arc<Handle<Client>>,
    writer: ChannelWriteHalf<Msg>,
    /// Portweiterleitungen leben so lange wie die Shell.
    _forwards: forward::Forwards,
}

#[derive(Default)]
pub struct Shells(pub tokio::sync::Mutex<HashMap<String, Shell>>);

pub struct Client {
    host: String,
    port: u16,
    /// Vom Benutzer bestätigter Fingerabdruck (SHA256) für einen noch unbekannten Host.
    trusted: Option<String>,
    /// Grund für eine Ablehnung des Server-Schlüssels, damit die Meldung verständlich ist.
    rejected: Arc<Mutex<Option<String>>>,
    /// Fernweiterleitungen (R): Port auf dem Server → Ziel hier.
    remote: HashMap<u32, (String, u16)>,
    /// Agent-Kanäle vom Server nur annehmen, wenn wir die Weiterleitung selbst verlangt haben.
    agent_forward: bool,
    /// Verbindung zum Sprungserver; lebt so lange wie diese Sitzung.
    jump: Option<Handle<Client>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if !self.agent_forward {
            return Ok(()); // Drop von `reply` lehnt ab
        }
        reply.accept().await;
        tokio::spawn(async move {
            if let Ok(a) = agent().await {
                let _ = tokio::io::copy_bidirectional(&mut channel.into_stream(), &mut a.into_inner()).await;
            }
        });
        Ok(())
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Nur Ports, die wir selbst angemeldet haben; alles andere lehnt der Drop von `reply` ab.
        if let Some((host, port)) = self.remote.get(&connected_port).cloned() {
            reply.accept().await;
            forward::serve_remote(channel, host, port);
        }
        Ok(())
    }

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            *self.rejected.lock().unwrap() = Some("Server-Zertifikate werden noch nicht unterstützt".into());
            return Ok(false);
        };
        let file = match known_hosts_file() {
            Ok(f) => f,
            Err(e) => {
                *self.rejected.lock().unwrap() = Some(e);
                return Ok(false);
            }
        };
        match keys::known_hosts::check_known_hosts_path(&self.host, self.port, key, &file) {
            Ok(true) => Ok(true),
            Ok(false) => {
                // Ist für diesen Host schon ein Schlüssel eines anderen Typs bekannt, sagt die Rückfrage das deutlich
                // (dritter Teil «anders»): sonst sähe ein Angreifer mit anderem Schlüsseltyp aus wie ein neuer Host
                // (security-review-2026-11-11, S-09). Kein harter Abbruch: ältere known_hosts kennen oft nur RSA/ECDSA.
                let other = keys::known_hosts::known_host_keys_path(&self.host, self.port, &file).is_ok_and(|v| !v.is_empty());
                let fp = key.fingerprint(keys::HashAlg::Sha256).to_string();
                if self.trusted.as_deref() != Some(fp.as_str()) {
                    *self.rejected.lock().unwrap() = Some(format!("{HOSTKEY_UNKNOWN}{}|{fp}{}", key.algorithm(), if other { "|anders" } else { "" }));
                    return Ok(false);
                }
                if let Err(e) = keys::known_hosts::learn_known_hosts_path(&self.host, self.port, key, &file) {
                    *self.rejected.lock().unwrap() = Some(format!("known_hosts nicht schreibbar: {e}"));
                    return Ok(false);
                }
                Ok(true)
            }
            Err(keys::Error::KeyChanged { line }) => {
                *self.rejected.lock().unwrap() = Some(format!(
                    "Der Server-Schlüssel hat sich geändert (known_hosts, Zeile {line}). Verbindung abgebrochen."
                ));
                Ok(false)
            }
            Err(e) => {
                *self.rejected.lock().unwrap() = Some(format!("known_hosts: {e}"));
                Ok(false)
            }
        }
    }
}

/// Desktop: ~/.ssh/known_hosts wie OpenSSH. iPad: Der Ordner der App selbst ist nicht beschreibbar (~/.ssh lässt sich
/// nicht anlegen, darum scheiterte dort jede erste Verbindung); known_hosts liegt neben der Bibliothek.
fn known_hosts_file() -> Result<std::path::PathBuf, String> {
    #[cfg(mobile)]
    if let Some(dir) = crate::LIBRARY_FILE.get().and_then(|p| p.parent()) {
        return Ok(dir.join("known_hosts"));
    }
    std::env::home_dir().map(|h| h.join(".ssh").join("known_hosts")).ok_or_else(|| "Kein Benutzerordner für known_hosts".into())
}

/// Fehler-Präfix, auf das das Frontend mit einer Rückfrage reagiert: `HOSTKEY_UNKNOWN:<Algorithmus>|<SHA256-Fingerabdruck>`.
pub const HOSTKEY_UNKNOWN: &str = "HOSTKEY_UNKNOWN:";

/// Längster Schlüsseltext, den Sesam annimmt (RSA mit 16384 Bit braucht rund 12 KB).
const KEY_MAX_CHARS: usize = 16 * 1024;

/// Neuer Ed25519-Schlüssel im OpenSSH-Format (privat) und der öffentliche Schlüssel als eine Zeile.
pub fn generate_ed25519(comment: &str) -> Result<(String, String), String> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| format!("Zufall nicht verfügbar: {e}"))?;
    let mut k = keys::PrivateKey::from(keys::ssh_key::private::Ed25519Keypair::from_seed(&seed));
    seed.fill(0);
    k.set_comment(comment);
    let private = k.to_openssh(keys::ssh_key::LineEnding::LF).map_err(|e| e.to_string())?.to_string();
    let public = k.public_key().to_openssh().map_err(|e| e.to_string())?;
    Ok((private, public))
}

/// Öffentlicher Schlüssel (eine Zeile wie in authorized_keys) zu einem gespeicherten privaten Schlüssel.
pub fn public_key_of(private: &str) -> Result<String, String> {
    let t = private.trim();
    let k = keys::decode_secret_key(t, None)
        .map_err(|e| format!("Schlüssel nicht lesbar (mit Passphrase geschützt?): {e}"))?;
    k.public_key().to_openssh().map_err(|e| e.to_string())
}

/// Skript wie ssh-copy-id: öffentlichen Schlüssel an ~/.ssh/authorized_keys anhängen, wenn er dort noch fehlt.
pub fn install_key_script(public: &str) -> Result<String, String> {
    let line = public.trim();
    // Steht in doppelten Anführungszeichen innerhalb von `sh -c '…'`: nichts, was dort etwas bedeutet.
    if line.chars().any(|c| "\n\r'\"$`\\".contains(c)) || !["ssh-", "ecdsa-", "sk-"].iter().any(|p| line.starts_with(p)) {
        return Err("Ungültiger öffentlicher Schlüssel".into());
    }
    Ok(posix(&format!(
        "umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF \"{line}\" ~/.ssh/authorized_keys && echo vorhanden || (echo \"{line}\" >> ~/.ssh/authorized_keys && echo eingetragen))"
    )))
}

/// Prüft einen privaten Schlüssel: OpenSSH, PEM (PKCS#1, PKCS#8, EC/SEC1, auch verschlüsselt) oder PuTTY .ppk v2/v3,
/// alle Typen (ed25519, ECDSA, RSA). Verschlüsselte Schlüssel lassen sich ohne Passphrase nur grob prüfen;
/// ganz geprüft wird beim Verbinden (Passphrase = Passwort).
pub fn check_private_key(text: &str) -> Result<(), String> {
    let t = text.trim();
    if t.chars().count() > KEY_MAX_CHARS {
        return Err("Schlüssel ist zu gross (höchstens 16 KB)".into());
    }
    if let Some(rest) = t.strip_prefix("PuTTY-User-Key-File-") {
        // Kopfzeile «PuTTY-User-Key-File-3: ssh-ed25519»
        let (version, alg) = rest.lines().next().and_then(|l| l.split_once(": ")).ok_or("Ungültige PuTTY-Schlüsseldatei")?;
        if !["2", "3"].contains(&version) {
            return Err(format!("PuTTY-Schlüsseldatei Version {version} wird nicht unterstützt (nur 2 und 3)"));
        }
        if t.contains("\nEncryption: none") {
            keys::PrivateKey::from_ppk(t, None).map_err(|e| format!("PuTTY-Schlüsseldatei nicht lesbar: {e}"))?;
        }
        alg.parse::<keys::Algorithm>().map_err(|_| format!("Unbekannter Schlüsseltyp {alg}"))?;
        return Ok(());
    }
    let first = t.lines().next().unwrap_or("").trim();
    if first.starts_with("ssh-") || first.starts_with("ecdsa-") || first.contains("PUBLIC KEY") {
        return Err("Das ist ein öffentlicher Schlüssel. Nötig ist der private Schlüssel (bei OpenSSH die Datei ohne .pub).".into());
    }
    if first.contains("CERTIFICATE") {
        return Err("Das ist ein Zertifikat, kein privater SSH-Schlüssel.".into());
    }
    if t.contains("Proc-Type: 4,ENCRYPTED") {
        // Altes OpenSSL-Format mit Passphrase: russh entschlüsselt davon nur AES-128-CBC.
        return if t.contains("DEK-Info: AES-128-CBC,") {
            Ok(())
        } else {
            Err("Diese Verschlüsselung des PEM-Schlüssels wird nicht unterstützt. Umwandeln ins OpenSSH-Format: ssh-keygen -p -f schluesseldatei".into())
        };
    }
    if first == "-----BEGIN ENCRYPTED PRIVATE KEY-----" {
        return Ok(());
    }
    match keys::decode_secret_key(t, None) {
        Ok(_) | Err(keys::Error::KeyIsEncrypted) => Ok(()),
        Err(_) => Err("Kein gültiger privater SSH-Schlüssel. Unterstützt: OpenSSH, PEM (RSA, EC, PKCS#8) oder PuTTY (.ppk).".into()),
    }
}

pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: Option<String>,
    pub key: Option<String>,
    pub trusted: Option<String>,
    pub opts: Options,
    /// Nur für die Shell: Portweiterleitungen.
    pub forwards: Vec<forward::Rule>,
    /// Sprungserver (ProxyJump): erst dorthin, dann durch ihn weiter (eine Stufe).
    pub jump: Option<Box<Target>>,
}

impl Drop for Target {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.password);
        zeroize::Zeroize::zeroize(&mut self.key);
    }
}

/// Verbindungsoptionen pro Eintrag der Bibliothek.
#[derive(Clone, Copy, Default, Debug)]
pub struct Options {
    /// Veraltete Algorithmen zusätzlich anbieten (SHA-1, CBC, 3DES, ssh-rsa), am Ende der Liste.
    pub legacy: bool,
    /// Sekunden zwischen Keepalives, 0 = aus.
    pub keepalive: u32,
    pub compression: bool,
    /// Zuerst mit den Schlüsseln aus Pageant bzw. dem Windows-OpenSSH-Agenten anmelden.
    pub agent: bool,
    /// Agenten an den Server weiterreichen (nur Shell).
    pub agent_forward: bool,
}

const KEX: &[kex::Name] = &[
    kex::MLKEM768X25519_SHA256,
    kex::CURVE25519,
    kex::CURVE25519_PRE_RFC_8731,
    kex::ECDH_SHA2_NISTP256,
    kex::ECDH_SHA2_NISTP384,
    kex::ECDH_SHA2_NISTP521,
    kex::DH_GEX_SHA256,
    kex::DH_G16_SHA512,
    kex::DH_G18_SHA512,
    kex::DH_G14_SHA256,
];
const KEX_LEGACY: &[kex::Name] = &[kex::DH_G14_SHA1, kex::DH_GEX_SHA1, kex::DH_G1_SHA1];
/// Keine Verfahren, sondern Signale (Erweiterungen, «strict kex» gegen Terrapin); gehören immer dazu.
const KEX_EXT: &[kex::Name] = &[kex::EXTENSION_SUPPORT_AS_CLIENT, kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT];
const CIPHERS: &[cipher::Name] =
    &[cipher::CHACHA20_POLY1305, cipher::AES_256_GCM, cipher::AES_128_GCM, cipher::AES_256_CTR, cipher::AES_192_CTR, cipher::AES_128_CTR];
const CIPHERS_LEGACY: &[cipher::Name] = &[cipher::AES_256_CBC, cipher::AES_192_CBC, cipher::AES_128_CBC, cipher::TRIPLE_DES_CBC];
const MACS: &[mac::Name] = &[mac::HMAC_SHA512_ETM, mac::HMAC_SHA256_ETM, mac::HMAC_SHA512, mac::HMAC_SHA256];
const MACS_LEGACY: &[mac::Name] = &[mac::HMAC_SHA1_ETM, mac::HMAC_SHA1];

/// Algorithmen-Reihenfolge (modern zuerst) und Keepalive. Nur was russh selbst implementiert.
pub fn config(o: Options) -> client::Config {
    use keys::{Algorithm, EcdsaCurve, HashAlg};
    fn pick<T: Clone>(modern: &[T], legacy: &[T], on: bool) -> Vec<T> {
        [modern, if on { legacy } else { &[] }].concat()
    }
    let mut key = vec![
        Algorithm::Ed25519,
        Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 },
        Algorithm::Ecdsa { curve: EcdsaCurve::NistP384 },
        Algorithm::Ecdsa { curve: EcdsaCurve::NistP521 },
        Algorithm::Rsa { hash: Some(HashAlg::Sha512) },
        Algorithm::Rsa { hash: Some(HashAlg::Sha256) },
    ];
    if o.legacy {
        key.push(Algorithm::Rsa { hash: None }); // ssh-rsa mit SHA-1
    }
    let compression =
        if o.compression { vec![compression::ZLIB_LEGACY, compression::ZLIB, compression::NONE] } else { vec![compression::NONE] };
    client::Config {
        preferred: russh::Preferred {
            kex: [pick(KEX, KEX_LEGACY, o.legacy), KEX_EXT.to_vec()].concat().into(),
            key: key.into(),
            cipher: pick(CIPHERS, CIPHERS_LEGACY, o.legacy).into(),
            mac: pick(MACS, MACS_LEGACY, o.legacy).into(),
            compression: compression.into(),
            ..Default::default()
        },
        keepalive_interval: (o.keepalive > 0).then(|| std::time::Duration::from_secs(o.keepalive.into())),
        ..Default::default()
    }
}

/// Bekannte Schlüsseltypen nach vorn (Reihenfolge sonst unverändert); RSA zählt mit jedem Hash als bekannt.
fn prefer_known(key: &mut [keys::Algorithm], known: &[keys::Algorithm]) {
    use keys::Algorithm::Rsa;
    let same = |a: &keys::Algorithm, k: &keys::Algorithm| matches!((a, k), (Rsa { .. }, Rsa { .. })) || a == k;
    key.sort_by_key(|a| !known.iter().any(|k| same(a, k)));
}

type Agent = keys::agent::client::AgentClient<Box<dyn keys::agent::client::AgentStream + Send + Unpin>>;

/// Laufender SSH-Agent: Pageant, sonst der OpenSSH-Agent von Windows; unter macOS/Linux `SSH_AUTH_SOCK`.
async fn agent() -> Result<Agent, String> {
    use keys::agent::client::AgentClient;
    #[cfg(windows)]
    let a = match AgentClient::connect_pageant().await {
        Ok(a) => Ok(a.dynamic()),
        Err(_) => AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await.map(|a| a.dynamic()),
    };
    #[cfg(unix)]
    let a = AgentClient::connect_env().await.map(|a| a.dynamic());
    a.map_err(|e| format!("Kein SSH-Agent erreichbar (Pageant oder OpenSSH-Agent): {e}"))
}

/// Höchstens so viele Agent-Schlüssel anbieten: OpenSSH trennt nach `MaxAuthTries` (Standard 6) Fehlversuchen,
/// und Schlüssel oder Passwort brauchen danach noch einen Versuch.
const AGENT_MAX: usize = 4;

/// Schlüssel des Agenten durchprobieren. `false`, wenn keiner passt oder kein Agent läuft. russh fragt pro Schlüssel
/// zuerst ohne Signatur (`publickey` ohne Unterschrift, Antwort `PK_OK`); der Agent signiert nur, was der Server nimmt.
async fn agent_auth(h: &mut Handle<Client>, user: &str) -> Result<(), Option<russh::MethodSet>> {
    let mut a = match agent().await {
        Ok(a) => a,
        Err(e) => {
            tracing::info!("{e}");
            return Err(None);
        }
    };
    let Ok(ids) = a.request_identities().await else { return Err(None) };
    let hash = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    let keys = ids.into_iter().filter_map(|id| match id {
        keys::agent::AgentIdentity::PublicKey { key, .. } => Some(key),
        _ => None,
    });
    let mut left = None;
    for key in keys.take(AGENT_MAX) {
        match h.authenticate_publickey_with(user, key, hash, &mut a).await {
            Ok(r) if r.success() => return Ok(()),
            Ok(client::AuthResult::Failure { remaining_methods, .. }) => {
                // Server nimmt keine Schlüssel (mehr) an: weitere Versuche kosten nur MaxAuthTries.
                let stop = !remaining_methods.contains(&russh::MethodKind::PublicKey);
                left = Some(remaining_methods);
                if stop {
                    break;
                }
            }
            _ => {}
        }
    }
    Err(left)
}

/// SSH-Schlüssel auf einem FIDO2-Sicherheitsschlüssel (`…-sk`): unterschreibt per Berührung (und PIN, falls
/// der Schlüssel sie verlangt); die Schlüsseldatei enthält nur den Verweis (key handle), nicht das Geheimnis.
struct SkSigner {
    alg: &'static str,
    app: String,
    handle: Vec<u8>,
    flags: u8,
    host: String,
    user: String,
}

struct SkError(String);
impl From<russh::SendError> for SkError {
    fn from(_: russh::SendError) -> Self {
        SkError("Verbindung unterbrochen".into())
    }
}

impl SkSigner {
    fn from_key(pk: &keys::PrivateKey, t: &Target) -> Option<Self> {
        let kd = pk.key_data();
        let (alg, app, handle, flags) = if let Some(k) = kd.sk_ed25519() {
            ("sk-ssh-ed25519@openssh.com", k.public().application(), k.key_handle(), k.flags())
        } else {
            let k = kd.sk_ecdsa_p256()?;
            ("sk-ecdsa-sha2-nistp256@openssh.com", k.public().application(), k.key_handle(), k.flags())
        };
        Some(Self { alg, app: app.to_string(), handle: handle.to_vec(), flags, host: t.host.clone(), user: t.user.clone() })
    }
}

impl russh::Signer for SkSigner {
    type Error = SkError;

    async fn auth_sign(&mut self, _: &keys::agent::AgentIdentity, _: Option<keys::HashAlg>, mut data: Vec<u8>) -> Result<Vec<u8>, SkError> {
        let verify = self.flags & crate::fido::SK_USER_VERIFICATION_REQD != 0;
        let presence = self.flags & crate::fido::SK_USER_PRESENCE_REQD != 0;
        let ask = |instructions: &str, prompts| Ask { id: 0, host: self.host.clone(), user: self.user.clone(), name: "Sicherheitsschlüssel".into(), instructions: instructions.into(), prompts };
        let pin = if verify && crate::fido::ASK_HERE {
            let a = ask_ui(ask("Dieser SSH-Schlüssel verlangt die PIN des Sicherheitsschlüssels.", vec![("PIN".into(), false)])).await;
            Some(a.and_then(|v| v.into_iter().next()).ok_or(SkError("Anmeldung abgebrochen.".into()))?)
        } else {
            None
        };
        // Hinweis ohne Antwort, solange der Schlüssel auf die Berührung wartet (Windows zeigt eigenes Fenster).
        let note = (presence && crate::fido::ASK_HERE).then(|| notice(ask("Berühren Sie jetzt den Sicherheitsschlüssel.", Vec::new())));
        let (app, handle, msg) = (self.app.clone(), self.handle.clone(), data.clone());
        let r = tokio::task::spawn_blocking(move || crate::fido::get_assertion(&app, &msg, &handle, presence, verify, pin.as_deref()))
            .await
            .unwrap_or_else(|e| Err(format!("Sicherheitsschlüssel: {e}")));
        if let Some(id) = note {
            notice_done(id);
        }
        let sig = r.and_then(|a| crate::fido::ssh_signature(self.alg, &a)).map_err(SkError)?;
        data.extend_from_slice(&(sig.len() as u32).to_be_bytes());
        data.extend_from_slice(&sig);
        Ok(data)
    }
}

/// Rückfrage des Servers (keyboard-interactive) an die Oberfläche; `run()` setzt `ASK` (Ereignis «ssh-prompt»),
/// die Antwort kommt über `ssh_prompt_answer` zurück.
#[derive(Clone, Serialize)]
pub struct Ask {
    pub id: u64,
    pub host: String,
    pub user: String,
    pub name: String,
    pub instructions: String,
    /// (Text, sichtbar tippen)
    pub prompts: Vec<(String, bool)>,
}

pub static ASK: std::sync::OnceLock<Box<dyn Fn(Ask) + Send + Sync>> = std::sync::OnceLock::new();
type Reply = tokio::sync::oneshot::Sender<Option<Vec<String>>>;
static WAITING: std::sync::LazyLock<Mutex<HashMap<u64, Reply>>> = std::sync::LazyLock::new(Default::default);

/// Antwort der Oberfläche; `None` = abgebrochen.
pub fn answer(id: u64, answers: Option<Vec<String>>) {
    if let Some(tx) = WAITING.lock().unwrap().remove(&id) {
        let _ = tx.send(answers);
    }
}

async fn ask_ui(mut a: Ask) -> Option<Vec<String>> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let show = ASK.get()?;
    a.id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    WAITING.lock().unwrap().insert(a.id, tx);
    let id = a.id;
    show(a);
    let r = tokio::time::timeout(std::time::Duration::from_secs(300), rx).await;
    WAITING.lock().unwrap().remove(&id);
    if r.is_err() {
        notice_done(id); // Auch eine noch wartende Rückfrage aus der Oberfläche entfernen.
    }
    r.ok().and_then(|r| r.ok()).flatten()
}

/// Hinweis ohne Eingabe (keine `prompts`); schliesst mit `notice_done`.
fn notice(mut a: Ask) -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1 << 40);
    a.id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if let Some(show) = ASK.get() {
        show(a.clone());
    }
    a.id
}

pub static ASK_DONE: std::sync::OnceLock<Box<dyn Fn(u64) + Send + Sync>> = std::sync::OnceLock::new();

fn notice_done(id: u64) {
    if let Some(done) = ASK_DONE.get() {
        done(id);
    }
}

/// Verdeckte Frage nach dem Passwort (nicht nach einem Code): darf das gespeicherte Passwort bekommen.
fn is_password_prompt(p: &str) -> bool {
    let p = p.to_lowercase();
    ["password", "passwort", "kennwort", "mot de passe", "passwd"].iter().any(|w| p.contains(w))
        && !["code", "otp", "token", "verification", "einmal", "pin"].iter().any(|w| p.contains(w))
}

/// keyboard-interactive bis zum Ergebnis. `None`, wenn der Server es gar nicht anbietet (keine Frage kam).
async fn keyboard_interactive(h: &mut Handle<Client>, t: &Target) -> Result<Option<bool>, String> {
    use client::KeyboardInteractiveAuthResponse as R;
    let e = |e: russh::Error| e.to_string();
    let mut r = h.authenticate_keyboard_interactive_start(&t.user, None).await.map_err(e)?;
    let mut stored = t.password.as_deref();
    let mut asked = false;
    // Server dürfen beliebig viele Runden schicken; nach 10 ist Schluss.
    for _ in 0..10 {
        let R::InfoRequest { name, instructions, prompts } = r else { break };
        asked = true;
        let answers = match prompts.as_slice() {
            [] => Vec::new(),
            [p] if !p.echo && is_password_prompt(&p.prompt) && stored.is_some() => vec![stored.take().unwrap_or_default().to_string()],
            _ => {
                let prompts = prompts.into_iter().map(|p| (p.prompt, p.echo)).collect();
                ask_ui(Ask { id: 0, host: t.host.clone(), user: t.user.clone(), name, instructions, prompts }).await.ok_or("Anmeldung abgebrochen.")?
            }
        };
        r = h.authenticate_keyboard_interactive_respond(answers).await.map_err(e)?;
    }
    Ok(match r {
        R::Success => Some(true),
        _ if asked => Some(false),
        _ => None,
    })
}

async fn authenticate(h: &mut Handle<Client>, t: &Target) -> Result<(), String> {
    let mut tried = Vec::new();
    // Was der Server nach dem letzten Fehlversuch noch anbietet.
    let mut left: Option<russh::MethodSet> = None;
    let note = |r: client::AuthResult, left: &mut Option<russh::MethodSet>| match r {
        client::AuthResult::Success => true,
        client::AuthResult::Failure { remaining_methods, .. } => {
            *left = Some(remaining_methods);
            false
        }
    };
    if t.opts.agent {
        match agent_auth(h, &t.user).await {
            Ok(()) => return Ok(()),
            Err(m) => left = m.or(left),
        }
        tried.push("SSH-Agent");
    }
    if let Some(pem) = &t.key {
        tried.push("Schlüssel");
        let pk = keys::decode_secret_key(pem, None)
            .or_else(|_| keys::decode_secret_key(pem, t.password.as_deref()))
            .map_err(|e| format!("SSH-Schlüssel nicht lesbar: {e}"))?;
        if let Some(mut sk) = SkSigner::from_key(&pk, t) {
            let r = h.authenticate_publickey_with(&t.user, pk.public_key().clone(), None, &mut sk).await.map_err(|e| e.0)?;
            if note(r, &mut left) {
                return Ok(());
            }
        } else {
            let hash = h.best_supported_rsa_hash().await.map_err(|e| e.to_string())?.flatten();
            let r = h
                .authenticate_publickey(&t.user, PrivateKeyWithHashAlg::new(Arc::new(pk), hash))
                .await
                .map_err(|e| e.to_string())?;
            if note(r, &mut left) {
                return Ok(());
            }
        }
    }
    if let Some(pw) = &t.password
        && left.as_ref().is_none_or(|m| m.contains(&russh::MethodKind::Password))
    {
        tried.push("Passwort");
        let r = h.authenticate_password(&t.user, pw).await.map_err(|e| e.to_string())?;
        if note(r, &mut left) {
            return Ok(());
        }
    }
    // PAM mit Einmalcode (2FA/TOTP), auch als zweiter Schritt nach Schlüssel oder Passwort; ohne gespeicherte
    // Zugangsdaten fragt der Server so oft das Passwort selbst ab.
    if left.as_ref().map_or(tried.is_empty(), |m| m.contains(&russh::MethodKind::KeyboardInteractive)) {
        match keyboard_interactive(h, t).await? {
            Some(true) => return Ok(()),
            Some(false) => tried.push("Rückfrage"),
            None => {}
        }
    }
    tracing::info!(user = %t.user, tried = ?tried, "SSH-Anmeldung abgelehnt");
    Err(if tried.is_empty() {
        format!("Anmeldung abgelehnt: Für {} ist weder Passwort noch Schlüssel gespeichert.", t.user)
    } else {
        format!("Anmeldung als {} abgelehnt (versucht: {}).", t.user, tried.join(", "))
    })
}

/// Verbinden (direkt oder über den Sprungserver), Host-Schlüssel prüfen, anmelden. Gemeinsam für Shell und Dateien.
pub async fn connect(t: &Target) -> Result<Handle<Client>, String> {
    let rejected = Arc::new(Mutex::new(None));
    let remote = t
        .forwards
        .iter()
        .filter_map(|r| match r {
            forward::Rule::Remote { listen, host, port } => Some((u32::from(*listen), (host.clone(), *port))),
            _ => None,
        })
        .collect();
    let mut client = Client {
        host: t.host.clone(),
        port: t.port,
        trusted: t.trusted.clone(),
        rejected: rejected.clone(),
        remote,
        agent_forward: t.opts.agent && t.opts.agent_forward,
        jump: None,
    };
    let mut config = config(t.opts);
    // Wie OpenSSH: Schlüsseltypen, die known_hosts für diesen Host schon kennt, zuerst anbieten. Sonst zeigt ein
    // Server mit ed25519 und RSA beim Umstieg plötzlich einen «neuen» Schlüssel (security-review-2026-11-11, S-09).
    if t.trusted.is_none()
        && let Ok(file) = known_hosts_file()
        && let Ok(known) = keys::known_hosts::known_host_keys_path(&t.host, t.port, &file)
    {
        let known: Vec<_> = known.iter().map(|(_, k)| k.algorithm()).collect();
        let mut key = config.preferred.key.to_vec();
        prefer_known(&mut key, &known);
        config.preferred.key = key.into();
    }
    let config = Arc::new(config);
    let fail = |e: russh::Error| {
        rejected.lock().unwrap().take().unwrap_or_else(|| match &e {
            russh::Error::IO(io) => crate::firstaid::net_error(&t.host, t.port, io),
            e => format!("Verbindung fehlgeschlagen: {e}"),
        })
    };
    let mut handle = match &t.jump {
        None => tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config, (t.host.as_str(), t.port), client))
            .await
            .map_err(|_| format!("Zeitüberschreitung beim Verbinden mit {}:{}", t.host, t.port))?
            .map_err(fail)?,
        Some(j) => {
            let jh = Box::pin(connect(j)).await.map_err(|e| {
                if e.starts_with(HOSTKEY_UNKNOWN) {
                    format!("Sprungserver {}: Server-Schlüssel noch nicht bestätigt. Bitte einmal direkt verbinden (Shell) und bestätigen.", j.host)
                } else {
                    format!("Sprungserver {}: {e}", j.host)
                }
            })?;
            let ch = jh
                .channel_open_direct_tcpip(t.host.as_str(), t.port.into(), "127.0.0.1", 0)
                .await
                .map_err(|e| format!("Sprungserver {} erreicht {}:{} nicht: {e}", j.host, t.host, t.port))?;
            client.jump = Some(jh);
            tokio::time::timeout(CONNECT_TIMEOUT, client::connect_stream(config, ch.into_stream(), client))
                .await
                .map_err(|_| format!("Zeitüberschreitung beim Verbinden mit {}:{}", t.host, t.port))?
                .map_err(fail)?
        }
    };
    authenticate(&mut handle, t).await?;
    Ok(handle)
}

/// Einen Befehl ausführen und die Ausgabe zurückgeben (nur für einfache, lesende Abfragen).
pub async fn exec(t: &Target, cmd: &str) -> Result<String, String> {
    let (status, out) = run(t, cmd, usize::MAX, false).await?;
    if status != 0 {
        return Err(format!("Befehl fehlgeschlagen (Code {status})"));
    }
    Ok(out)
}

/// Befehl ausführen: Exit-Code und Ausgabe (höchstens `max` Bytes, Rest abgeschnitten; mit `stderr` auch die
/// Fehlerausgabe). Exit-Code 255 = Programm ohne Code beendet (Signal).
pub async fn run(t: &Target, cmd: &str, max: usize, stderr: bool) -> Result<(u32, String), String> {
    let h = connect(t).await?;
    let mut ch = h.channel_open_session().await.map_err(|e| e.to_string())?;
    ch.exec(true, cmd.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut status = 255;
    while let Some(m) = ch.wait().await {
        match m {
            ChannelMsg::Data { data } => out.extend_from_slice(&data[..data.len().min(max.saturating_sub(out.len()))]),
            ChannelMsg::ExtendedData { data, .. } if stderr => out.extend_from_slice(&data[..data.len().min(max.saturating_sub(out.len()))]),
            ChannelMsg::ExitStatus { exit_status } => status = exit_status,
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    let _ = h.disconnect(russh::Disconnect::ByApplication, "", "de").await;
    Ok((status, String::from_utf8_lossy(&out).into_owned()))
}

/// Zeilen «benutzer port» aus /etc/sesam-rdp/ports (Setup-Script); Unbrauchbares wird übersprungen.
pub fn parse_ports(text: &str) -> Vec<(String, u16)> {
    text.lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            let (u, p) = (it.next()?, it.next()?.parse().ok()?);
            (it.next().is_none() && u.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))).then(|| (u.to_string(), p))
        })
        .collect()
}

/// Befehl für eine gehaltene Shell: in der tmux-Sitzung `name` (anhängen oder neu). tmux soll nur halten, sonst
/// unsichtbar sein: eigener tmux-Server (`-L sesam`, ohne ~/.tmux.conf, die tmux-Sitzungen des Benutzers bleiben
/// unberührt), Maus aus (Markieren, Rechtsklick und Mausrad macht Sesam; kein tmux-Menü mit «Split», kein
/// Kopiermodus, der die nächste Taste schluckt), kein Wechsel in den Alternativbildschirm (die Ausgabe landet im
/// Verlauf von Sesam), keine Statuszeile, kein Esc-Verzug, OSC 52 für Programme wie vim, kein Präfix-Kürzel.
/// Was vor `new-session` steht, kann tmux seit 1.x; was bei altem tmux scheitern kann, steht hinten (tmux bricht dann
/// nur die folgenden Befehle ab). Sitzungen älterer Sesam-Versionen auf dem Standard-Server werden weiter angehängt.
/// Fehlt tmux: Hinweis und eine normale Login-Shell.
const NO_TMUX: &str = "[Sesam] tmux fehlt auf diesem Server; die Shell läuft ohne Halten weiter.";

pub fn tmux_command(name: &str) -> Result<String, String> {
    if name.is_empty() || name.len() > 64 || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Ungültiger Sitzungsname".into());
    }
    Ok(posix(&format!(
        "if command -v tmux >/dev/null 2>&1; then \
if tmux has-session -t ={name} 2>/dev/null; then exec tmux attach-session -t ={name}; fi; \
exec tmux -L sesam -f /dev/null start-server \\; set-option -g history-limit 50000 \\; set-option -ga terminal-overrides \",*:smcup@:rmcup@\" \\; \
new-session -A -s {name} \\; set-option status off \\; set-option -s escape-time 0 \\; set-option -s set-clipboard on \\; set-option prefix None; \
else printf \"\\033[2m%s\\033[0m\\r\\n\" \"{NO_TMUX}\"; exec \"${{SHELL:-/bin/sh}}\" -l; fi"
    )))
}

/// Gehaltene Sesam-Sitzungen (tmux, Name beginnt mit «sesam-»): Name, angehängt ja/nein, gestartet (Unix-Zeit).
pub async fn tmux_list(h: &Handle<Client>) -> Result<Vec<(String, bool, u64)>, String> {
    let o = crate::scp::Remote::run(h, posix("{ tmux -L sesam ls -F \"#{session_name} #{session_attached} #{session_created}\"; tmux ls -F \"#{session_name} #{session_attached} #{session_created}\"; } 2>/dev/null")).await?;
    Ok(String::from_utf8_lossy(&o.out)
        .lines()
        .filter_map(|l| {
            let mut it = l.split(' ');
            let (n, a, c) = (it.next()?, it.next()?, it.next()?);
            n.starts_with("sesam-").then(|| (n.to_string(), a != "0", c.parse().unwrap_or(0)))
        })
        .collect())
}

pub async fn tmux_kill(h: &Handle<Client>, name: &str) -> Result<(), String> {
    tmux_command(name)?; // prüft den Namen
    if !name.starts_with("sesam-") {
        return Err("Nur Sitzungen von Sesam".into());
    }
    let o = crate::scp::Remote::run(h, posix(&format!("tmux -L sesam kill-session -t ={name} 2>/dev/null || tmux kill-session -t ={name}"))).await?;
    if o.code == 0 { Ok(()) } else { Err(String::from_utf8_lossy(&o.err).trim().to_string()) }
}

/// Wie `open`, mit `hold` = Name einer tmux-Sitzung, in der die Shell läuft (übersteht Unterbrüche).
pub async fn open_with(t: Target, cols: u32, rows: u32, on_event: crate::relay::Relay<ShellEvent>, hold: Option<&str>) -> Result<Shell, String> {
    let handle = Arc::new(connect(&t).await?);
    let note = on_event.clone();
    let forwards = forward::start(&handle, &t.forwards, move |m| {
        let _ = note.send(ShellEvent::Data { data: format!("\x1b[2m[Sesam] {m}\x1b[0m\r\n").into_bytes() });
    })
    .await;
    let channel = handle.channel_open_session().await.map_err(|e| e.to_string())?;
    channel.request_pty(false, "xterm-256color", cols, rows, 0, 0, &[]).await.map_err(|e| e.to_string())?;
    if t.opts.agent && t.opts.agent_forward {
        channel.agent_forward(false).await.map_err(|e| e.to_string())?;
    }
    match hold {
        Some(name) => channel.exec(false, tmux_command(name)?).await.map_err(|e| e.to_string())?,
        None => channel.request_shell(false).await.map_err(|e| e.to_string())?,
    }
    let (mut reader, writer) = channel.split();

    tauri::async_runtime::spawn(async move {
        let mut reason = "Verbindung beendet".to_string();
        while let Some(msg) = reader.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    if on_event.send(ShellEvent::Data { data: data.to_vec() }).is_err() {
                        return; // Fenster geschlossen
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => reason = format!("Shell beendet (Code {exit_status})"),
                _ => {}
            }
        }
        let _ = on_event.send(ShellEvent::Closed { reason });
    });

    Ok(Shell { handle, writer, _forwards: forwards })
}

impl Shell {
    pub async fn write(&self, data: Vec<u8>) -> Result<(), String> {
        self.writer.data_bytes(data).await.map_err(|e| e.to_string())
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), String> {
        self.writer.window_change(cols, rows, 0, 0).await.map_err(|e| e.to_string())
    }

    /// Verbindung für zusätzliche Befehle (ohne die Shell-Liste gesperrt zu halten).
    pub fn handle(&self) -> Arc<Handle<Client>> {
        self.handle.clone()
    }

    pub async fn close(self) {
        let _ = self.writer.close().await;
        let _ = self.handle.disconnect(russh::Disconnect::ByApplication, "", "de").await;
    }
}

#[cfg(test)]
mod tests {
    /// Sicherheitsschlüssel-Datei (ed25519-sk) lesen und eine Signatur wie vom Schlüssel bilden: OpenSSH-Prüfung
    /// (ssh-key) muss sie annehmen. Der Schlüssel selbst wird hier nachgebildet.
    #[test]
    fn sk_schluessel_signatur_prueft() {
        use russh::keys::ssh_key::{self, private, public};
        use russh::keys::signature::{Signer, Verifier};
        use sha2::{Digest, Sha256};
        let kp = private::Ed25519Keypair::from_seed(&[7; 32]);
        let sk = private::SkEd25519::new(public::SkEd25519::new(kp.public, "ssh:"), 0x01, vec![1, 2, 3]).unwrap();
        let pk = ssh_key::PrivateKey::new(private::KeypairData::SkEd25519(sk), "test").unwrap();
        let pem = pk.to_openssh(ssh_key::LineEnding::LF).unwrap();
        let pk = super::keys::decode_secret_key(&pem, None).unwrap();
        let t = super::Target { host: "h".into(), port: 22, user: "u".into(), password: None, key: None, trusted: None, opts: Default::default(), forwards: Vec::new(), jump: None };
        let signer = super::SkSigner::from_key(&pk, &t).expect("sk-Schlüssel erkannt");
        assert_eq!((signer.app.as_str(), signer.handle.as_slice(), signer.flags), ("ssh:", &[1u8, 2, 3][..], 0x01));
        let msg = b"zu signierende Daten";
        let mut auth = Sha256::digest(b"ssh:").to_vec();
        auth.push(0x01);
        auth.extend_from_slice(&42u32.to_be_bytes());
        let mut signed = auth.clone();
        signed.extend_from_slice(&Sha256::digest(msg));
        let raw: ssh_key::Signature = kp.sign(&signed);
        let blob = crate::fido::ssh_signature(signer.alg, &crate::fido::Assertion { auth_data: auth, signature: raw.as_bytes().to_vec() }).unwrap();
        let sig = ssh_key::Signature::try_from(blob.as_slice()).unwrap();
        pk.public_key().key_data().verify(msg, &sig).expect("Signatur gültig");
    }

    /// Gegen einen sshd mit nur keyboard-interactive (PAM), `SESAM_TEST_KBD=host:port:benutzer:passwort`: gespeichertes
    /// Passwort geht in die Passwortfrage, ohne Passwort fragt die Oberfläche (hier: Antwort aus dem Test).
    #[tokio::test]
    #[ignore]
    async fn echter_server_keyboard_interactive() {
        let v = std::env::var("SESAM_TEST_KBD").expect("SESAM_TEST_KBD");
        let p: Vec<String> = v.splitn(4, ':').map(String::from).collect();
        let pw = p[3].clone();
        let _ = super::ASK.set(Box::new(move |a| {
            let reply = if a.prompts.iter().any(|(t, _)| t.contains("assword")) { Some(vec![pw.clone()]) } else { None };
            tokio::spawn(async move { super::answer(a.id, reply) });
        }));
        let mut t = super::Target { host: p[0].clone(), port: p[1].parse().unwrap(), user: p[2].clone(), password: Some(p[3].clone()), key: None, trusted: None, opts: Default::default(), forwards: Vec::new(), jump: None };
        if let Err(e) = super::connect(&t).await {
            t.trusted = Some(e.rsplit('|').next().unwrap().to_string());
        }
        super::connect(&t).await.expect("gespeichertes Passwort");
        t.password = None;
        super::connect(&t).await.expect("Passwort über die Rückfrage");
        t.password = Some("falsch".into());
        let e = super::connect(&t).await.err().expect("falsches Passwort");
        assert!(e.contains("abgelehnt") || e.contains("abgebrochen"), "{e}");
    }

    #[test]
    fn passwortfrage_von_codefrage_trennen() {
        for p in ["Password: ", "(mike@host) Password:", "Passwort: ", "Kennwort:"] {
            assert!(super::is_password_prompt(p), "{p}");
        }
        for p in ["Verification code: ", "One-time password (OTP): ", "Enter PIN for token:", "Einmalcode:"] {
            assert!(!super::is_password_prompt(p), "{p}");
        }
    }

    use super::*;

    #[test]
    fn tmux_befehl_und_namen() {
        let c = tmux_command("sesam-ab12-0").unwrap();
        assert!(c.contains("new-session -A -s sesam-ab12-0") && c.contains("status off") && c.contains("prefix None") && c.contains("set-clipboard on"));
        // Eigener Server ohne Benutzer-Konfiguration, Maus bleibt bei Sesam, Ausgabe im Verlauf von Sesam.
        assert!(c.contains("tmux -L sesam -f /dev/null") && !c.contains("mouse on") && c.contains("smcup@:rmcup@") && c.contains("history-limit"));
        // Ältere gehaltene Sitzung auf dem Standard-Server wird angehängt.
        assert!(c.find("has-session -t =sesam-ab12-0").unwrap() < c.find("-L sesam").unwrap());
        // Was bei altem tmux scheitern kann, steht hinten; was vor new-session steht, darf nicht scheitern.
        assert!(c.find("history-limit").unwrap() < c.find("new-session").unwrap() && c.find("status off").unwrap() < c.find("set-clipboard").unwrap() && c.find("set-clipboard").unwrap() < c.find("prefix None").unwrap());
        assert!(c.contains("tmux fehlt"));
        assert!(tmux_command("x; rm -rf ~").is_err() && tmux_command("").is_err());
        // Läuft über sh, auch wenn die Login-Shell fish oder tcsh ist; innen keine einfachen Anführungszeichen.
        assert!(c.starts_with("sh -c '") && c.ends_with('\'') && !c[7..c.len() - 1].contains('\''));
        assert!(!PROBE.contains('\'') && posix(PROBE).starts_with("sh -c '"));
    }

    #[test]
    fn raspberry_erkennen() {
        let p = parse_probe("model=Raspberry Pi 5 Model B Rev 1.0\nid=debian\ntemp=52.1'C\nthrottled=0x50000\n");
        assert_eq!((p.model.as_str(), p.os_id.as_str(), p.temp), ("Raspberry Pi 5 Model B Rev 1.0", "debian", Some(52.1)));
        assert!(!p.undervolt_now && p.undervolt_since_boot);
        let u = parse_probe("model=\nid=\"ubuntu\"\n");
        assert_eq!((u.model.as_str(), u.os_id.as_str(), u.temp), ("", "ubuntu", None));
    }

    #[test]
    fn schluessel_erzeugen_und_eintragen() {
        let (private, public) = generate_ed25519("sesam@test").unwrap();
        check_private_key(&private).unwrap();
        assert!(public.starts_with("ssh-ed25519 ") && public.ends_with(" sesam@test"));
        assert_eq!(public_key_of(&private).unwrap(), public);
        let s = install_key_script(&public).unwrap();
        assert!(s.contains(&public) && s.contains("authorized_keys") && s.contains("grep -qxF"));
        assert!(install_key_script("ssh-ed25519 AAA x'; rm -rf ~; '").is_err());
        assert!(install_key_script("ssh-ed25519 AAA $(id)").is_err() && install_key_script("ssh-ed25519 AAA \"x").is_err());
        assert!(s.starts_with("sh -c '") && !s[7..s.len() - 1].contains('\''));
        // Wie die Login-Shell des Servers es ausführt: zweimal, beim zweiten Mal schon vorhanden.
        #[cfg(unix)]
        {
            let home = std::env::temp_dir().join(format!("sesam-key-{}", std::process::id()));
            std::fs::create_dir_all(&home).unwrap();
            let run = || String::from_utf8(std::process::Command::new("sh").arg("-c").arg(&s).env("HOME", &home).output().unwrap().stdout).unwrap();
            assert_eq!((run().trim().to_string(), run().trim().to_string()), ("eingetragen".into(), "vorhanden".into()));
            assert_eq!(std::fs::read_to_string(home.join(".ssh/authorized_keys")).unwrap().trim(), public);
            std::fs::remove_dir_all(&home).unwrap();
        }
    }

    #[test]
    fn bekannte_schluesseltypen_zuerst() {
        use keys::{Algorithm, EcdsaCurve, HashAlg};
        let mut key = config(Options::default()).preferred.key.to_vec();
        prefer_known(&mut key, &[Algorithm::Rsa { hash: None }]);
        assert_eq!(&key[..3], [Algorithm::Rsa { hash: Some(HashAlg::Sha512) }, Algorithm::Rsa { hash: Some(HashAlg::Sha256) }, Algorithm::Ed25519]);
        prefer_known(&mut key, &[Algorithm::Ecdsa { curve: EcdsaCurve::NistP384 }]);
        assert_eq!(key[0], Algorithm::Ecdsa { curve: EcdsaCurve::NistP384 });
        let before = key.clone();
        prefer_known(&mut key, &[]);
        assert_eq!(key, before, "ohne Eintrag unverändert");
    }

    #[test]
    fn algorithm_lists() {
        let names = |c: &client::Config| {
            let p = &c.preferred;
            let mut v: Vec<String> = p.kex.iter().map(|n| n.as_ref().to_string()).collect();
            v.extend(p.cipher.iter().map(|n| n.as_ref().to_string()));
            v.extend(p.mac.iter().map(|n| n.as_ref().to_string()));
            v.extend(p.key.iter().map(|k| format!("{k:?}")));
            v
        };
        let old = ["diffie-hellman-group14-sha1", "aes128-cbc", "3des-cbc", "hmac-sha1", "Rsa { hash: None }"];
        let modern = config(Options::default());
        let m = names(&modern);
        assert_eq!(m[0], "mlkem768x25519-sha256");
        for o in old {
            assert!(!m.iter().any(|n| n == o), "{o} gehört nicht in die Standardliste");
        }
        assert!(m.iter().any(|n| n == "kex-strict-c-v00@openssh.com"));
        assert_eq!(modern.preferred.compression.iter().map(|c| c.as_ref()).collect::<Vec<_>>(), ["none"]);
        assert!(modern.keepalive_interval.is_none());

        let legacy = config(Options { legacy: true, keepalive: 30, compression: true, ..Default::default() });
        let l = names(&legacy);
        for o in old {
            assert!(l.iter().any(|n| n == o), "{o} fehlt");
        }
        assert_eq!(l[0], "mlkem768x25519-sha256", "Veraltetes nur hinten");
        assert_eq!(legacy.preferred.compression[0].as_ref(), "zlib@openssh.com");
        assert_eq!(legacy.keepalive_interval, Some(std::time::Duration::from_secs(30)));
    }

    // Wegwerf-Testschlüssel, nirgends verwendet.
    const ED25519: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACDlDxZLMtTky1GJaepWawf/6ZTZAVqZ4zqwxnxFmCZ0OQAAAJBRyIM9UciD
PQAAAAtzc2gtZWQyNTUxOQAAACDlDxZLMtTky1GJaepWawf/6ZTZAVqZ4zqwxnxFmCZ0OQ
AAAEDAbRRpxNt1PGb4ZeEvBw1crpg9Y5mqVYKHTBZweIBJ7OUPFksy1OTLUYlp6lZrB//p
lNkBWpnjOrDGfEWYJnQ5AAAACnNlc2FtLXRlc3QBAgM=
-----END OPENSSH PRIVATE KEY-----
";
    const ECDSA: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAaAAAABNlY2RzYS
1zaGEyLW5pc3RwMjU2AAAACG5pc3RwMjU2AAAAQQRKr8yoDtulBrXt8SPDr+vVtLZsTEmX
/gDNDAyvH5zXQWw/N0yi3dd2BrzKRC5Djrdn7anDvXcclM1APbmmnQM+AAAAqHb8ffd2/H
33AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEqvzKgO26UGte3x
I8Ov69W0tmxMSZf+AM0MDK8fnNdBbD83TKLd13YGvMpELkOOt2ftqcO9dxyUzUA9uaadAz
4AAAAhAK7qO10O11s59dxFopO6hn49e9Jb8n5SZkexWdm6MOW/AAAACnNlc2FtLXRlc3QB
AgMEBQ==
-----END OPENSSH PRIVATE KEY-----
";

    // PuTTY-Testschlüssel aus den Beispielen von `ssh-key` (Passphrase «123»).
    const PPK_ED25519: &str = "PuTTY-User-Key-File-3: ssh-ed25519
Encryption: none
Comment: user@example.com
Public-Lines: 2
AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XF
Sqti
Private-Lines: 1
AAAAILYGwiLRDBba4WxwpNRRc0cuxhfgXGVpINJuVsCPtZHt
Private-MAC: 94140d0344fad6aa1bf7b71e9c93db11ccac8a232f8a51e11c024869d608c82d
";
    const PPK_ED25519_ENC: &str = "PuTTY-User-Key-File-3: ssh-ed25519
Encryption: aes256-cbc
Comment: user@example.com
Public-Lines: 2
AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XF
Sqti
Key-Derivation: Argon2id
Argon2-Memory: 8192
Argon2-Passes: 34
Argon2-Parallelism: 1
Argon2-Salt: 63d1d43f7bf7700720496646a2f5ec17
Private-Lines: 1
DyWtExZ3dxFutnb12tIwXBC6kWdozrvP+r6faHKBGDb4+qEar9XBiC0BmGySMHUi
Private-MAC: 52fd00d4ef47ebc506e4e709486c0c6bc0606e24fe2c6cb1b3d168f4da238a66
";
    const PPK_ECDSA: &str = "PuTTY-User-Key-File-3: ecdsa-sha2-nistp256
Encryption: none
Comment: user@example.com
Public-Lines: 3
AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBHwf2HMM5TRX
vo2SQJjsNkiDD5KqiiNjrGVv3UUh+mMT5RHxiRtOnlqvjhQtBq0VpmpCV/PwUdhO
ig4vkbqAcEc=
Private-Lines: 1
AAAAIQDKeKZHdL+uNxIyJJN/A5iWAYlwesoKhkXOtDWcQjugeQ==
Private-MAC: 4df1d2227cb63bbbaf0821816cb82afffc2c97163d22afb114f68621a55b07c7
";

    #[test]
    fn accepted_keys() {
        for k in [ED25519, ECDSA, PPK_ED25519, PPK_ED25519_ENC, PPK_ECDSA] {
            assert!(check_private_key(k).is_ok(), "{:?}", check_private_key(k));
        }
        let rsa = "PuTTY-User-Key-File-3: ssh-rsa\nEncryption: aes256-cbc\n";
        assert!(check_private_key(rsa).is_ok());
        assert!(check_private_key("PuTTY-User-Key-File-1: ssh-ed25519\n").unwrap_err().contains("Version 1"));
        let broken = PPK_ED25519.replace("Private-MAC: 9", "Private-MAC: 8");
        assert!(check_private_key(&broken).is_err());
        assert!(check_private_key("kein Schlüssel").is_err());
        assert!(check_private_key(&format!("{ED25519}{}", "A".repeat(17000))).unwrap_err().contains("zu gross"));
        assert!(check_private_key("ssh-ed25519 AAAA… user@host").unwrap_err().contains("öffentlicher"));
    }

    /// PEM-Schlüssel, wie sie Azure, AWS oder OpenSSL ausgeben (Testschlüssel, nirgends hinterlegt).
    #[test]
    fn pem_keys() {
        let rsa = include_str!("testdata/keys/rsa-pkcs1-crlf.pem"); // Azure: PKCS#1, CRLF, 2498 Byte
        for (k, alg) in [
            (rsa, "rsa"),
            (include_str!("testdata/keys/ec-sec1.pem"), "ecdsa"),
            (include_str!("testdata/keys/ec-pkcs8.pem"), "ecdsa"),
            (include_str!("testdata/keys/ed25519-pkcs8.pem"), "ed25519"),
        ] {
            assert!(check_private_key(k).is_ok(), "{alg}: {:?}", check_private_key(k));
            // So liest `authenticate` und `public_key_of` den Schlüssel.
            assert!(public_key_of(k).unwrap().contains(alg), "{alg}");
        }
        let enc = include_str!("testdata/keys/ed25519-pkcs8-enc.pem");
        assert!(check_private_key(enc).is_ok());
        assert_eq!(keys::decode_secret_key(enc, Some("geheim")).unwrap().algorithm(), keys::Algorithm::Ed25519);
        let aes = include_str!("testdata/keys/rsa-pkcs1-aes128.pem");
        assert!(check_private_key(aes).is_ok());
        assert!(keys::decode_secret_key(aes, Some("geheim")).unwrap().algorithm().is_rsa());
        assert!(check_private_key(include_str!("testdata/keys/rsa-pkcs1-des3.pem")).unwrap_err().contains("ssh-keygen -p"));
        assert!(check_private_key(&rsa.replace("MII", "XXX")).unwrap_err().contains("PEM (RSA"));
    }

    #[test]
    fn ppk_decodes_for_login() {
        // So liest `authenticate` den Schlüssel: erst ohne, dann mit Passwort als Passphrase.
        assert_eq!(keys::decode_secret_key(PPK_ED25519, None).unwrap().algorithm(), keys::Algorithm::Ed25519);
        assert!(keys::decode_secret_key(PPK_ED25519_ENC, None).is_err());
        assert_eq!(keys::decode_secret_key(PPK_ED25519_ENC, Some("123")).unwrap().algorithm(), keys::Algorithm::Ed25519);
        assert!(keys::decode_secret_key(PPK_ECDSA, None).unwrap().algorithm().is_ecdsa());
    }
}

/// Server-Journal lesen für die RDP-Fehlersuche: als Benutzer aus «Sesam Test» (Tresor) einen Befehl ausführen.
/// `SESAM_SSH_JOURNAL=192.168.1.20 cargo test --lib probe_journal -- --ignored --nocapture`
/// Befehl über `SESAM_SSH_CMD` (Standard: GNOME-Remote-Desktop-Meldungen der letzten 10 Minuten).
#[cfg(test)]
mod ports_tests {
    #[test]
    fn parse_setup_ports() {
        let p = super::parse_ports("anna 3390\nbenutzer 3391\n\n# kommentar\nsesamtest 3392\nkaputt\nx y\n");
        assert_eq!(p, vec![("anna".into(), 3390), ("benutzer".into(), 3391), ("sesamtest".into(), 3392)]);
    }
}

#[cfg(test)]
mod probe {
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn probe_journal() {
        let Ok(host) = std::env::var("SESAM_SSH_JOURNAL") else { return };
        let cmd = std::env::var("SESAM_SSH_CMD").unwrap_or_else(|_| "journalctl --no-pager -o short-precise --since '-10min' -t gnome-remote-de -u gnome-remote-desktop -u gdm | tail -n 200".into());
        let appdata = std::path::PathBuf::from(std::env::var("APPDATA").unwrap()).join("ch.sesam.remote");
        let creds = crate::creds::load(&appdata.join("credentials.json")).unwrap();
        let c = creds.iter().find(|c| c.name == "Sesam Test").expect("«Sesam Test» fehlt");
        let pw = crate::vault::get(&crate::creds::vault_id(&c.id), crate::vault::Kind::Password).unwrap();
        let t = super::Target {
            host,
            port: 22,
            user: c.user.clone(),
            password: pw,
            key: None,
            trusted: std::env::var("SESAM_SSH_TRUST").ok(),
            opts: Default::default(),
            forwards: Vec::new(),
            jump: None,
        };
        let h = match super::connect(&t).await {
            Ok(h) => h,
            Err(e) => return println!("SSH: {e}"),
        };
        let mut ch = h.channel_open_session().await.unwrap();
        ch.exec(true, cmd.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        while let Some(m) = ch.wait().await {
            match m {
                russh::ChannelMsg::Data { data } | russh::ChannelMsg::ExtendedData { data, .. } => out.extend_from_slice(&data),
                russh::ChannelMsg::ExitStatus { .. } | russh::ChannelMsg::Eof => {}
                russh::ChannelMsg::Close => break,
                _ => {}
            }
        }
        println!("{}", String::from_utf8_lossy(&out));
    }
}
