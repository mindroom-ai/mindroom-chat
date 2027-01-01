package com.mindroom_ai.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.ActivityManager;
import android.app.Application;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ServiceController;
import org.robolectric.annotation.Config;
import org.robolectric.shadow.api.Shadow;
import org.robolectric.shadows.ShadowActivityManager;
import org.robolectric.shadows.ShadowApplication;
import org.robolectric.shadows.ShadowNotificationManager;
import org.robolectric.shadows.ShadowService;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE, sdk = 33)
public class MindRoomCallServiceLifecycleTest {

    private static final class Reply extends PluginCall {
        boolean resolved;
        Boolean active;

        Reply(String method, String room) {
            super(null, "MindRoomCall", "test", method, new JSObject().put("roomName", room));
        }

        @Override
        public void resolve(JSObject result) {
            active = result.getBool("active");
            resolve();
        }

        @Override
        public void resolve() {
            resolved = true;
        }
    }

    private static final class TestPlugin extends MindRoomCallPlugin {
        @Override
        public Context getContext() {
            return RuntimeEnvironment.getApplication();
        }
    }

    private final Application app = RuntimeEnvironment.getApplication();
    private final ShadowApplication requests = Shadow.extract(app);
    private final ShadowActivityManager activityManager = Shadow.extract(app.getSystemService(ActivityManager.class));
    private final ShadowNotificationManager notifications = Shadow.extract(app.getSystemService(NotificationManager.class));
    private final TestPlugin plugin = new TestPlugin();

    private void start(TestPlugin caller, String name) {
        Reply reply = new Reply("start", name);
        caller.start(reply);
        assertTrue(reply.resolved);
        assertEquals(Boolean.TRUE, reply.active);
    }

    private Intent submit(TestPlugin caller, String name) {
        start(caller, name);
        Intent intent = requests.getNextStartedService();
        assertNotNull(intent);
        assertEquals(MindRoomCallService.class.getName(), intent.getComponent().getClassName());
        return intent;
    }

    private void end(TestPlugin caller) {
        Reply reply = new Reply("stop", null);
        caller.stop(reply);
        assertTrue(reply.resolved);
        assertNull("Must not tear down the service by component", requests.getNextStoppedService());
    }

