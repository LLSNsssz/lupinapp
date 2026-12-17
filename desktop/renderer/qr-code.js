"use strict";
// Minimal QR code encoder: byte mode (UTF-8), error correction level M, versions 1-25.
// Follows ISO/IEC 18004; written for the reading-position card so no package is needed.
const QR_MAX_VERSION = 25;
// Index 0 is unused so the tables can be read by version number.
const QR_ECC_CODEWORDS_PER_BLOCK_M = [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28
];
const QR_ECC_BLOCKS_M = [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21
];
const QR_FORMAT_BITS_LEVEL_M = 0;
function qrGetBit(value, index) {
    return ((value >>> index) & 1) !== 0;
}
function qrRawDataModules(version) {
    let result = (16 * version + 128) * version + 64;
    if (version >= 2) {
        const alignCount = Math.floor(version / 7) + 2;
        result -= (25 * alignCount - 10) * alignCount - 55;
        if (version >= 7) {
            result -= 36;
        }
    }
    return result;
}
function qrDataCodewords(version) {
    return Math.floor(qrRawDataModules(version) / 8)
        - QR_ECC_CODEWORDS_PER_BLOCK_M[version] * QR_ECC_BLOCKS_M[version];
}
function qrAlignmentPositions(version) {
    if (version === 1) {
        return [];
    }
    const size = version * 4 + 17;
    const count = Math.floor(version / 7) + 2;
    const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
    const result = [6];
    for (let position = size - 7; result.length < count; position -= step) {
        result.splice(1, 0, position);
    }
    return result;
}
function qrMultiply(x, y) {
    let z = 0;
    for (let index = 7; index >= 0; index -= 1) {
        z = (z << 1) ^ ((z >>> 7) * 0x11d);
        z ^= ((y >>> index) & 1) * x;
    }
    return z & 0xff;
}
function qrReedSolomonDivisor(degree) {
    const result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let index = 0; index < degree; index += 1) {
        for (let cursor = 0; cursor < result.length; cursor += 1) {
            result[cursor] = qrMultiply(result[cursor], root);
            if (cursor + 1 < result.length) {
                result[cursor] ^= result[cursor + 1];
            }
        }
        root = qrMultiply(root, 0x02);
    }
    return result;
}
function qrReedSolomonRemainder(data, divisor) {
    const result = new Array(divisor.length).fill(0);
    for (const byte of data) {
        const factor = byte ^ (result.shift() ?? 0);
        result.push(0);
        divisor.forEach((coefficient, index) => {
            result[index] ^= qrMultiply(coefficient, factor);
        });
    }
    return result;
}
function qrEncodeCodewords(bytes, version) {
    const bits = [];
    const append = (value, length) => {
        for (let index = length - 1; index >= 0; index -= 1) {
            bits.push((value >>> index) & 1);
        }
    };
    append(0b0100, 4);
    append(bytes.length, version <= 9 ? 8 : 16);
    bytes.forEach((byte) => append(byte, 8));
    const capacityBits = qrDataCodewords(version) * 8;
    append(0, Math.min(4, capacityBits - bits.length));
    append(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) {
        append(pad, 8);
    }
    const data = [];
    for (let index = 0; index < bits.length; index += 8) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit += 1) {
            byte = (byte << 1) | bits[index + bit];
        }
        data.push(byte);
    }
    return data;
}
function qrAddErrorCorrection(data, version) {
    const blockCount = QR_ECC_BLOCKS_M[version];
    const eccLength = QR_ECC_CODEWORDS_PER_BLOCK_M[version];
    const rawCodewords = Math.floor(qrRawDataModules(version) / 8);
    const shortBlockCount = blockCount - (rawCodewords % blockCount);
    const shortBlockLength = Math.floor(rawCodewords / blockCount);
    const divisor = qrReedSolomonDivisor(eccLength);
    const blocks = [];
    for (let index = 0, offset = 0; index < blockCount; index += 1) {
        const length = shortBlockLength - eccLength + (index < shortBlockCount ? 0 : 1);
        const block = data.slice(offset, offset + length);
        offset += length;
        const ecc = qrReedSolomonRemainder(block, divisor);
        if (index < shortBlockCount) {
            block.push(0);
        }
        blocks.push(block.concat(ecc));
    }
    const result = [];
    for (let column = 0; column < blocks[0].length; column += 1) {
        blocks.forEach((block, index) => {
            // Short blocks carry a placeholder in the last data column; skip it.
            if (column !== shortBlockLength - eccLength || index >= shortBlockCount) {
                result.push(block[column]);
            }
        });
    }
    return result;
}
class QrBuilder {
    version;
    size;
    modules;
    isFunction;
    constructor(version) {
        this.version = version;
        this.size = version * 4 + 17;
        this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
        this.isFunction = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
    }
    setFunction(x, y, dark) {
        this.modules[y][x] = dark;
        this.isFunction[y][x] = true;
    }
    drawFunctionPatterns() {
        for (let index = 0; index < this.size; index += 1) {
            this.setFunction(6, index, index % 2 === 0);
            this.setFunction(index, 6, index % 2 === 0);
        }
        this.drawFinder(3, 3);
        this.drawFinder(this.size - 4, 3);
        this.drawFinder(3, this.size - 4);
        const positions = qrAlignmentPositions(this.version);
        const last = positions.length - 1;
        positions.forEach((y, row) => {
            positions.forEach((x, column) => {
                const overlapsFinder = (row === 0 && column === 0) || (row === 0 && column === last) || (row === last && column === 0);
                if (!overlapsFinder) {
                    this.drawAlignment(x, y);
                }
            });
        });
        this.drawFormatBits(0);
        this.drawVersion();
    }
    drawFinder(x, y) {
        for (let dy = -4; dy <= 4; dy += 1) {
            for (let dx = -4; dx <= 4; dx += 1) {
                const distance = Math.max(Math.abs(dx), Math.abs(dy));
                const xx = x + dx;
                const yy = y + dy;
                if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
                    this.setFunction(xx, yy, distance !== 2 && distance !== 4);
                }
            }
        }
    }
    drawAlignment(x, y) {
        for (let dy = -2; dy <= 2; dy += 1) {
            for (let dx = -2; dx <= 2; dx += 1) {
                this.setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
            }
        }
    }
    drawFormatBits(mask) {
        const data = (QR_FORMAT_BITS_LEVEL_M << 3) | mask;
        let remainder = data;
        for (let index = 0; index < 10; index += 1) {
            remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
        }
        const bits = ((data << 10) | remainder) ^ 0x5412;
        for (let index = 0; index <= 5; index += 1) {
            this.setFunction(8, index, qrGetBit(bits, index));
        }
        this.setFunction(8, 7, qrGetBit(bits, 6));
        this.setFunction(8, 8, qrGetBit(bits, 7));
        this.setFunction(7, 8, qrGetBit(bits, 8));
        for (let index = 9; index < 15; index += 1) {
            this.setFunction(14 - index, 8, qrGetBit(bits, index));
        }
        for (let index = 0; index < 8; index += 1) {
            this.setFunction(this.size - 1 - index, 8, qrGetBit(bits, index));
        }
        for (let index = 8; index < 15; index += 1) {
            this.setFunction(8, this.size - 15 + index, qrGetBit(bits, index));
        }
        this.setFunction(8, this.size - 8, true);
    }
    drawVersion() {
        if (this.version < 7) {
            return;
        }
        let remainder = this.version;
        for (let index = 0; index < 12; index += 1) {
            remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
        }
        const bits = (this.version << 12) | remainder;
        for (let index = 0; index < 18; index += 1) {
            const dark = qrGetBit(bits, index);
            const a = this.size - 11 + (index % 3);
            const b = Math.floor(index / 3);
            this.setFunction(a, b, dark);
            this.setFunction(b, a, dark);
        }
    }
    drawCodewords(codewords) {
        let bitIndex = 0;
        for (let right = this.size - 1; right >= 1; right -= 2) {
            if (right === 6) {
                right = 5;
            }
            for (let vertical = 0; vertical < this.size; vertical += 1) {
                for (let offset = 0; offset < 2; offset += 1) {
                    const x = right - offset;
                    const upward = ((right + 1) & 2) === 0;
                    const y = upward ? this.size - 1 - vertical : vertical;
                    if (!this.isFunction[y][x] && bitIndex < codewords.length * 8) {
                        this.modules[y][x] = qrGetBit(codewords[bitIndex >>> 3], 7 - (bitIndex & 7));
                        bitIndex += 1;
                    }
                }
            }
        }
    }
    applyMask(mask) {
        for (let y = 0; y < this.size; y += 1) {
            for (let x = 0; x < this.size; x += 1) {
                if (this.isFunction[y][x]) {
                    continue;
                }
                let invert;
                switch (mask) {
                    case 0:
                        invert = (x + y) % 2 === 0;
                        break;
                    case 1:
                        invert = y % 2 === 0;
                        break;
                    case 2:
                        invert = x % 3 === 0;
                        break;
                    case 3:
                        invert = (x + y) % 3 === 0;
                        break;
                    case 4:
                        invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
                        break;
                    case 5:
                        invert = ((x * y) % 2) + ((x * y) % 3) === 0;
                        break;
                    case 6:
                        invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
                        break;
                    default:
                        invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
                        break;
                }
                if (invert) {
                    this.modules[y][x] = !this.modules[y][x];
                }
            }
        }
    }
    // Standard penalty rules: long runs, 2x2 blocks, finder look-alikes and dark/light balance.
    penalty() {
        const size = this.size;
        const at = (x, y) => this.modules[y][x];
        let score = 0;
        for (let line = 0; line < size; line += 1) {
            for (const horizontal of [true, false]) {
                let runColor = false;
                let runLength = 0;
                for (let cursor = 0; cursor < size; cursor += 1) {
                    const dark = horizontal ? at(cursor, line) : at(line, cursor);
                    if (cursor > 0 && dark === runColor) {
                        runLength += 1;
                        if (runLength === 5) {
                            score += 3;
                        }
                        else if (runLength > 5) {
                            score += 1;
                        }
                    }
                    else {
                        runColor = dark;
                        runLength = 1;
                    }
                }
            }
        }
        for (let y = 0; y < size - 1; y += 1) {
            for (let x = 0; x < size - 1; x += 1) {
                const color = at(x, y);
                if (color === at(x + 1, y) && color === at(x, y + 1) && color === at(x + 1, y + 1)) {
                    score += 3;
                }
            }
        }
        const patterns = [
            [true, false, true, true, true, false, true, false, false, false, false],
            [false, false, false, false, true, false, true, true, true, false, true]
        ];
        for (let line = 0; line < size; line += 1) {
            for (let start = 0; start + 11 <= size; start += 1) {
                for (const pattern of patterns) {
                    if (pattern.every((dark, index) => at(start + index, line) === dark)) {
                        score += 40;
                    }
                    if (pattern.every((dark, index) => at(line, start + index) === dark)) {
                        score += 40;
                    }
                }
            }
        }
        let darkCount = 0;
        this.modules.forEach((row) => row.forEach((dark) => {
            darkCount += dark ? 1 : 0;
        }));
        const total = size * size;
        const deviation = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
        score += Math.max(0, deviation) * 10;
        return score;
    }
}
function encodeQrMatrix(text) {
    const bytes = new TextEncoder().encode(text);
    let version = 1;
    for (; version <= QR_MAX_VERSION; version += 1) {
        const headerBits = 4 + (version <= 9 ? 8 : 16);
        if (headerBits + bytes.length * 8 <= qrDataCodewords(version) * 8) {
            break;
        }
    }
    if (version > QR_MAX_VERSION) {
        return null;
    }
    const codewords = qrAddErrorCorrection(qrEncodeCodewords(bytes, version), version);
    let best = null;
    let bestPenalty = Number.POSITIVE_INFINITY;
    for (let mask = 0; mask < 8; mask += 1) {
        const builder = new QrBuilder(version);
        builder.drawFunctionPatterns();
        builder.drawCodewords(codewords);
        builder.applyMask(mask);
        builder.drawFormatBits(mask);
        const penalty = builder.penalty();
        if (penalty < bestPenalty) {
            best = builder;
            bestPenalty = penalty;
        }
    }
    return best ? best.modules : null;
}
function drawQrToCanvas(canvas, matrix, moduleSize) {
    const quietZone = 4;
    const size = matrix.length + quietZone * 2;
    canvas.width = size * moduleSize;
    canvas.height = size * moduleSize;
    const context = canvas.getContext("2d");
    if (!context) {
        return;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#000000";
    matrix.forEach((row, y) => {
        row.forEach((dark, x) => {
            if (dark) {
                context.fillRect((x + quietZone) * moduleSize, (y + quietZone) * moduleSize, moduleSize, moduleSize);
            }
        });
    });
}
