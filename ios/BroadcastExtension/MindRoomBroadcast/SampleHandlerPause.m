#import "MindRoomBroadcast-Swift.h"

// LiveKit implements the public ReplayKit selector but doesn't make it open in Swift.
@interface SampleHandler (Pause)
@end

@implementation SampleHandler (Pause)
- (void)broadcastPaused {
    [AgentScreenLifecycle postBroadcastPause];
    [super broadcastPaused];
}
@end
