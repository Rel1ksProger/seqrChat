package ru.seqrchat.app;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Встроенный локальный сервер seqrChat для Android.
 *
 * Повторяет протокол server.py: отдаёт статику из assets/static, принимает
 * шифртекст (POST /api/send) и рассылает события подключённым участникам по SSE
 * (GET /api/events?c=...). Сервер не знает ключа, видит только шифртекст и
 * хранит очередь недоставленных событий канала только в оперативной памяти.
 */
public class LocalServer {
    public interface AssetSource {
        byte[] read(String name) throws IOException;
    }

    private static final int MAX_BODY = 256 * 1024;
    private static final int MAX_CT_CHARS = 100000;
    private static final int MAX_QUEUE_EVENTS = 1500;
    private static final long MAX_QUEUE_BYTES = 64L * 1024 * 1024;
    private static final long QUEUE_TTL_MS = 24L * 3600 * 1000;
    private static final int KEEPALIVE_SEC = 15;
    private static final long KEEPALIVE_MS = KEEPALIVE_SEC * 1000L;
    private static final int MAX_HEADER_BYTES = 32 * 1024;
    private static final Pattern CHANNEL_RE = Pattern.compile("^[A-Za-z0-9_-]{16,64}$");
    private static final Pattern CT_RE = Pattern.compile("^[A-Za-z0-9_-]{1,100000}$");
    private static final String CSP =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            + "img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; "
            + "base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

    private static final Map<String, String[]> STATIC_ROUTES = new HashMap<String, String[]>();

    static {
        route("/", "index.html", "text/html; charset=utf-8");
        route("/index.html", "index.html", "text/html; charset=utf-8");
        route("/app.js", "app.js", "text/javascript; charset=utf-8");
        route("/crypto.js", "crypto.js", "text/javascript; charset=utf-8");
        route("/style.css", "style.css", "text/css; charset=utf-8");
        route("/favicon.svg", "favicon.svg", "image/svg+xml");
        route("/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json; charset=utf-8");
        route("/app-256.png", "app-256.png", "image/png");
        route("/app-512.png", "app-512.png", "image/png");
        route("/apple-touch-icon.png", "app-256.png", "image/png");
    }

    private static void route(String path, String asset, String contentType) {
        STATIC_ROUTES.put(path, new String[]{asset, contentType});
    }

    private final AssetSource assets;
    private final Object channelsLock = new Object();
    private final Map<String, Channel> channels = new HashMap<String, Channel>();
    private final SecureRandom random = new SecureRandom();

    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private int port = 0;
    private String localUrl = "";
    private List<String> lanUrls = new ArrayList<String>();

    public LocalServer(AssetSource assets) {
        this.assets = assets;
    }

    public boolean isRunning() {
        return running;
    }

    public int getPort() {
        return port;
    }

    public String getLocalUrl() {
        return localUrl;
    }

    public List<String> getLanUrls() {
        return new ArrayList<String>(lanUrls);
    }

    public int start() throws IOException {
        return start(8765);
    }

    public int start(int preferredPort) throws IOException {
        if (running) return port;
        ServerSocket ss = null;
        if (preferredPort <= 0) {
            ss = bind(0);
        } else {
            for (int candidate = preferredPort; candidate < preferredPort + 16; candidate++) {
                try {
                    ss = bind(candidate);
                    break;
                } catch (IOException ignored) {
                }
            }
            if (ss == null) ss = bind(0);
        }
        serverSocket = ss;
        port = ss.getLocalPort();
        localUrl = "http://127.0.0.1:" + port + "/";
        lanUrls = buildLanUrls(port);
        running = true;

        Thread acceptThread = new Thread(new Runnable() {
            @Override public void run() {
                acceptLoop();
            }
        }, "seqrchat-http");
        acceptThread.setDaemon(true);
        acceptThread.start();

        Thread janitor = new Thread(new Runnable() {
            @Override public void run() {
                janitorLoop();
            }
        }, "seqrchat-janitor");
        janitor.setDaemon(true);
        janitor.start();
        return port;
    }

