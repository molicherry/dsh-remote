/** 访问密码：scrypt 哈希/校验与免密密钥生成（宿主侧，纯函数）。 */
import { randomBytes, scrypt as scryptCallback, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);

/** scrypt 参数（约 16 MiB / 每次校验几十毫秒）。 */
export const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

/** 免密密钥的合法形状。 */
export const ACCESS_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** 把派生结果打成可落盘的记录（salt 随机、参数一起存，换参数也能验旧值）。 */
function recordOf(salt, derived) {
  return {
    algo: "scrypt",
    salt: salt.toString("base64"),
    hash: Buffer.from(derived).toString("base64"),
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    keylen: SCRYPT.keylen,
  };
}

/**
 * 把明文密码变成 scrypt 记录（异步，UI 保存路径用）。
 * @param password - 明文。
 * @returns 可落盘的记录。
 */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(Buffer.from(password, "utf8"), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  return recordOf(salt, derived);
}

/**
 * 同步版本：只给「装载时把配置文件里的明文迁移成哈希」用。
 * 阻塞约几十毫秒换掉启动期竞态：密码一就位，紧接着的首次监听判断就能看见它。
 * @param password - 明文。
 * @returns 可落盘的记录。
 */
export function hashPasswordSync(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(Buffer.from(password, "utf8"), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  return recordOf(salt, derived);
}

/**
 * 校验明文密码。参数非法或格式不认识时返回 false（不抛）。
 * @param password - 明文。
 * @param record - hashPassword 产出的记录。
 * @returns 是否匹配。
 */
export async function verifyPassword(password, record) {
  if (record === undefined || record === null || record.algo !== "scrypt") return false;
  try {
    const salt = Buffer.from(String(record.salt), "base64");
    const expected = Buffer.from(String(record.hash), "base64");
    const keylen = Number(record.keylen) || expected.byteLength;
    const derived = Buffer.from(
      await scrypt(Buffer.from(password, "utf8"), salt, keylen, {
        N: Number(record.N) || SCRYPT.N,
        r: Number(record.r) || SCRYPT.r,
        p: Number(record.p) || SCRYPT.p,
        maxmem: SCRYPT.maxmem,
      }),
    );
    if (derived.byteLength !== expected.byteLength) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** 生成一枚免密访问密钥。 */
export function generateAccessKey() {
  return randomBytes(18).toString("base64url");
}
