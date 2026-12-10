package com.mindroom_ai.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.os.Build;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "MindRoomPushConfig")
public class MindRoomPushConfigPlugin extends Plugin {

    static final String CONFIGURED_KEY = "configured";
    static final String ENABLED_KEY = "enabled";
    static final String SHOULD_SHOW_RATIONALE_KEY = "shouldShowRationale";

    static boolean isFcmConfigured() {
        return BuildConfig.MINDROOM_FCM_CONFIGURED;
    }

    static boolean resolveNotificationsEnabled(Context context) {
        if (context == null) {
            return false;
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    static boolean resolveShouldShowPermissionRationale(Activity activity) {
        return (
            activity != null &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.POST_NOTIFICATIONS)
        );
    }

    @PluginMethod
    public void shouldShowPermissionRationale(PluginCall call) {
        JSObject result = new JSObject();
        result.put(SHOULD_SHOW_RATIONALE_KEY, resolveShouldShowPermissionRationale(getActivity()));
        call.resolve(result);
    }

    @PluginMethod
    public void isConfigured(PluginCall call) {
        JSObject result = new JSObject();
        result.put(CONFIGURED_KEY, isFcmConfigured());
        call.resolve(result);
    }

    @PluginMethod
    public void areNotificationsEnabled(PluginCall call) {
        JSObject result = new JSObject();
        result.put(ENABLED_KEY, resolveNotificationsEnabled(getContext()));
        call.resolve(result);
    }
}
