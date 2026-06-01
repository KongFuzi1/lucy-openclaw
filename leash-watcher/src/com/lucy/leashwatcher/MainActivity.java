package com.lucy.leashwatcher;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Minimal UI: explain the app and open Accessibility settings so Mika can flip
 * the service on once. After that the system keeps it running across reboots.
 */
public class MainActivity extends Activity {
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        float d = getResources().getDisplayMetrics().density;
        int pad = (int) (16 * d);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, pad * 3, pad, pad);

        TextView tv = new TextView(this);
        tv.setText("Lucy Leash — URL watcher.\n\n"
                + "Enable this under Accessibility, then it reports the browser "
                + "URL to Lucy over your tailnet. Once enabled it survives reboot.");
        tv.setTextSize(16f);

        Button b = new Button(this);
        b.setText("Open Accessibility settings");
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            }
        });

        root.addView(tv);
        root.addView(b);
        setContentView(root);
    }
}
