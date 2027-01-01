package com.mindroom_ai.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "MindRoomCall")
public class MindRoomCallPlugin extends Plugin {

    private final Object owner = new Object();
    private boolean destroyed;

    @PluginMethod
    public synchronized void start(PluginCall call) {
        Context context = getContext();
        if (destroyed || context == null) {
            resolveActive(call, false);
            return;
        }

        boolean hasRecordAudio =
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (!MindRoomCallService.canStartMicrophoneForegroundService(Build.VERSION.SDK_INT, hasRecordAudio)) {
            Logger.warn("MindRoomCall skipping foreground service: RECORD_AUDIO permission not granted");
            resolveActive(call, false);
            return;
        }

        Intent intent = new Intent(context, MindRoomCallService.class);
        intent.setAction(MindRoomCallService.ACTION_START);
        String sanitizedRoomName = MindRoomCallService.sanitizeRoomName(call.getString("roomName"));
        if (sanitizedRoomName != null) {
            intent.putExtra(MindRoomCallService.EXTRA_ROOM_NAME, sanitizedRoomName);
        }

        try {
            resolveActive(call, MindRoomCallService.submitStart(context, intent, owner));
        } catch (SecurityException | IllegalStateException e) {
            Logger.warn("MindRoomCall unable to start foreground service: " + e.getMessage());
            resolveActive(call, false);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        MindRoomCallService.cancelStart(owner);
        call.resolve();
    }

    @Override
    protected synchronized void handleOnDestroy() {
        destroyed = true;
        MindRoomCallService.cancelStart(owner);
    }

    private static void resolveActive(PluginCall call, boolean active) {
        JSObject result = new JSObject();
        result.put("active", active);
        call.resolve(result);
    }
}
