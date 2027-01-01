# Pose Runtime Diagnostics

Issue: #673 (parent #672). Status: diagnostic only. Windows physical validation: **NOT RUN**.

LVK Studio shows a small aggregate report about the Pose half of the experimental Face + Pose route (`--dev-multi-region`, MotionFrame v2). The report says why the Pose lane failed and where observation time is lost. A separate record says how far the automatic recovery of the Pose helper is (section 5). Neither changes any schedule, expiry, deadline, failure handling, model, or MotionFrame field, and nothing reads them to make a decision.

## 1. Data flow

```text
Pose worker thread            capture / coordinator thread          LVK Studio
------------------            ----------------------------          ----------
own counters and durations
  -> published copy      ---> newest published copy
     (after each decision       + own counters and durations
      and exchange)             = one report, at most 1 per second
                                -> one line on stderr if it can    -> Rust stderr observer
                                   be written without waiting         strict parser, latest report only
                                                                   -> snapshot field `poseDiagnostics`
                                                                   -> Diagnostics page and copied text
```

- **Ownership.** A counter is written only by the thread that owns it. The worker's values cross threads only as a complete copy. There are three copies: the worker owns one, the capture thread another, and each swaps its own for the third with one atomic exchange. So neither thread ever waits for the other, a copy is never written while it is read, and the newest publication, such as that of a terminal failure, is never lost.
- **No backpressure.** The line is written only if stderr is a pipe and only in a way that cannot wait for the reader. Otherwise that report is dropped and the next one, a second later, replaces it. The coordinator thread writes it, so there is no new thread and no new channel.
- **Failure first.** The worker publishes the reason before it marks the lane as failed, so a report that says `failed` always carries its reason.
- **Receiver.** Rust keeps the latest valid Pose report and the latest valid recovery record (section 5) only for a live upper-body session. It clears both on stop, exit, or replacement and ignores late lines from earlier sessions. Both camera routes also retain up to 20 of the most recent allowlisted `[helper-session]` records separately. Rust discards other stderr lines and sends only validated, typed diagnostic fields to the webview. The dummy route discards all stderr.
- **Other routes.** Face-only, simulation, the Native dummy, and a coordinator without a diagnostics sink report nothing.

## 2. Grammar

One line, fixed fields in a fixed order, separated by single spaces:

```text
[pose-diag] v=1 lane=<lane> reason=<reason> frames=<n> offered=<n> superseded=<n>
  skipped-lane=<n> skipped-contention=<n> missed-ticks=<n> dispatched=<n> completed=<n>
  observed=<n> partial=<n> no-detection=<n> on-time=<n> late=<n> expired-dispatch=<n>
  expired-publish=<n> expired-output=<n> snapshot-contention=<n> frame-interval=<d>
  capture-submit=<d> capture-dispatch=<d> exchange=<d> result-wait=<d> inference=<d>
  capture-result=<d> observation-interval=<d> observation-age=<d> end
```

- `<n>`: decimal digits without a leading zero, at most 999999999 (saturated).
- `<d>`: `last/mean/max` in whole milliseconds, at most 1000000 each, or `-/-/-` if nothing was measured in this session. A measured zero is `0`. Only `observation-age` may have `-` for `last` alone: the newest MotionFrame then had no Pose record or could not read it without waiting.
- `<lane>`: `not-started`, `starting`, `available`, `failed`, `stopping`, `stopped`. A lane that recovers from a result timeout (section 5) is `starting` again.
- `<reason>`: `none` unless the lane is `failed`; see section 4.
- `end` closes the line, so a line that was cut short is not a report. A line is at most 1024 bytes.

`pose_runtime_diagnostics_smoke.cpp`, `pose_diagnostics.rs`, and `apps/desktop-tauri/fixtures/pose-diagnostics/reports.json` hold the same lines, and tests compare them. The recovery line (section 5) is shared in the same way through `fixtures/pose-recovery/records.json`. A change of the grammar needs a new `v`.

## 3. Fields

All values cover the session from its start. "Capture" is the time at which the camera read of a frame returned (steady clock).