    public void stop() {
        running = false;
        ServerSocket ss = serverSocket;
        serverSocket = null;
        if (ss != null) {
            try {
                ss.close();
            } catch (IOException ignored) {
            }
        }
        List<Subscriber> subs = new ArrayList<Subscriber>();
        synchronized (channelsLock) {
            for (Channel ch : channels.values()) {
                subs.addAll(ch.subs);
            }
        }
        for (Subscriber sub : subs) {
            try {
                sub.socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private ServerSocket bind(int p) throws IOException {
        ServerSocket ss = new ServerSocket();
        ss.setReuseAddress(true);
        ss.bind(new InetSocketAddress(p));
        return ss;
    }

    private void acceptLoop() {
        while (running) {
            try {
                final Socket socket = serverSocket.accept();
                Thread t = new Thread(new Runnable() {
                    @Override public void run() {
                        handleConnection(socket);
                    }
                }, "seqrchat-conn");
                t.setDaemon(true);
                t.start();
            } catch (IOException exc) {
                if (!running || serverSocket == null || serverSocket.isClosed()) break;
            }
        }
    }

    private void janitorLoop() {
        while (running) {
            try {
                Thread.sleep(300L * 1000L);
            } catch (InterruptedException exc) {
                break;
            }
            if (!running) break;
            long now = System.currentTimeMillis();
            synchronized (channelsLock) {
                Iterator<Map.Entry<String, Channel>> it = channels.entrySet().iterator();
                while (it.hasNext()) {
                    Channel ch = it.next().getValue();
                    pruneLocked(ch, now);
                    if (ch.subs.isEmpty() && ch.queue.isEmpty()) it.remove();
                }
            }
        }
    }

    // ---------- каналы и очередь (только в памяти) ----------

    private static final class Subscriber {
        final Socket socket;
        final OutputStream out;
        final String channel;
        final Object lock = new Object();
        boolean closed = false;

        Subscriber(Socket socket, OutputStream out, String channel) {
            this.socket = socket;
            this.out = out;
            this.channel = channel;
        }
    }

    private static final class QueueItem {
        final long ts;
        final byte[] packed;
        final int nbytes;

        QueueItem(long ts, byte[] packed) {
            this.ts = ts;
            this.packed = packed;
            this.nbytes = packed.length;
        }
    }

    private static final class Channel {
        final List<Subscriber> subs = new ArrayList<Subscriber>();
        final ArrayDeque<QueueItem> queue = new ArrayDeque<QueueItem>();
        long qbytes = 0;
    }

    private Channel getChannelLocked(String cid) {
        Channel ch = channels.get(cid);
        if (ch == null) {
            ch = new Channel();
            channels.put(cid, ch);
        }
        return ch;
    }

    private static void pruneLocked(Channel ch, long now) {
        while (!ch.queue.isEmpty()
                && (now - ch.queue.peekFirst().ts > QUEUE_TTL_MS
                    || ch.queue.size() > MAX_QUEUE_EVENTS
                    || ch.qbytes > MAX_QUEUE_BYTES)) {
            QueueItem item = ch.queue.pollFirst();
            ch.qbytes = Math.max(0, ch.qbytes - item.nbytes);
        }
    }

    private void enqueueEvent(String cid, byte[] packed) {
        long now = System.currentTimeMillis();
        synchronized (channelsLock) {
            Channel ch = getChannelLocked(cid);
            ch.queue.addLast(new QueueItem(now, packed));
            ch.qbytes += packed.length;
            pruneLocked(ch, now);
        }
    }

    private void announcePresence(String cid) {
        if (!running) return;
        int count;
        synchronized (channelsLock) {
            Channel ch = channels.get(cid);
            count = ch == null ? 0 : ch.subs.size();
        }
        broadcast(cid, ssePack("{\"type\":\"presence\",\"count\":" + count + "}"));
    }

    private void removeSub(String cid, Subscriber sub) {
        synchronized (sub.lock) {
            sub.closed = true;
            sub.lock.notifyAll();
        }
        boolean removed = false;
        synchronized (channelsLock) {
            Channel ch = channels.get(cid);
            if (ch != null && ch.subs.remove(sub)) removed = true;
        }
        try {
            sub.socket.close();
        } catch (IOException ignored) {
        }
        if (removed && running) announcePresence(cid);
    }

    private void broadcast(String cid, byte[] packed) {
        List<Subscriber> subs;
        synchronized (channelsLock) {
            Channel ch = channels.get(cid);
            if (ch == null) return;
            subs = new ArrayList<Subscriber>(ch.subs);
        }
        List<Subscriber> dead = new ArrayList<Subscriber>();
        for (Subscriber sub : subs) {
            synchronized (sub.lock) {
                if (sub.closed) continue;
                try {
                    writeChunk(sub.out, packed);
                } catch (IOException exc) {
                    dead.add(sub);
                }
            }
        }
        for (Subscriber sub : dead) removeSub(cid, sub);
    }

    private static byte[] ssePack(String json) {
        return ("data: " + json + "\n\n").getBytes(StandardCharsets.UTF_8);
    }

    private static void writeChunk(OutputStream out, byte[] data) throws IOException {
        out.write((Integer.toHexString(data.length) + "\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(data);
        out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    // ---------- HTTP ----------

    private static final class Request {
        String method;
        String path;
        String query;
        final Map<String, String> headers = new HashMap<String, String>();
        byte[] body;
        boolean bad = false;
        int statusCode = 400;
        String error = "bad request";
    }

    private void handleConnection(Socket socket) {
        try {
            socket.setSoTimeout(15000);
            Request req = readRequest(socket);
            if (req == null) return;
            if (req.bad) {
                sendJson(socket, req.statusCode, "{\"ok\":false,\"error\":\"" + jsonEscape(req.error) + "\"}");
                return;
            }
            if ("GET".equals(req.method)) {
                if ("/api/events".equals(req.path)) {
                    handleEvents(socket, req);
                    return;
                }
                handleGet(socket, req);
            } else if ("POST".equals(req.method)) {
                handlePost(socket, req);
            } else {
                sendText(socket, 404, "Not found");
            }
        } catch (Exception ignored) {
        } finally {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private Request readRequest(Socket socket) throws IOException {
        InputStream in = socket.getInputStream();
        String first = readLine(in);
        if (first == null || first.isEmpty()) return null;
        String[] parts = first.split(" ");
        if (parts.length < 2) return null;
        Request req = new Request();
        req.method = parts[0];
        String target = parts[1];
        int q = target.indexOf('?');
        if (q >= 0) {
            req.path = target.substring(0, q);
            req.query = target.substring(q + 1);
        } else {
            req.path = target;
            req.query = "";
        }
        int total = first.length();
        while (true) {
            String line = readLine(in);
            if (line == null) {
                req.bad = true;
                req.statusCode = 400;
                req.error = "bad request";
                return req;
            }
            if (line.isEmpty()) break;
            total += line.length();
            if (total > MAX_HEADER_BYTES) {
                req.bad = true;
                req.statusCode = 413;
                req.error = "too large";
                return req;
            }
            int colon = line.indexOf(':');
            if (colon > 0) {
                req.headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US),
                        line.substring(colon + 1).trim());
            }
        }
        int length = 0;
        String cl = req.headers.get("content-length");
        if (cl != null && !cl.isEmpty()) {
            try {
                length = Integer.parseInt(cl);
            } catch (NumberFormatException exc) {
                length = -1;
            }
        }
        if (length < 0) {
            req.bad = true;
            req.statusCode = 400;
            req.error = "bad length";
            return req;
        }
        if (length > MAX_BODY) {
            req.bad = true;
            req.statusCode = 413;
            req.error = "too large";
            return req;
        }
        if (length > 0) {
            byte[] body = new byte[length];
            int off = 0;
            while (off < length) {
                int n = in.read(body, off, length - off);
                if (n < 0) {
                    req.bad = true;
                    req.statusCode = 400;
                    req.error = "bad request";
                    return req;
                }
                off += n;
            }
            req.body = body;
        }
        return req;
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
            if (buf.size() > 8192) return null;
        }
        if (b == -1 && buf.size() == 0) return null;
        return new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private void handleGet(Socket socket, Request req) throws IOException {
        if ("/api/config".equals(req.path)) {
            StringBuilder sb = new StringBuilder();
            sb.append("{\"lan\":[");
            for (int i = 0; i < lanUrls.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append('"').append(jsonEscape(lanUrls.get(i))).append('"');
            }
            sb.append("],\"publicUrl\":null}");
            sendJson(socket, 200, sb.toString());
            return;
        }
        if ("/api/health".equals(req.path)) {
            sendJson(socket, 200, "{\"ok\":true}");
            return;
        }
        if ("/favicon.ico".equals(req.path)) {
            sendNoContent(socket, 204);
            return;
        }
        String[] route = STATIC_ROUTES.get(req.path);
        if (route != null) {
            byte[] data = readAsset(route[0]);
            if (data == null) {
                sendText(socket, 404, "Not found");
                return;
            }
            sendBytes(socket, 200, "OK", route[1], data);
            return;
        }
        sendText(socket, 404, "Not found");
    }

    private void handlePost(Socket socket, Request req) throws IOException {
        if (!"/api/send".equals(req.path)) {
            sendText(socket, 404, "Not found");
            return;
        }
        if (req.body == null || req.body.length == 0) {
            sendJson(socket, 400, "{\"ok\":false,\"error\":\"bad length\"}");
            return;
        }
        String raw = new String(req.body, StandardCharsets.UTF_8);
        String cid = extractJsonString(raw, "c");
        String ct = extractJsonString(raw, "ct");
        boolean eph = extractJsonBool(raw, "e");
        if (cid == null || !CHANNEL_RE.matcher(cid).matches()
                || ct == null || ct.length() > MAX_CT_CHARS || !CT_RE.matcher(ct).matches()) {
            sendJson(socket, 400, "{\"ok\":false,\"error\":\"bad request\"}");
            return;
        }
        String id = randomToken();
        String ts = String.format(Locale.US, "%.3f", System.currentTimeMillis() / 1000.0);
        String eventJson = "{\"type\":\"msg\",\"id\":\"" + id + "\",\"ts\":" + ts
                + ",\"ct\":\"" + ct + "\"" + (eph ? ",\"eph\":true" : "") + "}";
        byte[] packed = ssePack(eventJson);
        if (!eph) enqueueEvent(cid, packed);
        broadcast(cid, packed);
        sendJson(socket, 200, "{\"ok\":true,\"id\":\"" + id + "\"}");
    }

    private byte[] readAsset(String name) {
        try {
            return assets.read(name);
        } catch (IOException exc) {
            return null;
        }
    }

    // ---------- SSE ----------

    private void handleEvents(Socket socket, Request req) {
        String cid = queryParam(req.query, "c");
        if (cid == null || !CHANNEL_RE.matcher(cid).matches()) {
            try {
                sendText(socket, 400, "bad channel");
            } catch (IOException ignored) {
            }
            return;
        }
        final OutputStream rawOut;
        try {
            rawOut = socket.getOutputStream();
        } catch (IOException exc) {
            return;
        }
        final Subscriber sub = new Subscriber(socket, rawOut, cid);
        final String channelId = cid;
        byte[][] replay;

        synchronized (sub.lock) {
            try {
                StringBuilder headers = new StringBuilder();
                headers.append("HTTP/1.1 200 OK\r\n");
                headers.append("Content-Type: text/event-stream; charset=utf-8\r\n");
                headers.append("Transfer-Encoding: chunked\r\n");
                headers.append("Connection: keep-alive\r\n");
                headers.append("Cache-Control: no-store\r\n");
                headers.append("X-Accel-Buffering: no\r\n");
                headers.append(commonHeadersString());
                headers.append("\r\n");
                rawOut.write(headers.toString().getBytes(StandardCharsets.ISO_8859_1));
                rawOut.flush();
            } catch (IOException exc) {
                return;
            }
            synchronized (channelsLock) {
                long now = System.currentTimeMillis();
                Channel ch = getChannelLocked(channelId);
                pruneLocked(ch, now);
                ch.subs.add(sub);
                replay = new byte[ch.queue.size()][];
                int i = 0;
                for (QueueItem item : ch.queue) {
                    replay[i++] = item.packed;
                }
            }
            try {
                writeChunk(rawOut, ": connected\n\n".getBytes(StandardCharsets.UTF_8));
                for (byte[] packed : replay) {
                    writeChunk(rawOut, packed);
                }
            } catch (IOException exc) {
                removeSub(channelId, sub);
                return;
            }
        }
        try {
            socket.setSoTimeout(0);
        } catch (IOException ignored) {
        }
        announcePresence(channelId);

        Thread watcher = new Thread(new Runnable() {
            @Override public void run() {
                try {
                    InputStream in = socket.getInputStream();
                    byte[] buf = new byte[128];
                    while (in.read(buf) != -1) {
                        // Клиент по SSE данные не присылает; чтение нужно, чтобы
                        // заметить закрытие соединения и обновить присутствие.
                    }
                } catch (IOException ignored) {
                }
                removeSub(channelId, sub);
            }
        }, "seqrchat-sse-watch");
        watcher.setDaemon(true);
        watcher.start();

        long lastKa = System.currentTimeMillis();
        try {
            synchronized (sub.lock) {
                while (!sub.closed && running) {
                    long now = System.currentTimeMillis();
                    long wait = KEEPALIVE_MS - (now - lastKa);
                    if (wait > 0) {
                        try {
                            sub.lock.wait(wait);
                        } catch (InterruptedException exc) {
                            break;
                        }
                        if (sub.closed || !running) break;
                    }
                    if (System.currentTimeMillis() - lastKa >= KEEPALIVE_MS) {
                        writeChunk(sub.out, ": keepalive\n\n".getBytes(StandardCharsets.UTF_8));
                        lastKa = System.currentTimeMillis();
                    }
                }
            }
        } catch (IOException ignored) {
        } finally {
            removeSub(channelId, sub);
        }
    }

    // ---------- ответы и утилиты ----------

    private static String commonHeadersString() {
        StringBuilder b = new StringBuilder();
        b.append("Cache-Control: no-store\r\n");
        b.append("Referrer-Policy: no-referrer\r\n");
        b.append("X-Content-Type-Options: nosniff\r\n");
        b.append("X-Frame-Options: DENY\r\n");
        b.append("Cross-Origin-Opener-Policy: same-origin\r\n");
        b.append("Cross-Origin-Resource-Policy: same-origin\r\n");
        b.append("Content-Security-Policy: ").append(CSP).append("\r\n");
        return b.toString();
    }

    private static void sendText(Socket socket, int status, String text) throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        sendBytes(socket, status, reason(status), "text/plain; charset=utf-8", body);
    }

    private static void sendJson(Socket socket, int status, String json) throws IOException {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        sendBytes(socket, status, reason(status), "application/json; charset=utf-8", body);
    }

    private static void sendNoContent(Socket socket, int status) throws IOException {
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        h.append(commonHeadersString());
        h.append("Connection: close\r\n\r\n");
        OutputStream out = socket.getOutputStream();
        out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    private static void sendBytes(Socket socket, int status, String reason, String contentType, byte[] body) throws IOException {
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        h.append("Content-Type: ").append(contentType).append("\r\n");
        h.append("Content-Length: ").append(body.length).append("\r\n");
        h.append(commonHeadersString());
        h.append("Connection: close\r\n\r\n");
        OutputStream out = socket.getOutputStream();
        out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
        out.flush();
    }

    private static String reason(int status) {
        if (status == 200) return "OK";
        if (status == 204) return "No Content";
        if (status == 400) return "Bad Request";
        if (status == 413) return "Payload Too Large";
        return "Not Found";
    }

    private static String queryParam(String query, String key) {
        if (query == null || query.isEmpty()) return null;
        String[] pairs = query.split("&");
        for (String pair : pairs) {
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? pair.substring(0, eq) : pair;
            if (key.equals(k)) {
                String v = eq >= 0 ? pair.substring(eq + 1) : "";
                return urlDecode(v);
            }
        }
        return null;
    }

    private static String urlDecode(String s) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int i = 0;
        while (i < s.length()) {
            char c = s.charAt(i);
            if (c == '+') {
                out.write(' ');
                i++;
            } else if (c == '%' && i + 2 < s.length()) {
                try {
                    out.write(Integer.parseInt(s.substring(i + 1, i + 3), 16));
                    i += 3;
                } catch (NumberFormatException exc) {
                    out.write('%');
                    i++;
                }
            } else {
                byte[] b = String.valueOf(c).getBytes(StandardCharsets.UTF_8);
                out.write(b, 0, b.length);
                i++;
            }
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String extractJsonString(String raw, String key) {
        Pattern p = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*\"([^\"\\\\]*)\"");
        Matcher m = p.matcher(raw);
        return m.find() ? m.group(1) : null;
    }

    private static boolean extractJsonBool(String raw, String key) {
        Pattern p = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*(true|false|1|0)");
        Matcher m = p.matcher(raw);
        if (!m.find()) return false;
        String v = m.group(1);
        return "true".equals(v) || "1".equals(v);
    }

    private static String jsonEscape(String s) {
        if (s == null) return "";
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c == '\n') b.append("\\n");
            else if (c == '\r') b.append("\\r");
            else if (c == '\t') b.append("\\t");
            else if (c < 0x20) b.append(String.format(Locale.US, "\\u%04x", (int) c));
            else b.append(c);
        }
        return b.toString();
    }

    private String randomToken() {
        byte[] b = new byte[12];
        random.nextBytes(b);
        return base64Url(b);
    }

    private static String base64Url(byte[] data) {
        final char[] alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toCharArray();
        StringBuilder sb = new StringBuilder();
        int i = 0;
        while (i + 3 <= data.length) {
            int n = ((data[i] & 0xff) << 16) | ((data[i + 1] & 0xff) << 8) | (data[i + 2] & 0xff);
            sb.append(alphabet[(n >> 18) & 63]).append(alphabet[(n >> 12) & 63])
              .append(alphabet[(n >> 6) & 63]).append(alphabet[n & 63]);
            i += 3;
        }
        int rem = data.length - i;
        if (rem == 1) {
            int n = (data[i] & 0xff) << 16;
            sb.append(alphabet[(n >> 18) & 63]).append(alphabet[(n >> 12) & 63]);
        } else if (rem == 2) {
            int n = ((data[i] & 0xff) << 16) | ((data[i + 1] & 0xff) << 8);
            sb.append(alphabet[(n >> 18) & 63]).append(alphabet[(n >> 12) & 63])
              .append(alphabet[(n >> 6) & 63]);
        }
        return sb.toString();
    }

    // ---------- LAN-адреса ----------

    public static boolean isDeviceAddress(String host) {
        return host != null && detectLanIps().contains(host);
    }

    private static List<String> detectLanIps() {
        List<String> ips = new ArrayList<String>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                try {
                    if (!ni.isUp() || ni.isLoopback()) continue;
                } catch (IOException exc) {
                    continue;
                }
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (!(addr instanceof Inet4Address)) continue;
                    if (addr.isLoopbackAddress() || addr.isLinkLocalAddress()) continue;
                    String ip = addr.getHostAddress();
                    if (ip != null && !ips.contains(ip)) ips.add(ip);
                }
            }
        } catch (Exception ignored) {
        }
        if (ips.isEmpty()) {
            try {
                InetAddress local = InetAddress.getLocalHost();
                if (local != null && !local.isLoopbackAddress() && local instanceof Inet4Address) {
                    String ip = local.getHostAddress();
                    if (ip != null && !ip.startsWith("127.")) ips.add(ip);
                }
            } catch (Exception ignored) {
            }
        }
        Collections.sort(ips, new Comparator<String>() {
            @Override public int compare(String a, String b) {
                return lane(a) - lane(b);
            }
            private int lane(String ip) {
                if (ip.startsWith("192.168.")) return 0;
                if (ip.startsWith("10.")) return 1;
                return 2;
            }
        });
        return ips;
    }

    private static List<String> buildLanUrls(int port) {
        List<String> urls = new ArrayList<String>();
        for (String ip : detectLanIps()) urls.add("http://" + ip + ":" + port);
        return urls;
    }
}
