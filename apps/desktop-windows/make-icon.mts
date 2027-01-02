// Wraps the web app's PNG icons in an .ico, which Windows needs for the program file.
import { readFileSync, writeFileSync } from 'node:fs';
const images = ['icons/32x32.png', 'icons/icon.png'].map(path => readFileSync(path));
const header = Buffer.alloc(6 + 16 * images.length); header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
let offset = header.length;
images.forEach((image, index) => { const at = 6 + 16 * index; header[at] = image.readUInt32BE(16) % 256; header[at + 1] = image.readUInt32BE(20) % 256; header.writeUInt16LE(1, at + 4); header.writeUInt16LE(32, at + 6); header.writeUInt32LE(image.length, at + 8); header.writeUInt32LE(offset, at + 12); offset += image.length; });
writeFileSync('icons/icon.ico', Buffer.concat([header, ...images]));
