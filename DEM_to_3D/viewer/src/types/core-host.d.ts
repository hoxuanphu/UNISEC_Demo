/** What the core expects from its host besides the language itself. Browsers and Node have both. */
declare const crypto: { randomUUID(): string };
declare class TextEncoder {
  encode(text: string): Uint8Array;
}
