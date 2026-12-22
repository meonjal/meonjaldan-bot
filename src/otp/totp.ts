import { createHmac } from 'node:crypto';

/**
 * Google 2단계 인증(인증 앱)과 같은 TOTP 코드를 만든다. 의존성 없이 node:crypto만 쓴다.
 *   - RFC 4226 (HOTP), RFC 6238 (TOTP): HMAC-SHA1, 30초, 6자리
 *   - 비밀키는 base32 (RFC 4648). Google이 보여 주는 "abcd efgh ..." 형태도 받는다.
 *
 * 비밀키와 코드는 절대 로그·오류 메시지에 넣지 않는다.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 공백·하이픈을 지우고 대문자로 바꾼 뒤 끝의 '=' 채움 문자를 뗀다. */
export function normalizeBase32(input: string): string {
  return input.replace(/[\s-]/g, '').toUpperCase().replace(/=+$/, '');
}

/** base32 문자열을 바이트로 바꾼다. 형식이 틀리면 (입력값을 담지 않은) 오류를 던진다. */
export function base32Decode(input: string): Buffer {
  const s = normalizeBase32(input);
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('base32 형식이 아닙니다 (A~Z, 2~7만 쓸 수 있어요)');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

export interface TotpOptions {
  /** 기본 30초 */
  step?: number;
  /** 기본 6자리 */
  digits?: number;
  /** 기본 sha1 (Google) */
  algorithm?: TotpAlgorithm;
}

/** RFC 4226 HOTP */
export function hotp(key: Buffer, counter: number, digits = 6, algorithm: TotpAlgorithm = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** RFC 6238 TOTP. timeMs는 밀리초 Unix 시각. */
export function totp(key: Buffer, timeMs: number, opts: TotpOptions = {}): string {
  const step = opts.step ?? 30;
  return hotp(key, Math.floor(timeMs / 1000 / step), opts.digits ?? 6, opts.algorithm ?? 'sha1');
}

export interface TotpNow {
  code: string;
  /** 지금 코드가 바뀌기까지 남은 초 (1~step) */
  remaining: number;
  /** 다음 구간의 코드 */
  next: string;
}

/** 지금 코드, 남은 시간, 다음 코드 */
export function totpNow(key: Buffer, timeMs: number, opts: TotpOptions = {}): TotpNow {
  const step = opts.step ?? 30;
  const seconds = Math.floor(timeMs / 1000);
  return {
    code: totp(key, timeMs, opts),
    remaining: step - (seconds % step),
    next: totp(key, timeMs + step * 1000, opts),
  };
}
