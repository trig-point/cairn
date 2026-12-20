const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function base64Value(encodedCharacter: string): number {
  const alphabetIndex = BASE64_ALPHABET.indexOf(encodedCharacter);
  if (alphabetIndex < 0) {
    throw new RangeError("Pane data contains an invalid base64 character");
  }
  return alphabetIndex;
}

export function decodeBase64(encodedData: string): Uint8Array {
  if (!BASE64_PATTERN.test(encodedData)) {
    throw new RangeError("Pane data must be valid base64");
  }

  const paddingLength = encodedData.endsWith("==")
    ? 2
    : encodedData.endsWith("=")
      ? 1
      : 0;
  const decodedLength = (encodedData.length / 4) * 3 - paddingLength;
  const decodedBytes = new Uint8Array(decodedLength);
  let writeOffset = 0;

  for (let chunkOffset = 0; chunkOffset < encodedData.length; chunkOffset += 4) {
    const firstValue = base64Value(encodedData[chunkOffset] ?? "");
    const secondValue = base64Value(encodedData[chunkOffset + 1] ?? "");
    const thirdCharacter = encodedData[chunkOffset + 2];
    const fourthCharacter = encodedData[chunkOffset + 3];
    const thirdValue = thirdCharacter === "="
      ? 0
      : base64Value(thirdCharacter ?? "");
    const fourthValue = fourthCharacter === "="
      ? 0
      : base64Value(fourthCharacter ?? "");

    if (writeOffset < decodedLength) {
      decodedBytes[writeOffset] = (firstValue << 2) | (secondValue >> 4);
      writeOffset += 1;
    }
    if (writeOffset < decodedLength) {
      decodedBytes[writeOffset] = ((secondValue & 0x0f) << 4) | (thirdValue >> 2);
      writeOffset += 1;
    }
    if (writeOffset < decodedLength) {
      decodedBytes[writeOffset] = ((thirdValue & 0x03) << 6) | fourthValue;
      writeOffset += 1;
    }
  }

  return decodedBytes;
}
