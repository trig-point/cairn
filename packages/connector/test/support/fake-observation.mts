import { connectorFramePayload } from "../../src/index.ts";
import type {
  DaemonTerminalFrame,
  ObservationFactory,
  ObservationHandle,
  ObserverGeometry,
  SessionFrame,
} from "../../src/index.ts";

export type FakeObservation = {
  readonly geometry: ObserverGeometry;
  readonly target: string;
  closed: boolean;
  emit(frame: { sequence: number; full: boolean; bytes?: Buffer }): void;
  drop(reason: string): void;
};

export type FakeObservationWorld = {
  readonly factory: ObservationFactory;
  readonly observations: FakeObservation[];
  readonly latest: () => FakeObservation;
  /** Makes every later close throw, which is the daemon socket refusing to be released. */
  refuseClose(): void;
};

export function fakeObservations(): FakeObservationWorld {
  const observations: FakeObservation[] = [];
  let closeRefused = false;
  const factory: ObservationFactory = (options, onFrame, onClosed): ObservationHandle => {
    const observation: FakeObservation = {
      geometry: options.geometry,
      target: options.target,
      closed: false,
      emit(frame) {
        const terminalFrame: DaemonTerminalFrame = {
          kind: "terminal-frame",
          sequence: frame.sequence,
          full: frame.full,
          geometry: options.geometry,
          bytes: frame.bytes ?? Buffer.from(`frame-${frame.sequence}`),
        };
        onFrame(terminalFrame);
      },
      drop(reason) {
        observation.closed = true;
        onClosed(reason);
      },
    };
    observations.push(observation);
    return {
      whenObserving: () => Promise.resolve(),
      close: () => {
        if (observation.closed) {
          return;
        }
        if (closeRefused) {
          throw new Error("this observation refuses to close");
        }
        observation.closed = true;
        // The real observation reports its own close, so the fake must too: a re-observe closes
        // one and the guard that tells that apart from a dropped leg needs the callback.
        onClosed("closed by the connector");
      },
    };
  };
  return {
    factory,
    observations,
    refuseClose: () => {
      closeRefused = true;
    },
    latest: () => {
      const observation = observations.at(-1);
      if (observation === undefined) {
        throw new Error("no observation has been opened");
      }
      return observation;
    },
  };
}

export type RecordedFrame = Readonly<{
  observationEpoch: number;
  sequence: number;
  full: boolean;
  width: number;
  /** Present only on the full frame that opens an epoch, as on the wire. */
  epochReason?: string;
}>;

export type RecordingSink = {
  readonly frames: RecordedFrame[];
  buffered: number;
  serialize(frame: SessionFrame): string;
  send(payload: string): void;
  bufferedBytes(): number;
};

/** Records what the wire carried rather than what was offered, so a charged byte count is real. */
export function recordingSink(): RecordingSink {
  const sink: RecordingSink = {
    frames: [],
    buffered: 0,
    serialize: (frame) => connectorFramePayload(frame),
    send(payload) {
      const wireFrame = JSON.parse(payload) as {
        observationEpoch: number;
        sequence: number;
        full: boolean;
        geometry: { width: number };
        epochReason?: string;
      };
      sink.frames.push({
        observationEpoch: wireFrame.observationEpoch,
        sequence: wireFrame.sequence,
        full: wireFrame.full,
        width: wireFrame.geometry.width,
        ...(wireFrame.epochReason === undefined ? {} : { epochReason: wireFrame.epochReason }),
      });
    },
    bufferedBytes: () => sink.buffered,
  };
  return sink;
}
