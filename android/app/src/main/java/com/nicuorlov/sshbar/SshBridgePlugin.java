package com.nicuorlov.sshbar;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import androidx.activity.result.ActivityResult;
import android.database.Cursor;
import android.provider.OpenableColumns;

import org.bouncycastle.crypto.generators.SCrypt;
import java.io.ByteArrayOutputStream;
import java.text.Normalizer;

import net.schmizz.sshj.DefaultConfig;
import net.schmizz.sshj.SSHClient;
import net.schmizz.sshj.common.Buffer;
import net.schmizz.sshj.common.KeyType;
import net.schmizz.sshj.connection.channel.direct.DirectConnection;
import net.schmizz.sshj.connection.channel.direct.PTYMode;
import net.schmizz.sshj.connection.channel.direct.Session;
import net.schmizz.sshj.transport.verification.HostKeyVerifier;
import net.schmizz.sshj.userauth.UserAuthException;
import net.schmizz.sshj.userauth.keyprovider.KeyProvider;
import net.schmizz.sshj.userauth.method.AuthKeyboardInteractive;
import net.schmizz.sshj.userauth.method.ChallengeResponseProvider;
import net.schmizz.sshj.userauth.password.PasswordFinder;
import net.schmizz.sshj.userauth.password.Resource;

import org.bouncycastle.jce.provider.BouncyCastleProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Security;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Native half of SSHbar on Android: SSH connections through sshj, encrypted on-device storage
 * (Android Keystore) and a few platform services. Policy (host key trust, auth order, prompts)
 * lives in TypeScript (src/mobile/session.ts); this class only performs the steps it is asked to.
 */
@CapacitorPlugin(name = "SshBridge")
public class SshBridgePlugin extends Plugin {

    static {
        // Android ships a stripped-down "BC" provider; replace it with the full BouncyCastle that sshj
        // expects. Added last so Android's own providers (Keystore, Conscrypt) keep priority.
        Security.removeProvider("BC");
        Security.addProvider(new BouncyCastleProvider());
    }

    private static final String KEY_ALIAS = "sshbar-secrets";
    private static final String PREFS = "sshbar-secure";
    private static final int MAX_SYNC_FILE_BYTES = 32 * 1024 * 1024;
    private static final long MAX_SCRYPT_MEM_BYTES = 256L * 1024 * 1024;

    private final ExecutorService pool = Executors.newCachedThreadPool();
    /** Serializes memory-heavy scrypt derivations so concurrent calls don't OOM the heap. */
    private final ExecutorService scryptPool = Executors.newSingleThreadExecutor();
    private final Map<String, Conn> conns = new ConcurrentHashMap<>();
    /** In-flight sshOpen connections, so sshClose can abort them before they finish connecting. */
    private final Map<String, SSHClient> openingConns = new ConcurrentHashMap<>();
    // Register before dispatch so sshClose can also cancel a queued open. Connection ids are unique per attempt.
    private final Set<String> pendingOpens = ConcurrentHashMap.newKeySet();
    private final Map<String, KbdPending> kbdAnswers = new ConcurrentHashMap<>();
    /** Raw byte streams (remote desktop): a command's stdin/stdout or a direct-tcpip channel. */
    private final Map<String, Stream> streams = new ConcurrentHashMap<>();
    private final Set<String> openingStreams = ConcurrentHashMap.newKeySet();

    private static final class KbdPending {
        final String connId;
        final CompletableFuture<String> future;

        KbdPending(String connId, CompletableFuture<String> future) {
            this.connId = connId;
            this.future = future;
        }
    }

    private static final class Stream {
        final String connId;
        final java.io.Closeable channel;
        final OutputStream out;
        final ExecutorService writer = Executors.newSingleThreadExecutor();

        Stream(String connId, java.io.Closeable channel, OutputStream out) {
            this.connId = connId;
            this.channel = channel;
            this.out = out;
        }
    }

    private static final class Conn {
        final SSHClient client;
        volatile Session shellSession;
        volatile Session.Shell shell;
        final Map<String, Session> execs = new ConcurrentHashMap<>();
        final ExecutorService writer = Executors.newSingleThreadExecutor();
        volatile boolean closing;
        final AtomicBoolean closedEmitted = new AtomicBoolean(false);

        Conn(SSHClient client) {
            this.client = client;
        }
    }

    // ------------------------------------------------------------------ helpers

    private static String b64(byte[] data, int len) {
        return Base64.encodeToString(data, 0, len, Base64.NO_WRAP);
    }