| Field                  | Owner   | Meaning                                                                                                       |
| ---------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `frames`               | capture | MotionFrames written                                                                                          |
| `offered`              | capture | frames handed to the Pose mailbox at a 5 Hz grid slot                                                         |
| `superseded`           | capture | offered frames that replaced one still waiting                                                                |
| `skipped-lane`         | capture | frames not offered because the lane was not available (starting, failed, stopping)                            |
| `skipped-contention`   | capture | frames not offered because the mailbox was locked at that moment                                              |
| `missed-ticks`         | capture | grid slots that passed without a frame to offer                                                               |
| `dispatched`           | worker  | frames sent to the helper                                                                                     |
| `completed`            | worker  | exchanges that returned a valid result, whether or not it could still be used                                 |
| `observed`             | worker  | accepted results with a complete upper body                                                                   |
| `partial`              | worker  | accepted results with some parts                                                                              |
| `no-detection`         | worker  | accepted results without a body; a normal outcome, never a failure                                            |
| `on-time` / `late`     | worker  | accepted results up to one period (200 ms) old, or older but not expired                                      |
| `expired-dispatch`     | worker  | frames older than 400 ms before they could be sent                                                            |
| `expired-publish`      | worker  | results older than 400 ms when they arrived                                                                   |
| `expired-output`       | capture | MotionFrames whose latest Pose record had expired; counted per MotionFrame, not per observation               |
| `snapshot-contention`  | capture | MotionFrames that could not read the Pose slot without waiting                                                |
| `frame-interval`       | capture | between the captures of consecutive frames: the actual camera and processing cadence                          |
| `capture-submit`       | capture | capture to the offer to Pose; mostly Face processing, which runs first                                        |
| `capture-dispatch`     | worker  | capture to the decision to send or to discard as expired                                                      |
| `exchange`             | worker  | sending the frame to receiving the result; successful exchanges only                                          |
| `result-wait`          | worker  | the part of an exchange spent waiting for the result line (the #616 session value); successful exchanges only |
| `inference`            | worker  | inference time as reported by the helper; missing when the helper did not report it                           |
| `capture-result`       | worker  | capture to the receipt of the result; successful exchanges only                                               |
| `observation-interval` | worker  | between the completions of consecutive accepted results                                                       |
| `observation-age`      | capture | age of the Pose record at each MotionFrame that had one, expired ones included                                |

Studio adds `reportAgeMs`: the time between the arrival of the report and the snapshot that is shown.

Reading the report:

- **Slow inference:** `inference`, `result-wait`, and `exchange` are high; `late` and `expired-publish` rise.
- **Late scheduling:** `capture-submit` or `capture-dispatch` is high while `exchange` is not; `expired-dispatch` or `superseded` rise.
- **Slow capture or Face:** `frame-interval` is well above the requested frame period; `missed-ticks` rises.
- **Detection loss:** `no-detection` or `partial` rises while the durations stay normal.
- **Recovery:** `lane=starting` again with `reason=none`, while `dispatched` and `completed` pause (section 5).
- **Terminal failure:** `lane=failed`, and `dispatched` and `completed` stop.

## 4. Failure reasons

The reason keeps the category that the existing helper session already determined. `HelperDiagnosticCategory` and the #616 diagnostics are unchanged.

| Reason                | Source                                                                      |
| --------------------- | --------------------------------------------------------------------------- |
| `launch-failure`      | the helper process could not be started                                     |
| `ready-timeout`       | the helper did not become ready within its deadline                         |
| `result-timeout`      | no result within the result deadline                                        |
| `frame-write-timeout` | the helper did not take the frame in time                                   |
| `frame-ack-mismatch`  | the result acknowledged another frame than the one sent                     |
| `malformed-message`   | a line was not a valid message; also text printed just before an exit       |
| `child-exit`          | the helper ended or closed its output                                       |
| `stderr-limit`        | the helper exceeded the 64 KiB of diagnostic output that its session allows |
| `unknown`             | none of the above is established, including an unexpected exception         |

One unsuccessful exchange ends the Pose lane for the session, except for a recoverable result timeout (section 5). A recovery in progress is not a failure, so the report then has `reason=none`.

## 5. Recovery line (#676)

Native Core replaces the Pose helper after a recoverable result timeout, a bounded number of times (`TRACKING_SPEC.md` §18.8). The `[pose-diag] v=1` grammar is closed, so this is reported in a line of its own:

```text
[pose-recovery] v=1 state=<state> attempt=<n> limit=3 failure=<reason> timeouts=<n>
  launched=<n> recovered=<n> resets=<n> end
```

| Field       | Meaning                                                                     |
| ----------- | --------------------------------------------------------------------------- |
| `state`     | see below                                                                   |
| `attempt`   | attempts consumed by the current failure streak                             |
| `limit`     | attempts per streak                                                         |
| `failure`   | the latest failure that interrupted or ended the lane; reasons of section 4 |
| `timeouts`  | recoverable timeouts, the one that exhausted the budget included            |
| `launched`  | replacement helpers launched                                                |
| `recovered` | replacement helpers that returned a valid result                            |
| `resets`    | times that 60 s of healthy results restored all attempts                    |

| State           | Meaning                                                                          |
| --------------- | -------------------------------------------------------------------------------- |
| `idle`          | no attempt is in use: a healthy period restored the budget                       |
| `backoff`       | an attempt is consumed; the old helper is being released or the delay is running |
| `starting`      | the replacement is starting or has not returned a result yet                     |
| `recovered`     | the replacement returned a valid result                                          |
| `exhausted`     | terminal: another recoverable timeout with no attempt left                       |
| `unrecoverable` | terminal: any other failure, named by `failure`                                  |

- The line appears only after the first recoverable timeout of the session, and then only when it changed. It is written in the same once-per-second slot as the Pose report, directly before it, under the same no-waiting rule. A refused line is offered again in the next slot, so a session writes at most two lines per second.
- The counts are cumulative, so a state too short to be reported is still counted. On Windows a second line may be refused while the first is unread; the Pose report of that second is then dropped.
- The counts follow from the budget. A recoverable timeout consumes an attempt, and an attempt launches one replacement. So `launched` equals `timeouts`, except that it is one less in `backoff`, in `exhausted`, and in an `unrecoverable` whose last timeout led to no launch. Each reset ended a streak of one to three attempts, so the attempts consumed are at least `resets + attempt` and at most `3 * resets + attempt`. At nine digits the counts saturate and no longer show a difference.
- **LVK Studio** keeps the latest record of the live session in the snapshot field `poseRecovery`, apart from `poseDiagnostics` and from the helper records, and shows it on the Diagnostics page and in the copied text (`poseRecovery.*`). Its parser (`pose_recovery.rs`) accepts exactly this line and refuses one whose values no session can have by these rules. It ignores a record that lowers a cumulative count or follows a terminal state.
- **No record is no statement.** It means neither that nothing failed nor that a recovery succeeded. Studio then shows that none was received, also while the Pose report says `starting` or `failed`.
- **Which failure it is.** Only a result timeout starts a recovery. So `failure` names the timeout that started the latest one in `idle`, `backoff`, `starting`, and `recovered`, another timeout in `exhausted`, and in `unrecoverable` a later failure, unless it is `result-timeout`: the record then does not say which timeout it is, and neither does Studio.
- The line contains no delay, no duration, and no history, and Studio derives none.
- The recovery does not depend on this line, on the Pose report, or on a reader.

## 6. Limits

- The report arrives at most once per second and may be missing for longer while stderr is not being read. `reportAgeMs` shows how old it is.
- `lane=not-started` that persists means that the Pose worker was refused or its thread did not start. A containment-integrity failure ends the session without a report.
- Means cover the whole session, so a short disturbance shows in `last` and `max` first.
- The delivered camera resolution is not measured. Studio shows the requested capture.
- The counts on the Diagnostics page are those of the latest status change or refresh.
- Electron's development route does not parse the line. It can appear there as the latest tracker message, like other bracketed tracker lines. It holds only the fields above.

## 7. Windows check (NOT RUN)

Physical validation needs the Owner's camera and, for step 5, OBS. Use a build of this branch started as for the upper-body route (`apps/desktop-tauri/README.md`).

1. Note the tested commit (`git rev-parse HEAD`) and the Pose model variant by name only (`lite`, `full`, or `heavy`), never its path.
2. In Camera settings choose **1280x720 / 30 FPS** and start **Face + Upper Body**. Sit so that head and shoulders are visible.
3. **Normal load:** after 60 seconds open Diagnostics, press **Refresh status**, then **Copy diagnostics**.
4. **Load:** in the same session take about ten screenshots in a row, or run one reproducible CPU load for 30 seconds. Refresh and copy again. If the upper body fails, refresh about two seconds later and copy once more before stopping.
5. Note whether the avatar and the OBS output kept following the face and the upper body.
6. Stop, then repeat steps 2 to 5 with **640x480 / 30 FPS**.

Record one row per run, from the copied text only:

| Run              | Model | `pose.lane` / `pose.failureReason` | `pose.frameIntervalMs` | `pose.captureToSubmitMs` | `pose.inferenceMs` | `pose.captureToResultMs` | `pose.observationAgeMs` | `pose.results` | `pose.expired` | Face / upper body |
| ---------------- | ----- | ---------------------------------- | ---------------------- | ------------------------ | ------------------ | ------------------------ | ----------------------- | -------------- | -------------- | ----------------- |
| 1280x720, normal |       |                                    |                        |                          |                    |                          |                         |                |                |                   |
| 1280x720, load   |       |                                    |                        |                          |                    |                          |                         |                |                |                   |
| 640x480, normal  |       |                                    |                        |                          |                    |                          |                         |                |                |                   |
| 640x480, load    |       |                                    |                        |                          |                    |                          |                         |                |                |                   |

State for each earlier incident whether it was confirmed, not reproduced, or not checked. A longer run is needed only if these four leave a specific question open.
