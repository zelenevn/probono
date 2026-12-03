export type PaymentTimeline = {
  validStart: string;
  firstSignature: string;
  settleResponse: string;
  consensus: string;
  mirrorConfirmed?: string;
  validStartBackdateMs: number;
  firstSignatureToSettleResponseMs: number;
  firstSignatureToConsensusMs: number;
  settleResponseMinusConsensusMs: number;
  settleResponseBeforeConsensus: boolean;
  consensusToMirrorConfirmedMs?: number;
};

export function ledgerTimestampToMs(timestamp: string): number {
  const [seconds, nanos = "0"] = timestamp.split(".");
  return Number(seconds) * 1000 + Number(nanos.padEnd(9, "0").slice(0, 9)) / 1_000_000;
}

function iso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

function round(ms: number): number {
  return Math.round(ms);
}

export function buildTimeline(args: {
  validStart: string;
  firstSignatureMs: number;
  settleResponseMs: number;
  consensusTimestamp: string;
  mirrorConfirmedMs?: number;
}): PaymentTimeline {
  const validStartMs = ledgerTimestampToMs(args.validStart);
  const consensusMs = ledgerTimestampToMs(args.consensusTimestamp);
  const timeline: PaymentTimeline = {
    validStart: iso(validStartMs),
    firstSignature: iso(args.firstSignatureMs),
    settleResponse: iso(args.settleResponseMs),
    consensus: `${iso(consensusMs)} (${args.consensusTimestamp})`,
    validStartBackdateMs: round(args.firstSignatureMs - validStartMs),
    firstSignatureToSettleResponseMs: round(args.settleResponseMs - args.firstSignatureMs),
    firstSignatureToConsensusMs: round(consensusMs - args.firstSignatureMs),
    settleResponseMinusConsensusMs: round(args.settleResponseMs - consensusMs),
    settleResponseBeforeConsensus: args.settleResponseMs < consensusMs,
  };
  if (args.mirrorConfirmedMs !== undefined) {
    timeline.mirrorConfirmed = iso(args.mirrorConfirmedMs);
    timeline.consensusToMirrorConfirmedMs = round(args.mirrorConfirmedMs - consensusMs);
  }
  return timeline;
}