    private static String friendly(Throwable e, String host, int port) {
        Throwable t = e;
        while (t.getCause() != null && t.getCause() != t && !(t instanceof UnknownHostException) && !(t instanceof ConnectException)) t = t.getCause();
        String where = host + ":" + port;
        if (t instanceof UnknownHostException) return "Host not found (" + where + ")";
        if (t instanceof ConnectException) return "Connection refused (" + where + ")";
        if (t instanceof NoRouteToHostException) return "Host unreachable (" + where + ")";
        if (t instanceof SocketTimeoutException) return "Connection to " + where + " timed out";
        String m = e.getMessage();
        return m != null ? m : e.getClass().getSimpleName();
    }

    private Conn conn(PluginCall call) {
        Conn c = conns.get(call.getString("id", ""));
        if (c == null) call.reject("This connection is closed");
        return c;
    }

    private void emitClosed(String id, Conn c, String reason) {
        if (!c.closedEmitted.compareAndSet(false, true)) return;
        JSObject o = new JSObject();
        o.put("id", id);
        o.put("reason", reason == null ? "" : reason);
        notifyListeners("closed", o);
    }

    private static List<String> allowed(SSHClient c) {
        List<String> out = new ArrayList<>();
        try {
            Collection<String> m = c.getUserAuth().getAllowedMethods();
            if (m != null) out.addAll(m);
        } catch (Exception ignored) {
        }
        return out;
    }

    private void resolveAuth(PluginCall call, SSHClient c, boolean ok) {
        JSObject r = new JSObject();
        r.put("ok", ok);
        r.put("allowed", new JSArray(ok ? new ArrayList<String>() : allowed(c)));
        boolean partial = false;
        try {
            partial = !ok && c.getUserAuth().hadPartialSuccess();
        } catch (Exception ignored) {
        }
        r.put("partial", partial);
        call.resolve(r);
    }

    // ------------------------------------------------------------------ platform services

