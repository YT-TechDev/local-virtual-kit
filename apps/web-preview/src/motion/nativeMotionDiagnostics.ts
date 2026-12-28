import type { UpperBodyRegion } from "@lvk/motion-protocol";
import type { NativeMotionConnectionIdentity } from "./nativeMotionFrameConnection";
import {
  Duration,
  UpperBodyReads,
  type DurationReport,
  type UpperBodyReadReport,
} from "./upperBodyReads";

/**
 * Counts what this page received, next to what its avatar read, for the
 * `debug=motion` overlay. The counts stay in memory, and nothing decides by
 * them (`docs/UPPER_BODY_PRESENTATION_DIAGNOSTICS.md`).
 */
export type NativeMotionReport = {
  /** Connections that opened, including those that have ended. */
  readonly connections: number;
  readonly framesAccepted: number;
  readonly framesRejected: number;
  /** Between the receipts of consecutive accepted frames of a connection. */
  readonly receiptIntervalMs: DurationReport | null;
  /** Of the latest connection whose upper body was read. */
  readonly upperBody: UpperBodyReadReport | null;
};

export class NativeMotionDiagnostics {
  private connections = 0;
  private framesAccepted = 0;
  private framesRejected = 0;
  private lastReceiptMs: number | null = null;
  private readonly receiptInterval = new Duration();
  private readonly upperBodyReads = new UpperBodyReads();

  opened(): void {
    this.connections++;
    this.lastReceiptMs = null;
  }

  accepted(receivedAtMs: number): void {
    this.framesAccepted++;
    if (this.lastReceiptMs !== null) {
      this.receiptInterval.add(receivedAtMs - this.lastReceiptMs);
    }
    this.lastReceiptMs = receivedAtMs;
  }

  rejected(): void {
    this.framesRejected++;
  }

  upperBodyRead(
    connection: NativeMotionConnectionIdentity | null,
    body: UpperBodyRegion | null,
    ageMs: number | null,
    nowMs: number,
  ): void {
    this.upperBodyReads.record(connection, body, ageMs, nowMs);
  }

  report(): NativeMotionReport {
    return {
      connections: this.connections,
      framesAccepted: this.framesAccepted,
      framesRejected: this.framesRejected,
      receiptIntervalMs: this.receiptInterval.report(),
      upperBody: this.upperBodyReads.report(),
    };
  }
}
