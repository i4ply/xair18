'use strict';
// Pretend XR18 for trying the deck at home:
//   terminal 1: npm run mock
//   terminal 2 (PowerShell): $env:XR18_IP='127.0.0.1'; npm start
// Like the real mixer, it tells OTHER /xremote clients about a change, not the sender.
const dgram = require('dgram');
const osc = require('./osc');

const state = new Map();
const put = (address, type, value) => state.set(address, { type, value });
function putEq(base, bands) {
  put(`${base}/eq/on`, 'i', 1);
  bands.forEach(([type, f], i) => {
    put(`${base}/eq/${i + 1}/type`, 'i', type);
    put(`${base}/eq/${i + 1}/f`, 'f', f);
    put(`${base}/eq/${i + 1}/g`, 'f', 0.5);
    put(`${base}/eq/${i + 1}/q`, 'f', 0.4648);
  });
}
const EQ4 = [[2, 0.265], [2, 0.465], [2, 0.665], [4, 0.9]];
const EQ6 = [[1, 0.2], [2, 0.3], [2, 0.465], [2, 0.665], [2, 0.8], [4, 0.9]];
for (const base of ['/lr', ...[1, 2, 3, 4, 5, 6].map((b) => `/bus/${b}`)]) { putEq(base, EQ6); put(`${base}/eq/mode`, 'i', 0); }
put('/lr/mix/fader', 'f', 0.75);
put('/lr/mix/on', 'i', 1);
for (let b = 1; b <= 6; b++) { put(`/bus/${b}/mix/fader`, 'f', 0.65); put(`/bus/${b}/mix/on`, 'i', 1); put(`/bus/${b}/config/name`, 's', ['', 'Vox 1 Mon', 'Vox 2 Mon', 'Vox 3 Mon', 'Vox 4 Mon', 'Drum Mon', 'Sub'][b]); }
for (let r = 1; r <= 4; r++) { put(`/rtn/${r}/mix/on`, 'i', 1); put(`/rtn/${r}/mix/fader`, 'f', 0.75); put(`/fx/${r}/type`, 'i', 0); }
for (let c = 1; c <= 16; c++) {
  const ch = String(c).padStart(2, '0');
  put(`/ch/${ch}/config/name`, 's', ['', 'Kick', 'Tom 1', 'Tom 2', 'Flr Tom', 'Snare', 'Vox 1', 'Vox 2', 'Vox 3', 'Vox 4', 'Lead Gtr', 'Rhy Gtr', 'Bass'][c] || '');
  put(`/ch/${ch}/mix/fader`, 'f', 0.7);
  put(`/ch/${ch}/mix/on`, 'i', 1);
  putEq(`/ch/${ch}`, EQ4);
  put(`/ch/${ch}/preamp/hpon`, 'i', 0);
  put(`/ch/${ch}/preamp/hpf`, 'f', 0);
  for (let b = 1; b <= 10; b++) put(`/ch/${ch}/mix/${String(b).padStart(2, '0')}/level`, 'f', 0);
}

put('/rtn/aux/config/name', 's', '');
put('/rtn/aux/mix/on', 'i', 1);
put('/rtn/aux/mix/fader', 'f', 0);
put('/-stat/rta/source', 'i', 0);

// Fake meters: a sloping spectrum with a ring near 2.5 kHz, and channel 1 clipping now and then.
const meterSubs = new Map(); // "ip:port meter" -> { port, address, meter, expires }
function meterPacket(meter) {
  const n = meter === '/meters/4' ? 100 : 40;
  const blob = Buffer.alloc(4 + n * 2);
  blob.writeInt32LE(n, 0);
  for (let i = 0; i < n; i++) {
    let db = -14 - (i * 7) % 30 - Math.random() * 12;
    if (meter === '/meters/4') db = -35 - i * 0.3 - Math.random() * 8 + (i === 70 ? 35 : 0);
    else if (i === 0 && Date.now() % 4000 < 200) db = -0.5;
    blob.writeInt16LE(Math.round(db * 256), 4 + i * 2);
  }
  const len = Buffer.alloc(4);
  len.writeInt32BE(blob.length);
  return Buffer.concat([osc.encode(meter), osc.encode(',b'), len, blob]);
}
setInterval(() => {
  for (const [key, m] of meterSubs) {
    if (m.expires < Date.now()) meterSubs.delete(key);
    else sock.send(meterPacket(m.meter), m.port, m.address);
  }
}, 50);

const clients = new Map(); // "ip:port" -> { port, address, expires }
const sock = dgram.createSocket('udp4');
sock.on('message', (buf, from) => {
  const msg = osc.decode(buf);
  if (!msg) return;
  const key = `${from.address}:${from.port}`;
  if (msg.address === '/xremote') {
    clients.set(key, { ...from, expires: Date.now() + 10000 });
    return;
  }
  if (msg.address === '/meters') {
    const [meter] = msg.args;
    meterSubs.set(`${key} ${meter}`, { port: from.port, address: from.address, meter, expires: Date.now() + 10000 });
    return;
  }
  const entry = state.get(msg.address);
  if (!msg.args.length) {
    if (entry) sock.send(osc.encode(msg.address, entry.type, entry.value), from.port, from.address);
    return;
  }
  const value = msg.args[0];
  const type = entry ? entry.type : typeof value === 'string' ? 's' : 'f';
  // The real mixer stores faders in 1024 steps and mix send levels in 161.
  const top = /\/mix\/\d\d\/level$/.test(msg.address) ? 160 : 1023;
  put(msg.address, type, type === 'f' ? Math.round(value * top) / top : value);
  console.log('SET', msg.address, value);
  for (const [k, c] of clients) {
    if (c.expires < Date.now()) clients.delete(k);
    else if (k !== key) sock.send(buf, c.port, c.address);
  }
});
sock.on('error', (err) => { if (err.code !== 'ECONNRESET') throw err; });
const port = Number(process.env.XR18_PORT) || 10024;
sock.bind(port, () => console.log(`Mock XR18 listening on UDP ${port}`));
