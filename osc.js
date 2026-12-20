'use strict';
// Minimal OSC 1.0 message codec (int32, float32, string, blob), all the XR18 uses.

function padString(s) {
  const raw = Buffer.from(s, 'utf8');
  // At least one NUL terminator, then pad to a multiple of 4 bytes.
  const out = Buffer.alloc((raw.length & ~3) + 4);
  raw.copy(out);
  return out;
}

/** encode('/lr/mix/fader', 'f', 0.75) to set a value, encode('/lr/mix/fader') to query it. */
function encode(address, type, value) {
  if (type === undefined) return padString(address);
  let arg;
  if (type === 's') {
    arg = padString(String(value));
  } else {
    arg = Buffer.alloc(4);
    if (type === 'f') arg.writeFloatBE(value);
    else if (type === 'i') arg.writeInt32BE(value);
    else throw new Error(`Unsupported OSC type: ${type}`);
  }
  return Buffer.concat([padString(address), padString(`,${type}`), arg]);
}

/** Returns { address, args }, or null if the packet is malformed or is not a message. */
function decode(buf) {
  let pos = 0;
  const readString = () => {
    const end = buf.indexOf(0, pos);
    if (end < 0) throw new Error('Unterminated string');
    const s = buf.toString('utf8', pos, end);
    pos = (end & ~3) + 4;
    return s;
  };
  try {
    const address = readString();
    if (!address.startsWith('/')) return null;
    const args = [];
    if (pos >= buf.length) return { address, args };
    const tags = readString();
    if (!tags.startsWith(',')) return null;
    for (const tag of tags.slice(1)) {
      if (tag === 'f') { args.push(buf.readFloatBE(pos)); pos += 4; }
      else if (tag === 'i') { args.push(buf.readInt32BE(pos)); pos += 4; }
      else if (tag === 's') args.push(readString());
      else if (tag === 'b') {
        const len = buf.readInt32BE(pos);
        args.push(buf.subarray(pos + 4, pos + 4 + len));
        pos += 4 + ((len + 3) & ~3);
      } else return null;
    }
    return { address, args };
  } catch {
    return null;
  }
}

module.exports = { encode, decode };
