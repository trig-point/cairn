import {
  SIGN_IN_PAIR_MAX_AGE_MS,
  type SidecarToConnectorFrame,
  type CurrentSignInPair,
  type SignInPairRequest,
} from "@cairn/contract/fleet";

type HeartbeatAck = Extract<SidecarToConnectorFrame, { type: "connector.heartbeat.ack" }>;

export class SignInPairReader {
  private supported = false;
  private pending: true | { nonce: string; sentAt: number } | undefined;
  private reading: { pair: CurrentSignInPair; sentAt: number } | undefined;

  private readonly nodeId: string;
  private readonly peerNodeId: string;
  private readonly now: () => number;

  public constructor(nodeId: string, peerNodeId: string, now: () => number) {
    this.nodeId = nodeId;
    this.peerNodeId = peerNodeId;
    this.now = now;
  }

  public request(): void {
    this.reading = undefined;
    const pending = this.pending;
    if (pending === undefined || (pending !== true && !this.fresh(pending.sentAt))) {
      this.pending = true;
    }
  }

  public fields(nonce: string): { signInPairRequest?: SignInPairRequest } {
    if (this.pending !== true || !this.supported) return {};
    this.pending = { nonce, sentAt: this.now() };
    return { signInPairRequest: { version: 1, peerNodeId: this.peerNodeId } };
  }

  public acknowledge(frame: HeartbeatAck): void {
    this.supported = frame.signInPairSupported === true;
    if (!this.supported) {
      this.reading = undefined;
      if (this.pending !== true) this.pending = undefined;
    }
    const pending = this.pending;
    if (pending === undefined || pending === true || frame.nonce !== pending.nonce) return;
    this.pending = undefined;
    const pair = this.supported ? frame.signInPairReply : undefined;
    if (pair?.status !== "current" || !this.fresh(pending.sentAt)) return;
    const [first, second] = pair.members;
    if ((first.nodeId === this.nodeId && second.nodeId === this.peerNodeId)
      || (first.nodeId === this.peerNodeId && second.nodeId === this.nodeId)) {
      this.reading = { pair, sentAt: pending.sentAt };
    }
  }

  public reset(): void {
    this.supported = false;
    this.pending = undefined;
    this.reading = undefined;
  }

  public current(expected?: CurrentSignInPair): CurrentSignInPair | undefined {
    const reading = this.reading;
    if (reading === undefined || !this.fresh(reading.sentAt)) return undefined;
    if (expected !== undefined && !sameMembership(expected, reading.pair)) return undefined;
    return reading.pair;
  }

  private fresh(sentAt: number): boolean {
    const age = this.now() - sentAt;
    return age >= 0 && age < SIGN_IN_PAIR_MAX_AGE_MS;
  }
}

function sameMembership(expected: CurrentSignInPair, current: CurrentSignInPair): boolean {
  return expected.members.every(member => {
    const observed = current.members.find(candidate => candidate.nodeId === member.nodeId);
    return observed !== undefined
      && member.generation === observed.generation
      && member.controlIncarnation === observed.controlIncarnation;
  });
}
