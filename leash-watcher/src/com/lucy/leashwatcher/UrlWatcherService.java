package com.lucy.leashwatcher;

import android.accessibilityservice.AccessibilityService;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Reads Brave's address-bar URL via accessibility and reports it to Lucy.
 *
 * Technique (proven against Brave, learned from DigiPaws/Curbox): on a content/
 * state change in com.brave.browser, look up the EditText node with view-id
 * com.brave.browser:id/url_bar and read its text — which carries the FULL URL
 * (path + query), not just the domain. We keep the full URL; Lucy decides what a
 * "stray" is per-site. Event-driven, so it captures the URL while it's fresh
 * (before the toolbar auto-hides on scroll); no polling, no uiautomator.
 *
 * The app is just a sensor: it POSTs the current URL to Lucy over Tailscale.
 * Lucy owns the unblock state machine and reblocks at DNS. Enabled once in
 * Accessibility settings, the system re-binds it on every boot.
 */
public class UrlWatcherService extends AccessibilityService {
    private static final String TAG = "LeashWatcher";
    private static final String BROWSER_PKG = "com.brave.browser";
    private static final String URL_BAR_ID = "com.brave.browser:id/url_bar";
    // Lucy box over Tailscale. lucy-leash listens here (see leash HTTP server).
    private static final String LUCY_URL = "http://100.83.164.49:8899/leash/url";

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private volatile String lastUrl = null;

    @Override
    protected void onServiceConnected() {
        Log.i(TAG, "url watcher connected");
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) return;
        CharSequence pkg = event.getPackageName();
        if (pkg == null || !BROWSER_PKG.contentEquals(pkg)) return;

        int type = event.getEventType();
        if (type != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
                && type != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return;

        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return;
        try {
            List<AccessibilityNodeInfo> nodes =
                    root.findAccessibilityNodeInfosByViewId(URL_BAR_ID);
            if (nodes == null || nodes.isEmpty()) return; // toolbar hidden — keep last
            CharSequence cs = nodes.get(0).getText();
            if (cs == null) return;
            String url = cs.toString().trim();
            if (url.isEmpty() || url.equals(lastUrl)) return;
            lastUrl = url;
            report(url);
        } catch (Exception e) {
            Log.e(TAG, "read url failed", e);
        }
    }

    private void report(final String url) {
        io.execute(new Runnable() {
            @Override public void run() {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(LUCY_URL).openConnection();
                    c.setRequestMethod("POST");
                    c.setConnectTimeout(4000);
                    c.setReadTimeout(4000);
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/json");
                    String body = "{\"url\":" + jsonStr(url)
                            + ",\"pkg\":\"" + BROWSER_PKG + "\""
                            + ",\"ts\":" + System.currentTimeMillis() + "}";
                    OutputStream os = c.getOutputStream();
                    os.write(body.getBytes("UTF-8"));
                    os.close();
                    int code = c.getResponseCode();
                    Log.d(TAG, "reported -> " + code + " : " + url);
                } catch (Exception e) {
                    Log.w(TAG, "report failed: " + e.getMessage());
                } finally {
                    if (c != null) c.disconnect();
                }
            }
        });
    }

    /** Minimal JSON string escaping (no external deps). */
    private static String jsonStr(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            switch (ch) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default:
                    if (ch < 0x20) b.append(String.format("\\u%04x", (int) ch));
                    else b.append(ch);
            }
        }
        return b.append('"').toString();
    }

    @Override
    public void onInterrupt() { }
}
