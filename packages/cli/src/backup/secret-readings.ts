import { scanForSecrets, type SecretMatch } from "@cairn/corpus-core/backup-inputs";

/** Decoded leniently: an invalid byte becomes U+FFFD, the valid text around it survives, and a matching byte order mark is dropped. */
const TEXT_ENCODINGS = ["utf-8", "utf-16le", "utf-16be"] as const;

/**
 * Catches a plaintext credential written by accident as UTF-8, UTF-16 or ASCII inside binary data, each encoding read at every alignment
 * it can start at; a deliberate transform (base64, hex, escapes, compression, encryption) is outside the gate, as in gitleaks' default.
 * Matches carry kind and line, once each.
 */
export function scanBytesForSecrets(bytes: Uint8Array): SecretMatch[] {
  const matches = new Map<string, SecretMatch>();
  for (const text of readingsOf(bytes)) {
    for (const match of scanForSecrets(text)) matches.set(`${match.kind}\n${String(match.line)}`, match);
  }
  return [...matches.values()];
}

/** Latin-1 and lenient UTF-8 resynchronize on every byte; UTF-16 has two alignments, so it is also read from byte 1. */
function readingsOf(bytes: Uint8Array): string[] {
  const readings = [Buffer.from(bytes).toString("latin1"), ...TEXT_ENCODINGS.map((encoding) => new TextDecoder(encoding).decode(bytes))];
  if (bytes.byteLength >= 3) {
    const fromSecondByte = bytes.subarray(1);
    readings.push(new TextDecoder("utf-16le").decode(fromSecondByte), new TextDecoder("utf-16be").decode(fromSecondByte));
  }
  return readings;
}
