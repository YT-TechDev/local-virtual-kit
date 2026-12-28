# Upper-Body Presentation Diagnostics

Issue: #674 (parent #672). Status: diagnostic only. Windows, camera, and OBS validation: **NOT RUN**.

The upper body can look different in LVK Studio, in the standard Web Preview, and in its OBS presentation mode during the same session. This document says what differs between the three paths, what the evidence supports, and how to collect counts that can be compared. No schedule, expiry, smoothing, transport, mapping, or MotionFrame field changes, and nothing decides by these counts.

**Result.** For the built-in avatar the standard and the OBS route run the same code, and the same frames give the same result at every rendered frame. A difference between them therefore comes from outside that code: when each page renders, its connection, or its stored avatar. Which of these caused the difference that the owner saw on December 28 is **not established**, because no count per consumer exists from that session. The diagnostics below provide them.

## 1. The three paths

```text
                    +-> WebSocket push -> freshness (receipt) -+-> standard page: read, blend, React state
Native Core frame --+                    one per connection    +-> OBS page:      the same modules
                    |
                    +-> Rust freshness -> poll -> deadline from the request -> Studio: read, blend, set joints
```

|                         | Web Preview, standard and OBS                                               | LVK Studio                                                               |
| ----------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Reception               | pushed to each connection                                                   | polled, 33 ms after the previous answer                                  |
| Start of the 400 ms     | receipt in the page minus `ageMs`                                           | receipt in Rust minus `ageMs`, carried over with the time of the request |
| Read by the avatar      | once per rendered frame                                                     | once per rendered frame                                                  |
| Blend                   | 100 ms to an observation or to neutral, from the last rendered frame (#671) | the same rules (own copy, tested against the original)                   |
| Pose becomes visible    | one rendered frame later, because React applies it after the draw           | in the same rendered frame                                               |
| After a lost connection | neutral at once, next attempt after 1000 ms; ids start over                 | not affected                                                             |
| After a new session     | connects again as above                                                     | the next poll                                                            |
| Rest of the arms        | straight down                                                               | slightly spread (0.16 rad), so "neutral" looks different                 |

`mode=obs` changes only these things: the control panels are not rendered, the canvas is transparent, the page uses its OBS styles, and the stored avatar is read-only. It does not reach the avatar scene. Things that can still differ between two pages:

- **Time of the rendered frames.** A browser renders no frames for a hidden page and may render fewer for a covered one. The standard page also renders its panels again with every MotionFrame.
- **Connection.** Each page has its own, with its own reconnects.
- **Stored avatar.** A loaded GLB avatar ignores the upper body. Two pages of one Chrome profile share the stored avatar; an OBS Browser Source has its own profile.

## 2. What the owner's evidence supports

**December 27.** The Pose lane failed terminally with `resultTimeout` while MotionFrames went on. `failed` holds for the rest of a session and turns the upper body neutral in every consumer. This is a separate problem (#675, #676).

**December 28** (640x480, 30 FPS, `cameraUpperBody`, OBS output on). The final snapshot is consistent in itself: 28 + 10780 + 3702 = 9999 + 4511 = 14510 accepted results, and with the 205 that expired at publication 14715 completed exchanges, one less than dispatched.

| Layer            | What the counts say                                                                                                                                               | What they do not say                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Transport        | 58653 frames accepted, 0 rejected, 58653 published: no loss up to the bridge                                                                                      | what each of the 2 clients received, and when                            |
| Terminal failure | none in this session: the lane is available at its end, and a failure would be permanent                                                                          | that earlier failures are resolved                                       |
| Detection        | no body in 25.5% of the accepted results, some parts in 74.3%, all parts in 0.2%. Every consumer has to show missing parts and frequent neutral poses             | which parts, whether the camera view explains it, any accuracy           |
| Freshness        | 4.7% of the MotionFrames carried an expired record; the oldest was 9641 ms old, so at least once no usable result arrived for seconds. Both concern all consumers | the short gaps between two MotionFrames, which this count cannot contain |
| Presentation     | nothing                                                                                                                                                           | frame rate, visibility, and avatar of each page                          |

**A mechanism that could tell the consumers apart (hypothesis).** With the reported means a result arrives 164 ms after its capture, and the next one 204 ms later, at an age of 368 ms. It then waits up to 51 ms for the next MotionFrame, so the previous one can expire (400 ms) up to about 19 ms before its successor arrives. Native Core does not count such a gap if no MotionFrame falls into it. A page shows it only if it renders a frame during the gap, and how much it shows depends on its frame rate: at 60 FPS the 100 ms blend has barely begun, while at 10 FPS that one frame is fully neutral. The test in section 3 reproduces this: two pages with the same frames and the same rate of one frame per 102 ms show the gap at every second frame or never, depending only on when they started. This fits a difference that comes and goes. It does not prove that this happened: means are not a trace, and the frame rates of that session are unknown.

## 3. Deterministic comparison

`apps/desktop-tauri/src/avatar/presentationPaths.test.ts` plays one sequence of MotionFrame v2 frames to all three paths and renders them at the same times. The Web Preview is its complete `App`, which takes the route from the address, down to the meshes. Studio is its real client, session, and avatar. The clock, the WebSocket, Tauri's `invoke`, WebGL, and HTML elements are replaced; Rust's part is played by the shared freshness rules, which the existing vectors hold equal to Rust.

Nine sequences run at three cadences (17 ms, 125 ms, and irregular from 5 to 200 ms): valid observations, partial ones, one without a body, a repeated one that expires, one that is missing for a while and comes back, frames that stop, a terminal failure followed by an observation, a lost connection, and a restarted session with the same ids.

- **Standard and OBS:** the same state, usable parts, joint directions, drawn directions, and counts at every rendered frame.
- **Studio:** the same state, usable parts, and directions as the pages at every checkpoint, apart from the reconnect of a page, which Studio does not need.
- **Timing:** a page has a new observation at its next rendered frame, Studio at the first one after its next poll (up to 33 ms). All three end an observation at the same age when frames stop.
- **Draw:** a page draws each pose one rendered frame late, Studio at once. At 60 FPS that is 17 ms, at 8 FPS 125 ms.
- **After a time without rendered frames,** as on a hidden page, all three go on with the current observation. A page draws the old pose once more.
- **#671:** the test fails if a blend starts at the frame that finds the observation, as before that fix. Its own tests are unchanged.

Outside the test, both routes also ran in headless Chromium with a synthetic local producer and software rendering. The drawn matrices followed the computed pose by one rendered frame there as well.

This is synthetic evidence about the code. It says nothing about a browser's scheduling, a GPU, OBS, a camera, or Native Core.

## 4. The counts

- **Web Preview:** add `debug=motion` to the address of either route. The overlay refreshes the counts once per second. Without `debug=motion` nothing is shown.
- **Studio:** Settings > Diagnostics, **Refresh status**, then **Copy diagnostics**. The `avatar.*` lines appear only for the upper-body route.

They are counts and whole milliseconds in the memory of the page. No direction, image, path, or name is in them, and they are neither stored nor sent.

| Line                      | Meaning                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `connections`             | connections that opened since the page was loaded (Web Preview only)                                 |
| `frames`                  | MotionFrames accepted and rejected by this page (Web Preview only)                                   |
| `receiptIntervalMs`       | between accepted MotionFrames of one connection (Web Preview only)                                   |
| `avatar.report: none`     | the avatar has not read an upper body: no session yet, or a GLB avatar is shown                      |
| `avatar.frames`           | rendered frames of the avatar                                                                        |
| `avatar.frameIntervalMs`  | between them                                                                                         |
| `avatar.states`           | rendered frames by the state that the avatar found; `none` is without a connection or an upper body  |
| `avatar.usable`           | rendered frames on which a part had data                                                             |
| `avatar.dropped`          | how often a part had data on one rendered frame and not on the next                                  |
| `avatar.observations`     | observations that reached a rendered frame                                                           |
| `avatar.observationAgeMs` | their age at the rendered frames, without the delivery to a page (`MOTION_PROTOCOL.md` section 10.5) |
| `avatar.interruptions`    | how often all parts were lost                                                                        |
| `avatar.interruptionMs`   | from the first rendered frame without parts to the next one with some                                |

The `avatar.*` lines cover the latest connection of a page, or the latest session in Studio. Durations are `last`, `mean`, `max`.

| Cause              | Signs                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Transport          | one page has more `connections`, `rejected` frames, or a `receiptIntervalMs` well above `pose.frameIntervalMs`                 |
| Freshness          | `unobserved` frames and an `observationAgeMs` near 400 while the lane is available; short `interruptionMs`                     |
| Detection          | `no_detection` or `partial` frames in similar proportions in every consumer                                                    |
| Terminal failure   | `failed` in every consumer, and `pose.failureReason` in Studio                                                                 |
| Render scheduling  | one consumer has a high `avatar.frameIntervalMs`, or `avatar.frames` that hardly grow, while its `receiptIntervalMs` is normal |
| Stored GLB avatar  | `avatar.report: none`, or `avatar.frames` that no longer grow while the avatar moves                                           |
| Mapping or drawing | all of the above agree between two consumers and the avatars still differ                                                      |

## 5. Owner check on Windows (NOT RUN)

1. Note the commit (`git rev-parse HEAD`) and the Pose model variant by name only (`lite`, `full`, or `heavy`).
2. In Studio choose 640x480 / 30 FPS, switch the OBS output on, and start **Face + Upper Body**. Sit so that head, shoulders, and arms are visible.
3. In Chrome open both pages in two **separate windows**, side by side with Studio, none of them covered or minimized:
   `http://localhost:5173/?source=native&debug=motion` and `http://localhost:5173/?mode=obs&source=native&debug=motion`.
   Clear a local GLB avatar first.
4. Move for two minutes. Note which consumer follows, and when one does not.
5. Without stopping, take one screenshot of both overlays, and at once press **Refresh status** and **Copy diagnostics** in Studio.
6. Cover the standard page with another window for a minute, uncover it, and repeat step 5.
7. For the real OBS, add a Browser Source with the address of the OBS page from step 3, at least 1280x720, and repeat steps 4 and 5. Remove `&debug=motion` afterwards. Chrome in OBS mode does not replace this step.
8. If a consumer differs, repeat step 5 while it does, and again when it no longer does.

The consumers start to count at different times, so compare proportions and durations, not totals. Record per run and consumer, from these texts only:

| Run | Consumer | Follows? | `connections` | `frames` | `receiptIntervalMs` | `avatar.frameIntervalMs` | `avatar.states` | `avatar.observationAgeMs` | `avatar.interruptions` / `avatar.interruptionMs` |
| --- | -------- | -------- | ------------- | -------- | ------------------- | ------------------------ | --------------- | ------------------------- | ------------------------------------------------ |
|     | Studio   |          | n/a           | n/a      | n/a                 |                          |                 |                           |                                                  |
|     | Standard |          |               |          |                     |                          |                 |                           |                                                  |
|     | OBS page |          |               |          |                     |                          |                 |                           |                                                  |
|     | OBS      |          |               |          |                     |                          |                 |                           |                                                  |

## 6. Proposed follow-ups

None of these is part of #674.

- **Late draw of the Web Preview.** Set the joints before the draw, as Studio does, instead of through React state. It removes one rendered frame of delay, which matters most on a slow page. It needs an issue of its own.
- **Gaps between observations.** The mean interval and delay leave almost no room below 400 ms: #677.
- **Results without a body or with few parts:** #678.
- **Terminal failure:** #675 and #676.
