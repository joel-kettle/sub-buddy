/**
 * Subtitle files in the wild are frequently not UTF-8. A file saved by an
 * older tool in Latin-1 or Windows-1252 decodes as mojibake under the
 * default `readAsText`, so try UTF-8 strictly and fall back rather than
 * silently producing garbled accents.
 */

/**
 * @param {File|Blob} file
 * @returns {Promise<{text: string, encoding: string}>}
 */
export async function decodeTextFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());

  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: decode(bytes.subarray(2), "utf-16le"), encoding: "UTF-16 LE" };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: decode(bytes.subarray(2), "utf-16be"), encoding: "UTF-16 BE" };
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: decode(bytes.subarray(3), "utf-8"), encoding: "UTF-8" };
  }

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "UTF-8" };
  } catch {
    return { text: decode(bytes, "windows-1252"), encoding: "Windows-1252" };
  }
}

function decode(bytes, encoding) {
  return new TextDecoder(encoding).decode(bytes);
}
