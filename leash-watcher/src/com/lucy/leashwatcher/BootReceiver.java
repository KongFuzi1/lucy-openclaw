package com.lucy.leashwatcher;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Accessibility services are auto-rebound by the system on boot once enabled,
 * so this just confirms in logs that we came back after a reboot. Holding the
 * RECEIVE_BOOT_COMPLETED permission also keeps the app from being treated as
 * fully dormant.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        Log.i("LeashWatcher", "boot completed");
    }
}
