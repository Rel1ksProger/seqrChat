package ru.seqrchat.app;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.DownloadListener;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * seqrChat для Android.
 *
 * Умеет работать автономно: запускает встроенный локальный сервер (LocalServer),
 * отдающий веб-интерфейс из assets/static, поэтому личный или групповой чат можно
 * создать прямо на телефоне. Также можно открыть ссылку-приглашение или адрес
 * сервера seqrChat, запущенного на компьютере. Приложение запоминает выбор,
 * поддерживает выбор файлов, уведомления через WebView и запись голосовых.
 */
public class MainActivity extends Activity {
    private static final int REQ_FILE = 1001;
    private static final int REQ_AUDIO = 1002;
    private static final String PREFS = "seqrchat";
    private static final String KEY_URL = "url";
    private static final String KEY_MODE = "mode";
    private static final String MODE_LOCAL = "local";
    private static final String MODE_REMOTE = "remote";

    private WebView webView;
    private LinearLayout startView;
    private EditText urlInput;
    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingAudioRequest;
    private String currentUrl = null;
    private LocalServer localServer = null;
    private boolean localMode = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#17212b"));
        getWindow().setNavigationBarColor(Color.parseColor("#0e1621"));

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String shared = extractSharedLink(getIntent());
        if (shared != null) {
            prefs.edit().putString(KEY_URL, shared).putString(KEY_MODE, MODE_REMOTE).apply();
            localMode = false;
            showWeb(shared);
            return;
        }
        String mode = prefs.getString(KEY_MODE, null);
        String saved = prefs.getString(KEY_URL, null);
        if (MODE_LOCAL.equals(mode)) {
            startLocalChat();
        } else if (saved != null && !saved.isEmpty()) {
            showWeb(saved);
        } else {
            showStartScreen(null);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String link = extractSharedLink(intent);
        if (link != null) {
            openRemote(link);
        }
    }

