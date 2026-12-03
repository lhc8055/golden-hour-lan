// 极简 ZIP 写入器：只做我们需要的事 —— 存储路径、deflate 压缩、CRC32，
// 并且**强制打开 UTF-8 文件名标志（bit 11）**。
// 为什么不用系统的 zip 命令：Info-ZIP 默认不给中文名打这个标志，
// Windows 资源管理器会按 GBK 解读，解压出乱码名字，甚至报「文件损坏」。
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { join, relative, sep } from "node:path";
import { readdirSync } from "node:fs";

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function dosTime(date) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() / 2) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}

function walk(dir, base, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(base, abs).split(sep).join("/");
    if (entry.isDirectory()) {
      out.push({ name: rel + "/", dir: true, abs });
      walk(abs, base, out);
    } else {
      out.push({ name: rel, dir: false, abs });
    }
  }
  return out;
}

/**
 * @param {string} sourceDir 要打包的目录（目录本身会成为 zip 里的根文件夹）
 * @param {string} zipPath   输出路径
 * @param {{rootName?: string, level?: number}} options
 */
export function zipDirectory(sourceDir, zipPath, { rootName = "", level = 6 } = {}) {
  const entries = walk(sourceDir, sourceDir);
  const chunks = [];
  const central = [];
  let offset = 0;
  const { time, day } = dosTime(new Date());

  const push = (buf) => { chunks.push(buf); offset += buf.length; };

  for (const entry of entries) {
    const name = (rootName ? `${rootName}/${entry.name}` : entry.name);
    const nameBuf = Buffer.from(name, "utf8");
    const fileHeaderOffset = offset;

    if (entry.dir) {
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(0x0800, 6);     // ← UTF-8 文件名
      header.writeUInt16LE(0, 8);          // 不压缩
      header.writeUInt16LE(time, 10);
      header.writeUInt16LE(day, 12);
      header.writeUInt32LE(0, 14);
      header.writeUInt32LE(0, 18);
      header.writeUInt32LE(0, 22);
      header.writeUInt16LE(nameBuf.length, 26);
      header.writeUInt16LE(0, 28);
      push(Buffer.concat([header, nameBuf]));
      central.push({ name: nameBuf, crc: 0, csize: 0, usize: 0, offset: fileHeaderOffset, dir: true, time, day });
      continue;
    }

    const raw = readFileSync(entry.abs);
    const crc = crc32(raw);
    let data = raw;
    let method = 0;
    if (raw.length > 64) {
      const packed = deflateRawSync(raw, { level });
      if (packed.length < raw.length) { data = packed; method = 8; }
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    push(Buffer.concat([header, nameBuf, data]));
    central.push({ name: nameBuf, crc, csize: data.length, usize: raw.length, offset: fileHeaderOffset, dir: false, time, day, method });
  }

  const centralStart = offset;
  for (const item of central) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x031e, 4);       // made by unix
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(item.dir ? 0 : item.method || 0, 10);
    header.writeUInt16LE(item.time, 12);
    header.writeUInt16LE(item.day, 14);
    header.writeUInt32LE(item.crc, 16);
    header.writeUInt32LE(item.csize, 20);
    header.writeUInt32LE(item.usize, 24);
    header.writeUInt16LE(item.name.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(item.dir ? 0x10 : 0o644 << 16, 38);
    header.writeUInt32LE(item.offset, 42);
    chunks.push(Buffer.concat([header, item.name]));
    offset += header.length + item.name.length;
  }

  const centralSize = offset - centralStart;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);
  chunks.push(eocd);

  const out = Buffer.concat(chunks);
  writeFileSync(zipPath, out);
  return { files: central.length, bytes: out.length, source: sourceDir };
}