    @PluginMethod
    public void appInfo(PluginCall call) {
        JSObject r = new JSObject();
        try {
            r.put("version", getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0).versionName);
        } catch (Exception e) {
            r.put("version", "");
        }
        call.resolve(r);
    }

    @PluginMethod
    public void readText(PluginCall call) {
        JSObject r = new JSObject();
        try {
            File f = new File(getContext().getFilesDir(), safeName(call.getString("name", "")));
            r.put("data", f.exists() ? new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8) : null);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Could not read file: " + e.getMessage());
        }
    }

    @PluginMethod
    public void writeText(PluginCall call) {
        File dir = getContext().getFilesDir();
        String name;
        try {
            name = safeName(call.getString("name", ""));
        } catch (IllegalArgumentException e) {
            call.reject(e.getMessage());
            return;
        }
        File tmp = new File(dir, name + "." + UUID.randomUUID().toString() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(call.getString("data", "").getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        } catch (Exception e) {
            tmp.delete();
            call.reject("Could not write " + name + ": " + e.getMessage());
            return;
        }
        if (!tmp.renameTo(new File(dir, name))) {
            tmp.delete();
            call.reject("Could not save " + name);
            return;
        }
        call.resolve();
    }

    private static String safeName(String n) {
        if (!n.matches("[A-Za-z0-9_.-]{1,64}") || n.startsWith(".")) throw new IllegalArgumentException("Invalid file name");
        return n;
    }

    private synchronized SecretKey secretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            kg.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
            return kg.generateKey();
        }
        return ((KeyStore.SecretKeyEntry) ks.getEntry(KEY_ALIAS, null)).getSecretKey();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void secureSet(PluginCall call) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, secretKey());
            byte[] iv = c.getIV();
            byte[] ct = c.doFinal(call.getString("value", "").getBytes(StandardCharsets.UTF_8));
            byte[] blob = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, blob, 0, iv.length);
            System.arraycopy(ct, 0, blob, iv.length, ct.length);
            prefs().edit().putString(call.getString("key", ""), b64(blob, blob.length)).apply();
            call.resolve();
        } catch (Exception e) {
            call.reject("Secure storage failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void secureGet(PluginCall call) {
        JSObject r = new JSObject();
        String stored = prefs().getString(call.getString("key", ""), null);
        if (stored == null) {
            r.put("value", null);
            call.resolve(r);
            return;
        }
        try {
            byte[] blob = Base64.decode(stored, Base64.NO_WRAP);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, blob, 0, 12));
            r.put("value", new String(c.doFinal(blob, 12, blob.length - 12), StandardCharsets.UTF_8));
        } catch (Exception e) {
            // unreadable (e.g. the Keystore key is gone after a backup restore): no value, but say so,
            // so file sync doesn't take it for a deletion
            r.put("value", null);
            r.put("unreadable", true);
        }
        call.resolve(r);
    }

    @PluginMethod
    public void secureRemove(PluginCall call) {
        prefs().edit().remove(call.getString("key", "")).apply();
        call.resolve();
    }

    /** One-time move of encrypted host overrides. Commit the marker with the
     * moves so later syncs cannot turn imported values into new overrides. */
    @PluginMethod
    public void isolatePhoneSecrets(PluginCall call) {
        SharedPreferences p = prefs();
        final String marker = "__isolated_phone_secrets_v1__";
        if (!p.contains(marker)) {
            SharedPreferences.Editor edit = p.edit();
            JSArray keys = call.getArray("keys");
            if (keys == null) {
                call.reject("Missing host keys");
                return;
            }
            for (int i = 0; i < keys.length(); i++) {
                String key = keys.optString(i, "");
                if (!key.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,63}:(password|key|passphrase)")) continue;
                String value = p.getString(key, null);
                if (value == null || p.contains("phone:" + key)) continue;
                edit.putString("phone:" + key, value).remove(key);
            }
            edit.putBoolean(marker, true).apply();
        }
        call.resolve();
    }

    @PluginMethod
    public void clipboardRead(PluginCall call) {
        ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        JSObject r = new JSObject();
        CharSequence text = "";
        if (cm != null && cm.hasPrimaryClip() && cm.getPrimaryClip() != null && cm.getPrimaryClip().getItemCount() > 0) {
            text = cm.getPrimaryClip().getItemAt(0).coerceToText(getContext());
        }
        r.put("text", text == null ? "" : text.toString());
        call.resolve(r);
    }

    @PluginMethod
    public void clipboardWrite(PluginCall call) {
        ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("SSHbar", call.getString("text", "")));
        call.resolve();
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.matches("(?i)^(https?://|mailto:).*")) {
            call.reject("Unsupported link");
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("No app available to open link: " + e.getMessage());
        }
    }

    // ------------------------------------------------------------------ sync file (Storage Access Framework)

    /** Let the user open or create the sync file in any document provider (Drive, Dropbox, local, Syncthing…). */
    @PluginMethod
    public void pickDocument(PluginCall call) {
        try {
            boolean create = "create".equals(call.getString("mode", "open"));
            Intent i = new Intent(create ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType(create ? "application/json" : "*/*");
            if (create) i.putExtra(Intent.EXTRA_TITLE, call.getString("name", "sshbar-sync.json"));
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(call, i, "onDocumentPicked");
        } catch (Exception e) {
            call.reject("Could not open the file picker: " + e.getMessage());
        }
    }

    @ActivityCallback
    private void onDocumentPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != android.app.Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject r = new JSObject();
            r.put("uri", null);
            call.resolve(r);
            return;
        }
        Uri uri = result.getData().getData();
        try {
            getContext().getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception ignored) {
            // some providers only grant per-session access; it still works until the app restarts
        }
        String name = uri.getLastPathSegment();
        try (Cursor c = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) name = c.getString(0);
        } catch (Exception ignored) {
        }
        JSObject r = new JSObject();
        r.put("uri", uri.toString());
        r.put("name", name);
        call.resolve(r);
    }

    @PluginMethod
    public void readUri(PluginCall call) {
        final String uri = call.getString("uri", "");
        final Uri parsed = Uri.parse(uri);
        if (!"content".equals(parsed.getScheme())) {
            call.reject("Unsupported URI scheme");
            return;
        }
        pool.execute(() -> {
            try (InputStream in = getContext().getContentResolver().openInputStream(parsed)) {
                if (in == null) {
                    call.reject("Could not read the sync file: provider returned no stream");
                    return;
                }
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[65536];
                int n;
                int total = 0;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > MAX_SYNC_FILE_BYTES) {
                        call.reject("The sync file is too large (limit 32 MB)");
                        return;
                    }
                    out.write(buf, 0, n);
                }
                JSObject r = new JSObject();
                r.put("data", out.toString("UTF-8"));
                call.resolve(r);
            } catch (java.io.FileNotFoundException e) {
                JSObject r = new JSObject();
                r.put("data", null);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Could not read the sync file: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void writeUri(PluginCall call) {
        final String uri = call.getString("uri", "");
        final Uri parsed = Uri.parse(uri);
        if (!"content".equals(parsed.getScheme())) {
            call.reject("Unsupported URI scheme");
            return;
        }
        final byte[] data = call.getString("data", "").getBytes(StandardCharsets.UTF_8);
        pool.execute(() -> {
            Exception last = null;
            for (String mode : new String[] { "wt", "rwt" }) { // always truncate; never leave trailing JSON bytes
                try (OutputStream out = getContext().getContentResolver().openOutputStream(parsed, mode)) {
                    if (out == null) throw new java.io.IOException("provider returned no stream");
                    out.write(data);
                    out.flush();
                    call.resolve();
                    return;
                } catch (Exception e) {
                    last = e;
                }
            }
            // Fallback for providers that only support "w": truncate via FileChannel when backed by a seekable fd.
            try (android.os.ParcelFileDescriptor pfd = getContext().getContentResolver().openFileDescriptor(parsed, "w")) {
                if (pfd == null) throw new java.io.IOException("provider returned no descriptor");
                try (FileOutputStream out = new FileOutputStream(pfd.getFileDescriptor())) {
                    out.getChannel().truncate(0);
                    out.write(data);
                    out.flush();
                    call.resolve();
                    return;
                }
            } catch (Exception e) {
                if (last == null) last = e;
            }
            call.reject("Could not write the sync file: " + (last == null ? "" : last.getMessage()));
        });
    }

    // ------------------------------------------------------------------ SMB (NAS) files

    private static SmbFiles.Target smbTarget(PluginCall call) {
        SmbFiles.Target t = new SmbFiles.Target();
        t.host = call.getString("host", "");
        t.port = call.getInt("port", 445);
        t.share = call.getString("share", "");
        t.username = call.getString("username", "");
        t.password = call.getString("password", "");
        return t;
    }

    @PluginMethod
    public void smbList(PluginCall call) {
        final SmbFiles.Target t = smbTarget(call);
        final String path = call.getString("path", "");
        pool.execute(() -> {
            try {
                JSArray entries = new JSArray();
                for (SmbFiles.Entry e : SmbFiles.list(t, path)) {
                    JSObject o = new JSObject();
                    o.put("name", e.name);
                    o.put("dir", e.dir);
                    o.put("size", e.size);
                    o.put("modified", e.modified);
                    entries.put(o);
                }
                JSObject r = new JSObject();
                r.put("entries", entries);
                call.resolve(r);
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    @PluginMethod
    public void smbRead(PluginCall call) {
        final SmbFiles.Target t = smbTarget(call);
        final String path = call.getString("path", "");
        pool.execute(() -> {
            try {
                byte[] data = SmbFiles.read(t, path);
                JSObject r = new JSObject();
                r.put("data", data == null ? null : new String(data, StandardCharsets.UTF_8));
                call.resolve(r);
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    @PluginMethod
    public void smbWrite(PluginCall call) {
        final SmbFiles.Target t = smbTarget(call);
        final String path = call.getString("path", "");
        final byte[] data = call.getString("data", "").getBytes(StandardCharsets.UTF_8);
        pool.execute(() -> {
            try {
                SmbFiles.write(t, path, data);
                call.resolve();
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    /** scrypt (RFC 7914) for the sync file's master password; too heavy for the WebView. */
    @PluginMethod
    public void scrypt(PluginCall call) {
        final String password = call.getString("password", "");
        final String salt = call.getString("salt", "");
        final int n = call.getInt("N", 131072);
        final int r = call.getInt("r", 8);
        final int p = call.getInt("p", 1);
        final int len = call.getInt("dkLen", 32);
        if (n < 16384 || n > 4194304 || (n & (n - 1)) != 0 || r < 1 || r > 32 || p < 1 || p > 16 || len != 32 || salt.isEmpty() || 128L * n * r > MAX_SCRYPT_MEM_BYTES) {
            call.reject("Unsupported key derivation parameters");
            return;
        }
        scryptPool.execute(() -> {
            try {
                byte[] pw = Normalizer.normalize(password, Normalizer.Form.NFC).getBytes(StandardCharsets.UTF_8);
                byte[] key = SCrypt.generate(pw, Base64.decode(salt, Base64.NO_WRAP), n, r, p, len);
                JSObject res = new JSObject();
                res.put("key", b64(key, key.length));
                call.resolve(res);
            } catch (Throwable e) {
                call.reject("Key derivation failed: " + e.getMessage());
            }
        });
    }

    // ------------------------------------------------------------------ SSH

    /** TCP (or a tunnel through another connection) + key exchange. Returns the server's host key. */
    @PluginMethod
    public void sshOpen(PluginCall call) {
        final String id = call.getString("id", "");
        final String host = call.getString("host", "");
        final int port = call.getInt("port", 22);
        final String viaId = call.getString("viaId");
        final List<String> knownTypes = new ArrayList<>();
        JSArray arr = call.getArray("knownKeyTypes");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String t = arr.optString(i, "");
                if (!t.isEmpty()) knownTypes.add(t);
            }
        }
        if (id.isEmpty() || conns.containsKey(id) || !pendingOpens.add(id)) {
            call.reject("Invalid connection id");
            return;
        }
        pool.execute(() -> {
            final PublicKey[] seen = new PublicKey[1];
            final byte[][] seenBlob = new byte[1][];
            SSHClient client = new SSHClient(new DefaultConfig());
            DirectConnection dc = null;
            openingConns.put(id, client);
            try {
                if (!pendingOpens.contains(id)) throw new IllegalStateException("Cancelled");
                client.setConnectTimeout(15000);
                client.addHostKeyVerifier(new HostKeyVerifier() {
                    @Override
                    public boolean verify(String h, int p, PublicKey key) {
                        byte[] blob = new Buffer.PlainBuffer().putPublicKey(key).getCompactData();
                        // On SSH key re-exchange, require the exact same host key that was accepted initially.
                        if (seenBlob[0] != null) return MessageDigest.isEqual(seenBlob[0], blob);
                        seen[0] = key; // initial decision is made in TypeScript before any credential is sent
                        seenBlob[0] = blob;
                        return true;
                    }

                    @Override
                    public List<String> findExistingAlgorithms(String h, int p) {
                        return knownTypes.isEmpty() ? Collections.emptyList() : Collections.unmodifiableList(knownTypes);
                    }
                });
                if (viaId != null && !viaId.isEmpty()) {
                    Conn via = conns.get(viaId);
                    if (via == null) throw new IllegalStateException("The jump host connection is closed");
                    dc = via.client.newDirectConnection(host, port);
                    client.connectVia(dc);
                } else {
                    client.connect(host, port);
                }
                if (seen[0] == null || seenBlob[0] == null) throw new IllegalStateException("Server sent no host key");
                if (!pendingOpens.contains(id)) throw new IllegalStateException("Cancelled");
                client.getConnection().getKeepAlive().setKeepAliveInterval(15);
                byte[] blob = seenBlob[0];
                String fp = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(blob), Base64.NO_WRAP | Base64.NO_PADDING);
                JSObject r = new JSObject();
                r.put("keyType", KeyType.fromKey(seen[0]).toString());
                r.put("fingerprint", "SHA256:" + fp);
                r.put("key", b64(blob, blob.length));

                final Conn c = new Conn(client);
                Conn prev = conns.put(id, c);
                if (prev != null) closeQuietly(prev);
                if (!pendingOpens.contains(id)) {
                    conns.remove(id, c);
                    throw new IllegalStateException("Cancelled");
                }
                client.getTransport().setDisconnectListener((reason, message) -> {
                    if (!c.closing) emitClosed(id, c, message);
                });
                call.resolve(r);
            } catch (Exception e) {
                try {
                    client.disconnect();
                } catch (Exception ignored) {
                }
                if (dc != null) {
                    try {
                        dc.close();
                    } catch (Exception ignored) {
                    }
                }
                call.reject(friendly(e, host, port));
            } finally {
                openingConns.remove(id, client);
                pendingOpens.remove(id);
            }
        });
    }

    @PluginMethod
    public void sshAuthPassword(PluginCall call) {
        Conn c = conn(call);
        if (c == null) return;
        final String user = call.getString("username", "");
        final String pw = call.getString("password", "");
        pool.execute(() -> {
            try {
                c.client.authPassword(user, pw);
                resolveAuth(call, c.client, true);
            } catch (UserAuthException e) {
                resolveAuth(call, c.client, false);
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    private static PasswordFinder oneOff(final String passphrase, final boolean[] asked) {
        return new PasswordFinder() {
            @Override
            public char[] reqPassword(Resource<?> resource) {
                asked[0] = true;
                return passphrase == null ? new char[0] : passphrase.toCharArray();
            }

            @Override
            public boolean shouldRetry(Resource<?> resource) {
                return false;
            }
        };
    }

    @PluginMethod
    public void sshKeyInfo(PluginCall call) {
        final String key = call.getString("privateKey", "");
        final String pass = call.getString("passphrase");
        pool.execute(() -> {
            boolean[] asked = {false};
            JSObject r = new JSObject();
            try {
                KeyProvider kp = new SSHClient(new DefaultConfig()).loadKeys(key, null, oneOff(pass, asked));
                kp.getPrivate();
                r.put("valid", true);
            } catch (Exception e) {
                r.put("valid", false);
                r.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            }
            r.put("needsPassphrase", asked[0]);
            call.resolve(r);
        });
    }

    @PluginMethod
    public void sshAuthKey(PluginCall call) {
        Conn c = conn(call);
        if (c == null) return;
        final String user = call.getString("username", "");
        final String key = call.getString("privateKey", "");
        final String pass = call.getString("passphrase");
        pool.execute(() -> {
            try {
                KeyProvider kp = c.client.loadKeys(key, null, oneOff(pass, new boolean[1]));
                c.client.authPublickey(user, kp);
                resolveAuth(call, c.client, true);
            } catch (UserAuthException e) {
                resolveAuth(call, c.client, false);
            } catch (Exception e) {
                call.reject("Could not use the private key: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void sshAuthKeyboard(PluginCall call) {
        Conn c = conn(call);
        if (c == null) return;
        final String id = call.getString("id", "");
        final String user = call.getString("username", "");
        pool.execute(() -> {
            try {
                c.client.auth(user, new AuthKeyboardInteractive(new ChallengeResponseProvider() {
                    private String name = "";
                    private String instruction = "";

                    @Override
                    public List<String> getSubmethods() {
                        return Collections.emptyList();
                    }

                    @Override
                    public void init(Resource resource, String name, String instruction) {
                        this.name = name == null ? "" : name;
                        this.instruction = instruction == null ? "" : instruction;
                    }

                    @Override
                    public char[] getResponse(String prompt, boolean echo) {
                        String requestId = UUID.randomUUID().toString();
                        CompletableFuture<String> f = new CompletableFuture<>();
                        kbdAnswers.put(requestId, new KbdPending(id, f));
                        JSObject ev = new JSObject();
                        ev.put("id", id);
                        ev.put("requestId", requestId);
                        ev.put("name", name);
                        ev.put("instruction", instruction);
                        ev.put("prompt", prompt);
                        ev.put("echo", echo);
                        notifyListeners("kbdPrompt", ev);
                        try {
                            String a = f.get(5, TimeUnit.MINUTES);
                            if (a == null) throw new RuntimeException("Authentication cancelled");
                            return a.toCharArray();
                        } catch (RuntimeException e) {
                            throw e;
                        } catch (Exception e) {
                            throw new RuntimeException("Authentication cancelled", e);
                        } finally {
                            kbdAnswers.remove(requestId);
                        }
                    }

                    @Override
                    public boolean shouldRetry() {
                        return false;
                    }
                }));
                resolveAuth(call, c.client, true);
            } catch (UserAuthException e) {
                resolveAuth(call, c.client, false);
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    @PluginMethod
    public void sshKeyboardRespond(PluginCall call) {
        KbdPending p = kbdAnswers.get(call.getString("requestId", ""));
        if (p != null) p.future.complete(call.getString("answer"));
        call.resolve();
    }

    @PluginMethod
    public void sshShell(PluginCall call) {
        Conn c = conn(call);
        if (c == null) return;
        final String id = call.getString("id", "");
        final int cols = call.getInt("cols", 80);
        final int rows = call.getInt("rows", 24);
        pool.execute(() -> {
            Session s = null;
            boolean resolved = false;
            try {
                s = c.client.startSession();
                s.allocatePTY("xterm-256color", cols, rows, 0, 0, Collections.<PTYMode, Integer>emptyMap());
                Session.Shell shell = s.startShell();
                c.shellSession = s;
                c.shell = shell;
                resolved = true;
                call.resolve();
                InputStream in = shell.getInputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    JSObject ev = new JSObject();
                    ev.put("id", id);
                    ev.put("data", b64(buf, n));
                    notifyListeners("data", ev);
                }
                if (!c.closing) {
                    emitClosed(id, c, c.client.isConnected() ? "Shell exited" : "Connection lost");
                }
            } catch (Exception e) {
                if (!resolved) {
                    if (s != null) {
                        try {
                            s.close();
                        } catch (Exception ignored) {
                        }
                    }
                    call.reject("Could not open a shell: " + e.getMessage());
                } else if (!c.closing) {
                    emitClosed(id, c, e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void sshWrite(PluginCall call) {
        final Conn c = conns.get(call.getString("id", ""));
        final String data = call.getString("data", "");
        // Each connection has its own single-threaded writer so keystrokes keep order without blocking CapacitorPlugins.
        if (c != null && !c.closing) {
            try {
                c.writer.execute(() -> {
                    Session.Shell sh = c.shell;
                    if (sh == null || c.closing) return;
                    try {
                        OutputStream out = sh.getOutputStream();
                        out.write(data.getBytes(StandardCharsets.UTF_8));
                        out.flush();
                    } catch (Exception ignored) {
                    }
                });
            } catch (java.util.concurrent.RejectedExecutionException ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void sshResize(PluginCall call) {
        final Conn c = conns.get(call.getString("id", ""));
        final int cols = call.getInt("cols", 80);
        final int rows = call.getInt("rows", 24);
        if (c != null && !c.closing) {
            try {
                c.writer.execute(() -> {
                    Session.Shell sh = c.shell;
                    if (sh == null || c.closing) return;
                    try {
                        sh.changeWindowDimensions(cols, rows, 0, 0);
                    } catch (Exception ignored) {
                    }
                });
            } catch (java.util.concurrent.RejectedExecutionException ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void sshExec(PluginCall call) {
        Conn c = conn(call);
        if (c == null) return;
        final String id = call.getString("id", "");
        final String execId = call.getString("execId", "");
        final String command = call.getString("command", "");
        pool.execute(() -> {
            Session s = null;
            boolean resolved = false;
            try {
                s = c.client.startSession();
                c.execs.put(execId, s);
                Session.Command cmd = s.exec(command);
                resolved = true;
                call.resolve();
                InputStream in = cmd.getInputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    JSObject ev = new JSObject();
                    ev.put("id", id);
                    ev.put("execId", execId);
                    ev.put("data", b64(buf, n));
                    notifyListeners("execData", ev);
                }
            } catch (Exception e) {
                if (!resolved) call.reject(e.getMessage());
            } finally {
                c.execs.remove(execId);
                if (s != null) {
                    try {
                        s.close();
                    } catch (Exception ignored) {
                    }
                }
                JSObject ev = new JSObject();
                ev.put("id", id);
                ev.put("execId", execId);
                notifyListeners("execClosed", ev);
            }
        });
    }

    @PluginMethod
    public void sshExecClose(PluginCall call) {
        Conn c = conns.get(call.getString("id", ""));
        final Session s = c == null ? null : c.execs.remove(call.getString("execId", ""));
        if (s != null) {
            pool.execute(() -> {
                try {
                    s.close();
                } catch (Exception ignored) {
                }
            });
        }
        call.resolve();
    }

    /** Opens a raw byte stream: kind "exec" (command) or "tcp" (host/port reached from the server). */
    @PluginMethod
    public void streamOpen(PluginCall call) {
        Conn c = conn(call);
        if (c == null) return;
        final String id = call.getString("id", "");
        final String streamId = call.getString("streamId", "");
        final String kind = call.getString("kind", "");
        final String command = call.getString("command", "");
        final String host = call.getString("host", "");
        final int port = call.getInt("port", 0);
        if (streamId.isEmpty() || streams.containsKey(streamId) || !openingStreams.add(streamId)) {
            call.reject("Invalid stream id");
            return;
        }
        pool.execute(() -> {
            java.io.Closeable channel = null;
            Stream created = null;
            Integer exitCode = null;
            final StringBuilder stderr = new StringBuilder();
            Thread errReader = null;
            boolean resolved = false;
            try {
                InputStream in;
                if ("exec".equals(kind)) {
                    Session s = c.client.startSession();
                    channel = s;
                    final Session.Command cmd = s.exec(command);
                    in = cmd.getInputStream();
                    created = new Stream(id, s, cmd.getOutputStream());
                    streams.put(streamId, created);
                    openingStreams.remove(streamId);
                    final InputStream err = cmd.getErrorStream();
                    errReader = new Thread(() -> {
                        byte[] eb = new byte[1024];
                        int en;
                        try {
                            while ((en = err.read(eb)) > 0) {
                                synchronized (stderr) {
                                    stderr.append(new String(eb, 0, en, StandardCharsets.UTF_8));
                                    if (stderr.length() > 2000) stderr.delete(0, stderr.length() - 2000);
                                }
                            }
                        } catch (Exception ignored) {
                        }
                    });
                    errReader.start();
                    resolved = true;
                    call.resolve();
                    pump(streamId, in);
                    try {
                        errReader.join(500);
                    } catch (InterruptedException ignored) {
                    }
                    try {
                        cmd.join(1, TimeUnit.SECONDS);
                    } catch (Exception ignored) {
                    }
                    exitCode = cmd.getExitStatus();
                } else if ("tcp".equals(kind)) {
                    DirectConnection dc = c.client.newDirectConnection(host, port);
                    channel = dc;
                    created = new Stream(id, dc, dc.getOutputStream());
                    streams.put(streamId, created);
                    openingStreams.remove(streamId);
                    resolved = true;
                    call.resolve();
                    pump(streamId, dc.getInputStream());
                } else {
                    openingStreams.remove(streamId);
                    call.reject("Invalid stream kind");
                    return;
                }
            } catch (Exception e) {
                openingStreams.remove(streamId);
                if (!resolved) {
                    if (created != null) {
                        streams.remove(streamId, created);
                        created.writer.shutdownNow();
                    }
                    call.reject(friendly(e, host.isEmpty() ? "server" : host, port));
                    if (channel != null) {
                        try {
                            channel.close();
                        } catch (Exception ignored) {
                        }
                    }
                    return;
                }
                synchronized (stderr) {
                    if (stderr.length() == 0 && e.getMessage() != null) stderr.append(e.getMessage());
                }
            } finally {
                openingStreams.remove(streamId);
            }
            if (created != null) {
                streams.remove(streamId, created);
                created.writer.shutdownNow();
            }
            if (errReader != null) errReader.interrupt();
            if (channel != null) {
                try {
                    channel.close();
                } catch (Exception ignored) {
                }
            }
            JSObject ev = new JSObject();
            ev.put("streamId", streamId);
            if (exitCode != null) ev.put("exitCode", exitCode);
            synchronized (stderr) {
                if (stderr.length() > 0) ev.put("error", stderr.toString());
            }
            notifyListeners("streamEnd", ev);
        });
    }

    /** Forwards everything from `in` to the page until it ends. */
    private void pump(String streamId, InputStream in) throws java.io.IOException {
        byte[] buf = new byte[65536];
        int n;
        while ((n = in.read(buf)) > 0) {
            JSObject ev = new JSObject();
            ev.put("streamId", streamId);
            ev.put("data", b64(buf, n));
            notifyListeners("streamData", ev);
        }
    }

    @PluginMethod
    public void streamWrite(PluginCall call) {
        final Stream st = streams.get(call.getString("streamId", ""));
        final String b64Data = call.getString("data", "");
        // Each stream has its own single-threaded writer so bytes stay ordered without blocking CapacitorPlugins.
        if (st != null) {
            try {
                st.writer.execute(() -> {
                    try {
                        st.out.write(Base64.decode(b64Data, Base64.DEFAULT));
                        st.out.flush();
                    } catch (Exception ignored) {
                    }
                });
            } catch (java.util.concurrent.RejectedExecutionException ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void streamClose(PluginCall call) {
        final Stream st = streams.get(call.getString("streamId", ""));
        if (st != null) {
            pool.execute(() -> {
                try {
                    st.channel.close();
                } catch (Exception ignored) {
                }
            });
        }
        call.resolve();
    }

    @PluginMethod
    public void sshClose(PluginCall call) {
        final String id = call.getString("id", "");
        pendingOpens.remove(id);
        final SSHClient opening = openingConns.remove(id);
        final Conn c = conns.remove(id);
        for (Map.Entry<String, KbdPending> e : kbdAnswers.entrySet()) {
            if (id.equals(e.getValue().connId)) e.getValue().future.complete(null);
        }
        pool.execute(() -> {
            if (opening != null) {
                try {
                    opening.disconnect();
                } catch (Exception ignored) {
                }
            }
            for (Stream st : streams.values()) {
                if (!st.connId.equals(id)) continue;
                try {
                    st.channel.close();
                } catch (Exception ignored) {
                }
            }
            if (c != null) closeQuietly(c);
        });
        call.resolve();
    }

    private static void closeQuietly(Conn c) {
        c.closing = true;
        c.writer.shutdownNow();
        for (Session s : c.execs.values()) {
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
        try {
            Session sh = c.shellSession;
            if (sh != null) sh.close();
        } catch (Exception ignored) {
        }
        try {
            c.client.disconnect();
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void handleOnDestroy() {
        pendingOpens.clear();
        final List<Conn> toClose = new ArrayList<>(conns.values());
        conns.clear();
        for (KbdPending p : kbdAnswers.values()) p.future.complete(null);
        kbdAnswers.clear();
        new Thread(() -> {
            for (Conn c : toClose) closeQuietly(c);
        }, "sshbar-destroy").start();
        pool.shutdownNow();
        scryptPool.shutdownNow();
    }
}