    private String extractSharedLink(Intent intent) {
        if (intent == null) return null;
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            return extractUrl(intent.getStringExtra(Intent.EXTRA_TEXT));
        }
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            String s = intent.getData().toString();
            if (s.startsWith("http://") || s.startsWith("https://")) return s;
        }
        return null;
    }

    private static String extractUrl(String text) {
        if (text == null) return null;
        String s = text.trim();
        Matcher m = Pattern.compile("https?://[^\\s]+", Pattern.CASE_INSENSITIVE).matcher(s);
        if (m.find()) {
            String url = m.group(0);
            while (url.endsWith(")") || url.endsWith("]") || url.endsWith(">") || url.endsWith(".") || url.endsWith(",")) {
                url = url.substring(0, url.length() - 1);
            }
            return url;
        }
        if (s.matches("^[A-Za-z0-9.\\-]+:\\d+(/.*)?(#.*)?$")) return "http://" + s;
        return null;
    }

    private static String normalizeUrl(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;
        if (!s.matches("(?i)^https?://.*")) {
            if (s.matches("^[A-Za-z0-9.\\-]+:\\d+(/.*)?(#.*)?$")) s = "http://" + s;
            else return null;
        }
        Uri u = Uri.parse(s);
        String scheme = u.getScheme();
        if (scheme == null || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))) return null;
        if (u.getHost() == null || u.getHost().isEmpty()) return null;
        return s;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private Button makeButton(String text, boolean primary) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setTextSize(16f);
        b.setBackgroundColor(Color.parseColor(primary ? "#5288c1" : "#242f3d"));
        return b;
    }

    private LinearLayout.LayoutParams buttonParams(int heightDp, int topMarginDp) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(heightDp));
        lp.topMargin = dp(topMarginDp);
        return lp;
    }

    private void showStartScreen(String prefill) {
        stopLocalServer();
        localMode = false;
        currentUrl = null;
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            webView.destroy();
            webView = null;
        }
        if (startView != null) {
            ViewGroup parent = (ViewGroup) startView.getParent();
            if (parent != null) parent.removeView(startView);
            startView = null;
        }

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#0e1621"));
        scroll.setFillViewport(true);
        startView = new LinearLayout(this);
        startView.setOrientation(LinearLayout.VERTICAL);
        startView.setPadding(dp(24), dp(30), dp(24), dp(24));
        startView.setGravity(Gravity.CENTER_HORIZONTAL);
        scroll.addView(startView, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("seqrChat");
        title.setTextColor(Color.parseColor("#62b3ff"));
        title.setTextSize(32f);
        title.setGravity(Gravity.CENTER);
        startView.addView(title);

        TextView sub = new TextView(this);
        sub.setText("Приватные чаты на телефоне");
        sub.setTextColor(Color.parseColor("#e9eef2"));
        sub.setTextSize(17f);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, dp(4), 0, dp(16));
        startView.addView(sub);

        TextView hint = new TextView(this);
        hint.setText("Создайте личный или групповой чат прямо на телефоне — встроенный сервер уже в приложении, а на экране откроются «Мои чаты».\n\n"
                + "Другие участники смогут подключиться по ссылке-приглашению в той же Wi‑Fi сети. Ссылка содержит ключ шифрования — передавайте её только участникам чата.\n\n"
                + "Если чат создан на компьютере, вставьте ссылку-приглашение или адрес сервера seqrChat ниже.");
        hint.setTextColor(Color.parseColor("#7f91a1"));
        hint.setTextSize(14f);
        hint.setPadding(0, 0, 0, dp(16));
        startView.addView(hint);

        Button localBtn = makeButton("Создать чат на телефоне", true);
        localBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                startLocalChat();
            }
        });
        startView.addView(localBtn, buttonParams(52, 0));

        TextView orLabel = new TextView(this);
        orLabel.setText("— или подключиться к серверу на компьютере —");
        orLabel.setTextColor(Color.parseColor("#7f91a1"));
        orLabel.setTextSize(13f);
        orLabel.setGravity(Gravity.CENTER);
        orLabel.setPadding(0, dp(22), 0, dp(8));
        startView.addView(orLabel);

        urlInput = new EditText(this);
        urlInput.setSingleLine(true);
        urlInput.setHint("http://192.168.0.14:8765/#k=...");
        urlInput.setHintTextColor(Color.parseColor("#5b6b7a"));
        urlInput.setTextColor(Color.parseColor("#e9eef2"));
        urlInput.setBackgroundColor(Color.parseColor("#242f3d"));
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setPadding(dp(14), dp(10), dp(14), dp(10));
        if (prefill != null) urlInput.setText(prefill);
        startView.addView(urlInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52)));

        Button open = makeButton("Открыть по ссылке", false);
        open.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                String url = normalizeUrl(urlInput.getText().toString());
                if (url == null) {
                    Toast.makeText(MainActivity.this, "Введите корректную ссылку http:// или https://", Toast.LENGTH_LONG).show();
                    return;
                }
                openRemote(url);
            }
        });
        startView.addView(open, buttonParams(52, 10));

        TextView note = new TextView(this);
        note.setText("Вернуться к этому экрану из чата можно кнопкой «Назад» на телефоне. "
                + "Встроенный сервер работает, пока приложение открыто; без общей Wi‑Fi сети для связи с другими устройствами нужен HTTPS-адрес сервера. "
                + "Приложение не собирает данные, история хранится только на устройстве.");
        note.setTextColor(Color.parseColor("#5b6b7a"));
        note.setTextSize(12f);
        note.setPadding(0, dp(16), 0, 0);
        startView.addView(note);

        setContentView(scroll);
    }

    private void startLocalChat() {
        stopLocalServer();
        try {
            LocalServer.AssetSource source = new LocalServer.AssetSource() {
                @Override public byte[] read(String name) throws IOException {
                    InputStream is = getAssets().open("static/" + name);
                    try {
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
                        return bos.toByteArray();
                    } finally {
                        try { is.close(); } catch (IOException ignored) {}
                    }
                }
            };
            LocalServer srv = new LocalServer(source);
            srv.start();
            localServer = srv;
            localMode = true;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_MODE, MODE_LOCAL).apply();
            showWeb(srv.getLocalUrl());
        } catch (Exception exc) {
            localServer = null;
            Toast.makeText(this, "Не удалось запустить встроенный сервер: " + exc.getMessage(), Toast.LENGTH_LONG).show();
            showStartScreen(null);
        }
    }

    private void openRemote(String url) {
        stopLocalServer();
        localMode = false;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putString(KEY_URL, url)
                .putString(KEY_MODE, MODE_REMOTE)
                .apply();
        showWeb(url);
    }

    private void stopLocalServer() {
        if (localServer != null) {
            localServer.stop();
            localServer = null;
        }
    }

    private void showWeb(String url) {
        currentUrl = url;
        if (startView != null) {
            ViewGroup parent = (ViewGroup) startView.getParent();
            if (parent != null) parent.removeView(startView);
            startView = null;
        }
        if (webView == null) {
            webView = new WebView(this);
            webView.setBackgroundColor(Color.parseColor("#0e1621"));
            WebSettings s = webView.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setDatabaseEnabled(true);
            s.setMediaPlaybackRequiresUserGesture(false);
            s.setAllowFileAccess(false);
            s.setAllowContentAccess(true);
            s.setLoadWithOverviewMode(true);
            s.setUseWideViewPort(true);
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);

            webView.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return handleUrl(request.getUrl());
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, String url) {
                    return handleUrl(Uri.parse(url));
                }

                private boolean handleUrl(Uri u) {
                    String scheme = u.getScheme();
                    if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) return false;
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, u));
                    } catch (Exception ignored) {}
                    return true;
                }
            });

            webView.setWebChromeClient(new WebChromeClient() {
                @Override
                public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                    if (filePathCallback != null) {
                        filePathCallback.onReceiveValue(null);
                        filePathCallback = null;
                    }
                    filePathCallback = callback;
                    try {
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("*/*");
                        if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                        }
                        startActivityForResult(intent, REQ_FILE);
                        return true;
                    } catch (Exception e) {
                        filePathCallback = null;
                        Toast.makeText(MainActivity.this, "Не удалось открыть выбор файла", Toast.LENGTH_SHORT).show();
                        return false;
                    }
                }

                @Override
                public void onPermissionRequest(final PermissionRequest request) {
                    boolean wantsAudio = false;
                    for (String res : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) wantsAudio = true;
                    }
                    if (!wantsAudio) {
                        request.deny();
                        return;
                    }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(request.getResources());
                    } else {
                        pendingAudioRequest = request;
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO);
                    }
                }
            });

            webView.setDownloadListener(new DownloadListener() {
                @Override
                public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                    if (url.startsWith("blob:")) {
                        Toast.makeText(MainActivity.this, "Скачивание файлов доступно в браузере на компьютере", Toast.LENGTH_SHORT).show();
                    } else {
                        try {
                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                        } catch (Exception ignored) {}
                    }
                }
            });
            setContentView(webView);
        } else {
            setContentView(webView);
        }
        webView.loadUrl(url);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_AUDIO && pendingAudioRequest != null) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) pendingAudioRequest.grant(pendingAudioRequest.getResources());
            else pendingAudioRequest.deny();
            pendingAudioRequest = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    List<Uri> uris = new ArrayList<>();
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        Uri uri = clip.getItemAt(i).getUri();
                        if (uri != null) uris.add(uri);
                    }
                    if (!uris.isEmpty()) results = uris.toArray(new Uri[0]);
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (webView != null && startView == null) {
                if (webView.canGoBack()) {
                    webView.goBack();
                    return true;
                }
                showStartScreen(localMode ? null : currentUrl);
                return true;
            }
            if (startView != null) {
                finish();
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onDestroy() {
        stopLocalServer();
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
