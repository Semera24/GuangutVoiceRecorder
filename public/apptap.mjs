// Framing for the "Claude app (Mac)" sound stream, shared by the server and the page.
// A frame is: 1 byte type, 4 bytes length (little-endian), then the payload.
//   "S" = status JSON (utf-8)   "A" = sound, 32-bit float mono little-endian

export const FRAME_STATUS = 0x53; // "S"
export const FRAME_AUDIO = 0x41; // "A"
export const APP_TARGETS = ["claude", "chrome", "all"];

export function encodeFrame(type, payload) {
  const body = payload instanceof Uint8Array ? payload : new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload));
  const out = new Uint8Array(5 + body.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, body.length, true);
  out.set(body, 5);
  return out;
}

/** Feed byte chunks in any sizes; calls onStatus(obj) and onAudio(Float32Array) for each whole frame. */
export class FrameReader {
  constructor({ onStatus = () => {}, onAudio = () => {} } = {}) {
    this.buf = new Uint8Array(0);
    this.onStatus = onStatus;
    this.onAudio = onAudio;
  }
  push(chunk) {
    const c = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const merged = new Uint8Array(this.buf.length + c.length);
    merged.set(this.buf, 0);
    merged.set(c, this.buf.length);
    let off = 0;
    while (merged.length - off >= 5) {
      const len = new DataView(merged.buffer, merged.byteOffset + off + 1, 4).getUint32(0, true);
      if (merged.length - off - 5 < len) break;
      const type = merged[off];
      const body = merged.slice(off + 5, off + 5 + len); // copy -> aligned buffer
      off += 5 + len;
      if (type === FRAME_STATUS) {
        let obj;
        try {
          obj = JSON.parse(new TextDecoder().decode(body));
        } catch {
          obj = { event: "error", message: "bad status frame" };
        }
        this.onStatus(obj);
      } else if (type === FRAME_AUDIO && len >= 4) {
        this.onAudio(new Float32Array(body.buffer, 0, Math.floor(len / 4)));
      }
    }
    this.buf = merged.slice(off);
  }
}

/** Plain-words help for a status from the Mac helper. */
export function appTapMessage(s, target = "claude") {
  const who = target === "all" ? "the Mac" : target === "chrome" ? "Chrome" : "the Claude app";
  switch (s.event) {
    case "building":
      return "Preparing the Mac helper (first time only, about a minute)...";
    case "waiting":
      return `Waiting for ${who} to make sound - start Claude's voice (or press its read-aloud button) now.`;
    case "ready":
      return `Recording ${who} directly - let it read now.`;
    case "error":
      return s.message || "The Mac helper stopped.";
    default:
      return "";
  }
}