    // The framework shadow queues starts; deliver them explicitly to hold the promotion window open.
    private void deliver(MindRoomCallService service, Intent intent, int id) {
        assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, id));
    }

    // ServiceController and ActivityManager shadows model promotion and OS status separately.
    private void reportForeground(boolean foreground) {
        ActivityManager.RunningServiceInfo call = new ActivityManager.RunningServiceInfo();
        call.service = new ComponentName(app, MindRoomCallService.class);
        call.foreground = foreground;
        ActivityManager.RunningServiceInfo unrelated = new ActivityManager.RunningServiceInfo();
        unrelated.service = new ComponentName(app, "com.mindroom_ai.app.OtherService");
        unrelated.foreground = true;
        activityManager.setServices(List.of(unrelated, call));
    }

    private void assertForeground(String name) {
        assertEquals(1, notifications.size());
        Notification notice = notifications.getNotification(4101);
        assertNotNull(notice);
        assertEquals("Call in " + name, notice.extras.getCharSequence(Notification.EXTRA_TITLE));
    }

    @Test
    public void coldCancelWaitsForPromotionAndStopsTheDeliveredStart() {
        Intent first = submit(plugin, "First");
        end(plugin);
        assertEquals(0, notifications.size());
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        assertFalse(state.isStoppedBySelf());
        deliver(ctl.get(), first, 1);
        assertForeground("First");
        assertTrue(state.isStoppedBySelf());
        assertEquals(1, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void nextStartSupersedesColdCancellationAndOwnsTheOnlyNotification() {
        Intent first = submit(plugin, "First");
        end(plugin);
        Intent next = submit(plugin, "Next");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        deliver(ctl.get(), next, 2);
        assertFalse(state.isStoppedBySelf());
        assertForeground("Next");
        end(plugin);
        assertTrue(state.isStoppedBySelf());
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void failedPromotionStopsOnlyItsOwnStart() {
        Intent first = submit(plugin, "First");
        Intent next = submit(plugin, "Next");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        state.setThrowInStartForeground(new SecurityException("Synthetic promotion failure"));
        deliver(ctl.get(), first, 1);
        assertTrue(state.isStoppedBySelf());
        assertEquals(1, state.getStopSelfResultId());
        assertEquals(0, notifications.size());
        state.setThrowInStartForeground(null);
        deliver(ctl.get(), next, 2);
        assertForeground("Next");
        end(plugin);
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void sameDisplayedRoomDoesNotResubmitUntilTheServiceIsLost() {
        Intent first = submit(plugin, "  First\tRoom  ");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        assertForeground("First Room");
        reportForeground(true);

        start(plugin, "First Room");
        assertNull("Healthy same-title reassertion must not submit a start", requests.peekNextStartedService());
        assertFalse(state.isStoppedBySelf());
        assertForeground("First Room");
        ctl.destroy();
        assertEquals(0, notifications.size());
        activityManager.setServices(List.of());

        Intent retry = submit(plugin, "First Room");
        ServiceController<MindRoomCallService> restarted = Robolectric.buildService(MindRoomCallService.class, retry).create();
        deliver(restarted.get(), retry, 1);
        assertForeground("First Room");
        end(plugin);
        restarted.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void renamedRoomDoesNotResubmitAHealthyService() {
        Intent first = submit(plugin, "First");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        assertForeground("First");
        reportForeground(true);

        start(plugin, "Renamed");
        assertNull("Healthy renamed room must not submit a start", requests.peekNextStartedService());
        assertFalse(state.isStoppedBySelf());
        assertForeground("First");
        end(plugin);
        assertEquals(1, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void sameTitleRetriesAfterDemotionWithoutDestroyingTheService() {
        Intent first = submit(plugin, "Same");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        assertForeground("Same");

        ctl.get().stopForeground(Service.STOP_FOREGROUND_REMOVE);
        reportForeground(false);
        assertEquals(0, notifications.size());
        assertFalse(state.isStoppedBySelf());
        start(plugin, "Same");
        Intent retry = requests.getNextStartedService();
        assertNotNull("Demoted service must receive a same-title retry", retry);
        deliver(ctl.get(), retry, 2);
        assertForeground("Same");
        end(plugin);
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void failedFirstPromotionCanRetryTheSameTitleOnANewService() {
        Intent first = submit(plugin, "First");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        state.setThrowInStartForeground(new SecurityException("Synthetic promotion failure"));
        deliver(ctl.get(), first, 1);
        assertTrue(state.isStoppedBySelf());
        assertEquals(1, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());

        Intent retry = submit(plugin, "First");
        ServiceController<MindRoomCallService> restarted = Robolectric.buildService(MindRoomCallService.class, retry).create();
        ShadowService restartedState = Shadow.extract(restarted.get());
        deliver(restarted.get(), retry, 1);
        assertForeground("First");
        assertFalse(restartedState.isStoppedBySelf());
        end(plugin);
        assertTrue(restartedState.isStoppedBySelf());
        assertEquals(1, restartedState.getStopSelfResultId());
        restarted.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void oldBridgeShutdownDoesNotEndTheReplacement() {
        Intent first = submit(plugin, "Same");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        reportForeground(true);
        TestPlugin successor = new TestPlugin();
        Intent next = submit(successor, "Same");
        plugin.handleOnDestroy();
        assertFalse(state.isStoppedBySelf());
        assertNull(requests.getNextStoppedService());
        Reply obsolete = new Reply("start", "Obsolete");
        plugin.start(obsolete);
        assertEquals(Boolean.FALSE, obsolete.active);
        assertNull(requests.peekNextStartedService());
        deliver(ctl.get(), next, 2);
        assertFalse(state.isStoppedBySelf());
        assertForeground("Same");
        successor.handleOnDestroy();
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    @Config(sdk = 35)
    public void noPermissionDoesNotQueueAServiceStart() {
        Reply denied = new Reply("start", "Denied");
        plugin.start(denied);
        assertEquals(Boolean.FALSE, denied.active);
        assertNull(requests.peekNextStartedService());
        end(plugin);
        assertEquals(0, notifications.size());
    }
}
