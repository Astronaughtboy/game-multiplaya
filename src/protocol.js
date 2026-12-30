// Shared by the game and the relay: message kinds with their size and rate limits.
// Frame: [dest or source seat : u8][kind : u8][payload]. The relay replaces dest with the sender's seat.
export const ALL = 255, HOST = 254, VERSION = 5, MAX_SEATS = 10;
export const K = { POSE: 1, SNAP: 2, JSON: 3, FIRE: 4, VEH: 5 };
/** bytes: largest payload; rate: messages a second a client may send; host: only the host may send it */
export const LIMITS = { 1: { bytes: 24, rate: 40 }, 2: { bytes: 700, rate: 30, host: true }, 3: { bytes: 24000, rate: 90 }, 4: { bytes: 32, rate: 420 }, 5: { bytes: 260, rate: 40 } };
export const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const makeCode = (rnd = Math.random) => Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(rnd() * CODE_CHARS.length)]).join('');
export const validCode = (c) => typeof c === 'string' && /^[A-HJKMNP-Z2-9]{6}$/.test(c);
