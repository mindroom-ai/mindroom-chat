/**
 * The content key that tells MindRoom what to do with a message that arrives while an agent
 * replies in its thread (the backend's `mindroom/mid_turn.py`), one of `MID_TURN_MODES`:
 * `steer` ends the running reply after its current tool batch, and the agent carries on in a new
 * reply below the message; `queue` waits for the reply to finish; `auto` lets the agent's judge
 * decide. The composer puts it on every message it sends (text, voice, and file uploads); without
 * it, the backend picks the default.
 */
export const MID_TURN_MODE_KEY = 'io.mindroom.mid_turn';
