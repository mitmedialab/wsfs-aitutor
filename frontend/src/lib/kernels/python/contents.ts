const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * The contents of a file as they cross the kernel bridge.
 *
 * Strings are UTF-8 text, byte arrays are passed through untouched.
 */
export type Contents = string | Uint8Array;

const isText = (value: Contents): value is string => typeof value === "string";

/**
 * These bytes as text, if they are text: valid UTF-8 with no NUL in it. A
 * small binary file is often valid UTF-8, and its zero bytes are what tell it
 * apart; the server keeps no text with one.
 */
export const decodeText = (bytes: Uint8Array): string | undefined => {
  if (bytes.includes(0)) return undefined;
  try {
    return strictDecoder.decode(bytes);
  } catch {
    return undefined;
  }
};

/** Moving {@link Contents} between text and bytes. */
export const contents = {
  isText,

  /** Text as UTF-8; bytes as they are. */
  toBytes: (value: Contents): Uint8Array =>
    isText(value) ? encoder.encode(value) : value,

  /**
   * Bytes become text whenever they read as text ({@link decodeText}), so text written by Python
   * arrives as text and anything else arrives untouched.
   */
  fromBytes: (bytes: Uint8Array): Contents => decodeText(bytes) ?? bytes,

  /** Size in bytes, counting text as UTF-8. */
  byteLength: (value: Contents): number =>
    isText(value) ? encoder.encode(value).byteLength : value.byteLength,

  /** Whether the two are the same bytes, whichever form each is in. */
  equal: (left: Contents, right: Contents): boolean => {
    const [a, b] = [contents.toBytes(left), contents.toBytes(right)];
    return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
  },
};

/** Grows with zero padding or truncates, matching `ftruncate` semantics. */
export const resizeBytes = (bytes: Uint8Array, size: number): Uint8Array => {
  if (size <= bytes.byteLength) return bytes.slice(0, size);
  const resizedBytes = new Uint8Array(size);
  resizedBytes.set(bytes);
  return resizedBytes;
};
