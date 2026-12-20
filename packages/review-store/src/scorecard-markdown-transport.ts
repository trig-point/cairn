import type { RunningTotalsPlan } from "./scorecard-markdown.ts";

const MAX_REFUSAL_RESPONSE_BYTES = 32_768;
const ENVELOPE_OVERHEAD_BYTES = 256;

const MINIMAL_REFUSAL_DETAIL_TEXT = JSON.stringify(
  { responseTruncated: true, diagnosticInFirstBlock: true },
  null,
  2,
);

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function serializedTextByteLength(text: string): number {
  return utf8ByteLength(JSON.stringify(text));
}

function refusalResponseByteLength(diagnosticText: string, detailText: string): number {
  return serializedTextByteLength(diagnosticText) + serializedTextByteLength(detailText) + ENVELOPE_OVERHEAD_BYTES;
}

function fitsRefusalResponse(diagnosticText: string, detailText: string): boolean {
  return refusalResponseByteLength(diagnosticText, detailText) <= MAX_REFUSAL_RESPONSE_BYTES;
}

function truncatedDiagnosticText(record: RunningTotalsPlan): string {
  const reason = record.diagnostic.reason;
  return JSON.stringify(
    {
      ok: record.ok,
      diagnostic: {
        status: record.diagnostic.status,
        reason: reason === null ? null : {code: reason.code, message: "Diagnostic truncated to fit the response cap."},
      },
      responseTruncated: true,
    },
    null,
    2,
  );
}

function refusalDetailText(record: RunningTotalsPlan, diagnosticText: string): string {
  const fullRecordText = JSON.stringify(record, null, 2);
  if (fitsRefusalResponse(diagnosticText, fullRecordText)) return fullRecordText;

  const recordWithoutMarkdownText = JSON.stringify(
    { ...record, markdown: undefined, responseTruncated: true },
    null,
    2,
  );
  if (fitsRefusalResponse(diagnosticText, recordWithoutMarkdownText)) return recordWithoutMarkdownText;

  const summaryText = JSON.stringify(
    {
      ok: record.ok,
      diagnostic: record.diagnostic,
      responseTruncated: true,
    },
    null,
    2,
  );
  if (fitsRefusalResponse(diagnosticText, summaryText)) return summaryText;

  return MINIMAL_REFUSAL_DETAIL_TEXT;
}

export function scorecardMarkdownToolResponse(record: RunningTotalsPlan) {
  const fullDiagnosticText = JSON.stringify({ ok: record.ok, diagnostic: record.diagnostic }, null, 2);
  const detailText = record.ok ? JSON.stringify(record, null, 2) : refusalDetailText(record, fullDiagnosticText);
  const diagnosticText =
    record.ok || fitsRefusalResponse(fullDiagnosticText, detailText)
      ? fullDiagnosticText
      : truncatedDiagnosticText(record);
  const boundedDetailText =
    record.ok || fitsRefusalResponse(diagnosticText, detailText) ? detailText : MINIMAL_REFUSAL_DETAIL_TEXT;

  return {
    ...(record.ok ? {} : { isError: true as const }),
    content: [
      {
        type: "text" as const,
        text: diagnosticText,
      },
      { type: "text" as const, text: boundedDetailText },
    ],
  };
}
