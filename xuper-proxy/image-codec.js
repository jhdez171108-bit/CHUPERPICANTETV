/**
 * Códecs de imagen mínimos para las miniaturas de pósters del portal.
 *
 * El portal entrega los pósters como PNG de 1920×1080 de 2–5 MiB que la UI
 * pinta en tarjetas de ~240×360. Este módulo decodifica el PNG, recorta y
 * reduce con filtro de área (box) y codifica un JPEG base 4:2:0 de ~30 KiB.
 * Si la fuente ya es un JPEG se devuelve tal cual (sin recodificar).
 *
 * Sin dependencias externas: zlib de Node para inflar el PNG y un codificador
 * JPEG base (Annex K de libjpeg) en JavaScript puro. Solo se usan formatos
 * PNG estándar sin entrelazar de 8 bits; cualquier PNG no soportado se deja
 * pasar sin tocar para no perder la imagen.
 */
'use strict';

var zlib = require('zlib');

var PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
var JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

var MAX_SOURCE_SIDE = 8192;
var MAX_RAW_BYTES = 64 * 1024 * 1024;

function sniffFormat(buffer) {
    if (!buffer || buffer.length < 4) return '';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
    if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer.length >= 12 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'webp';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'gif';
    return '';
}

function contentTypeFor(format) {
    if (format === 'jpeg') return 'image/jpeg';
    if (format === 'png') return 'image/png';
    if (format === 'webp') return 'image/webp';
    if (format === 'gif') return 'image/gif';
    return 'application/octet-stream';
}

function isPngSignature(buffer) {
    if (!buffer || buffer.length < 8) return false;
    for (var i = 0; i < 8; i++) {
        if (buffer[i] !== PNG_SIGNATURE[i]) return false;
    }
    return true;
}

/* -----------------------------------------------------------------------
 * PNG: lectura de bloques y decodificación a RGBA (8 bits, sin entrelazar)
 * --------------------------------------------------------------------- */

function readPngInfo(buffer) {
    if (!isPngSignature(buffer)) throw new Error('png_firma');
    var pos = 8;
    var info = null;
    while (pos + 12 <= buffer.length) {
        var length = buffer.readUInt32BE(pos);
        var type = buffer.toString('latin1', pos + 4, pos + 8);
        var dataStart = pos + 8;
        var dataEnd = dataStart + length;
        if (length > buffer.length || dataEnd + 4 > buffer.length) throw new Error('png_bloque');
        if (type === 'IHDR') {
            if (length < 13) throw new Error('png_ihdr');
            info = {
                width: buffer.readUInt32BE(dataStart),
                height: buffer.readUInt32BE(dataStart + 4),
                bitDepth: buffer[dataStart + 8],
                colorType: buffer[dataStart + 9],
                compression: buffer[dataStart + 10],
                filter: buffer[dataStart + 11],
                interlace: buffer[dataStart + 12]
            };
            break;
        }
        if (type === 'IEND') break;
        pos = dataEnd + 4;
    }
    if (!info) throw new Error('png_sin_ihdr');
    return info;
}

function pngChannels(colorType) {
    if (colorType === 0) return 1;
    if (colorType === 2) return 3;
    if (colorType === 3) return 1;
    if (colorType === 4) return 2;
    if (colorType === 6) return 4;
    return 0;
}

function decodePng(buffer) {
    if (!isPngSignature(buffer)) throw new Error('png_firma');
    var pos = 8;
    var info = null;
    var palette = null;
    var trns = null;
    var idat = [];
    while (pos + 12 <= buffer.length) {
        var length = buffer.readUInt32BE(pos);
        var type = buffer.toString('latin1', pos + 4, pos + 8);
        var dataStart = pos + 8;
        var dataEnd = dataStart + length;
        if (length > buffer.length || dataEnd + 4 > buffer.length) throw new Error('png_bloque');
        if (type === 'IHDR') {
            if (length < 13) throw new Error('png_ihdr');
            info = {
                width: buffer.readUInt32BE(dataStart),
                height: buffer.readUInt32BE(dataStart + 4),
                bitDepth: buffer[dataStart + 8],
                colorType: buffer[dataStart + 9],
                compression: buffer[dataStart + 10],
                filter: buffer[dataStart + 11],
                interlace: buffer[dataStart + 12]
            };
        } else if (type === 'PLTE') {
            palette = buffer.slice(dataStart, dataEnd);
        } else if (type === 'tRNS') {
            trns = buffer.slice(dataStart, dataEnd);
        } else if (type === 'IDAT') {
            idat.push(buffer.slice(dataStart, dataEnd));
        } else if (type === 'IEND') {
            break;
        }
        pos = dataEnd + 4;
    }
    if (!info) throw new Error('png_sin_ihdr');
    if (!idat.length) throw new Error('png_sin_datos');
    if (info.width < 1 || info.height < 1 ||
        info.width > MAX_SOURCE_SIDE || info.height > MAX_SOURCE_SIDE) {
        throw new Error('png_dimensiones');
    }
    if (info.bitDepth !== 8) throw new Error('png_profundidad');
    if (info.compression !== 0 || info.filter !== 0 || info.interlace !== 0) {
        throw new Error('png_formato');
    }
    var channels = pngChannels(info.colorType);
    if (!channels) throw new Error('png_tipo_color');
    if (info.colorType === 3 && !palette) throw new Error('png_paleta');

    var width = info.width;
    var height = info.height;
    var stride = width * channels;
    var expected = height * (stride + 1);
    if (expected > MAX_RAW_BYTES) throw new Error('png_tamano');
    var compressed = idat.length === 1 ? idat[0] : Buffer.concat(idat);
    var raw;
    try {
        raw = zlib.inflateSync(compressed, { maxOutputLength: expected + 65536 });
    } catch (e) {
        throw new Error('png_inflate');
    }
    if (raw.length < expected) throw new Error('png_truncado');

    // Desfiltrado PNG (tipos 0..4) sobre las líneas ya infladas.
    var indexed = new Uint8Array(height * stride);
    var bpp = channels;
    for (var y = 0; y < height; y++) {
        var rawRow = y * (stride + 1);
        var ft = raw[rawRow];
        var outRow = y * stride;
        var prevRow = outRow - stride;
        for (var x = 0; x < stride; x++) {
            var value = raw[rawRow + 1 + x];
            var a = x >= bpp ? indexed[outRow + x - bpp] : 0;
            var b = y > 0 ? indexed[prevRow + x] : 0;
            var c = (x >= bpp && y > 0) ? indexed[prevRow + x - bpp] : 0;
            if (ft === 1) value += a;
            else if (ft === 2) value += b;
            else if (ft === 3) value += (a + b) >> 1;
            else if (ft === 4) value += paeth(a, b, c);
            else if (ft !== 0) throw new Error('png_filtro');
            indexed[outRow + x] = value & 0xff;
        }
    }

    // Conversión a RGBA. Los pósters suelen ser RGBA opacos, pero se soportan
    // gris, RGB, paleta y canales alfa con tRNS.
    var pixels = width * height;
    var rgba = new Uint8Array(pixels * 4);
    var i, j, p, r, g, bl, alpha;
    if (info.colorType === 6) {
        rgba.set(indexed);
    } else if (info.colorType === 2) {
        for (i = 0, j = 0, p = 0; i < pixels; i++, j += 3, p += 4) {
            r = indexed[j];
            g = indexed[j + 1];
            bl = indexed[j + 2];
            rgba[p] = r;
            rgba[p + 1] = g;
            rgba[p + 2] = bl;
            alpha = 255;
            if (trns && trns.length >= 6 &&
                r === trns[1] && g === trns[3] && bl === trns[5] &&
                trns[0] === 0 && trns[2] === 0 && trns[4] === 0) {
                alpha = 0;
            }
            rgba[p + 3] = alpha;
        }
    } else if (info.colorType === 0) {
        var keyGray = trns && trns.length >= 2 && trns[0] === 0 ? trns[1] : -1;
        for (i = 0, p = 0; i < pixels; i++, p += 4) {
            r = indexed[i];
            rgba[p] = r;
            rgba[p + 1] = r;
            rgba[p + 2] = r;
            rgba[p + 3] = (r === keyGray) ? 0 : 255;
        }
    } else if (info.colorType === 4) {
        for (i = 0, j = 0, p = 0; i < pixels; i++, j += 2, p += 4) {
            r = indexed[j];
            rgba[p] = r;
            rgba[p + 1] = r;
            rgba[p + 2] = r;
            rgba[p + 3] = indexed[j + 1];
        }
    } else if (info.colorType === 3) {
        var colors = palette.length / 3;
        for (i = 0, p = 0; i < pixels; i++, p += 4) {
            var idx = indexed[i];
            if (idx < colors) {
                rgba[p] = palette[idx * 3];
                rgba[p + 1] = palette[idx * 3 + 1];
                rgba[p + 2] = palette[idx * 3 + 2];
            }
            rgba[p + 3] = trns && idx < trns.length ? trns[idx] : 255;
        }
    }
    return { width: width, height: height, data: rgba };
}

function paeth(a, b, c) {
    var p = a + b - c;
    var pa = Math.abs(p - a);
    var pb = Math.abs(p - b);
    var pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

/* -----------------------------------------------------------------------
 * Redimensionado: recorte central «cover» + filtro de área separable
 * --------------------------------------------------------------------- */

function axisWeights(start, span, dstSize, srcSize) {
    var scale = span / dstSize;
    var table = new Array(dstSize);
    for (var d = 0; d < dstSize; d++) {
        var a = start + d * scale;
        var b = a + scale;
        var i0 = Math.floor(a);
        var i1 = Math.ceil(b) - 1;
        if (i0 < 0) i0 = 0;
        if (i1 > srcSize - 1) i1 = srcSize - 1;
        if (i1 < i0) i1 = i0;
        var entries = [];
        var sum = 0;
        for (var i = i0; i <= i1; i++) {
            var lo = a > i ? a : i;
            var hi = b < i + 1 ? b : i + 1;
            var w = hi - lo;
            if (w <= 0) continue;
            entries.push(i, w);
            sum += w;
        }
        if (!entries.length) {
            var nearest = Math.floor((a + b) / 2);
            if (nearest < 0) nearest = 0;
            if (nearest > srcSize - 1) nearest = srcSize - 1;
            entries = [nearest, 1];
            sum = 1;
        }
        table[d] = { entries: entries, sum: sum };
    }
    return table;
}

function computeCoverCrop(srcWidth, srcHeight, dstWidth, dstHeight) {
    var srcRatio = srcWidth / srcHeight;
    var dstRatio = dstWidth / dstHeight;
    if (srcRatio > dstRatio) {
        var cropWidth = srcHeight * dstRatio;
        return { x: (srcWidth - cropWidth) / 2, y: 0, width: cropWidth, height: srcHeight };
    }
    var cropHeight = srcWidth / dstRatio;
    return { x: 0, y: (srcHeight - cropHeight) / 2, width: srcWidth, height: cropHeight };
}

function clampByte(value) {
    if (value < 0) return 0;
    if (value > 255) return 255;
    return (value + 0.5) | 0;
}

function resizeCover(image, dstWidth, dstHeight, background) {
    var srcWidth = image.width;
    var srcHeight = image.height;
    var src = image.data;
    var bg = background || { r: 24, g: 25, b: 28 };
    var crop = computeCoverCrop(srcWidth, srcHeight, dstWidth, dstHeight);
    var xWeights = axisWeights(crop.x, crop.width, dstWidth, srcWidth);
    var yWeights = axisWeights(crop.y, crop.height, dstHeight, srcHeight);
    var out = new Uint8Array(dstWidth * dstHeight * 4);
    var srcStride = srcWidth * 4;

    for (var y = 0; y < dstHeight; y++) {
        var yw = yWeights[y];
        var yEntries = yw.entries;
        var ySum = yw.sum;
        for (var x = 0; x < dstWidth; x++) {
            var xw = xWeights[x];
            var xEntries = xw.entries;
            var total = ySum * xw.sum;
            var r = 0, g = 0, b = 0, a = 0;
            for (var yi = 0; yi < yEntries.length; yi += 2) {
                var sy = yEntries[yi];
                var wy = yEntries[yi + 1];
                var rowBase = sy * srcStride;
                for (var xi = 0; xi < xEntries.length; xi += 2) {
                    var sx = xEntries[xi];
                    var weight = wy * xEntries[xi + 1];
                    var index = rowBase + sx * 4;
                    r += src[index] * weight;
                    g += src[index + 1] * weight;
                    b += src[index + 2] * weight;
                    a += src[index + 3] * weight;
                }
            }
            var inv = 1 / total;
            var alpha = a * inv;
            var outIndex = (y * dstWidth + x) * 4;
            if (alpha >= 254.5) {
                out[outIndex] = clampByte(r * inv);
                out[outIndex + 1] = clampByte(g * inv);
                out[outIndex + 2] = clampByte(b * inv);
                out[outIndex + 3] = 255;
            } else {
                var alphaNorm = alpha / 255;
                var invAlpha = 1 - alphaNorm;
                out[outIndex] = clampByte(r * inv * alphaNorm + bg.r * invAlpha);
                out[outIndex + 1] = clampByte(g * inv * alphaNorm + bg.g * invAlpha);
                out[outIndex + 2] = clampByte(b * inv * alphaNorm + bg.b * invAlpha);
                out[outIndex + 3] = clampByte(alpha);
            }
        }
    }
    return { width: dstWidth, height: dstHeight, data: out };
}

function resizeToWidth(image, dstWidth, background) {
    var ratio = dstWidth / image.width;
    var dstHeight = Math.max(1, Math.round(image.height * ratio));
    var srcWidth = image.width;
    var srcHeight = image.height;
    var src = image.data;
    var bg = background || { r: 24, g: 25, b: 28 };
    var xWeights = axisWeights(0, srcWidth, dstWidth, srcWidth);
    var yWeights = axisWeights(0, srcHeight, dstHeight, srcHeight);
    var out = new Uint8Array(dstWidth * dstHeight * 4);
    var srcStride = srcWidth * 4;
    for (var y = 0; y < dstHeight; y++) {
        var yw = yWeights[y];
        var yEntries = yw.entries;
        for (var x = 0; x < dstWidth; x++) {
            var xw = xWeights[x];
            var xEntries = xw.entries;
            var total = xw.sum * yw.sum;
            var r = 0, g = 0, b = 0, a = 0;
            for (var yi = 0; yi < yEntries.length; yi += 2) {
                var sy = yEntries[yi];
                var wy = yEntries[yi + 1];
                var rowBase = sy * srcStride;
                for (var xi = 0; xi < xEntries.length; xi += 2) {
                    var sx = xEntries[xi];
                    var weight = wy * xEntries[xi + 1];
                    var index = rowBase + sx * 4;
                    r += src[index] * weight;
                    g += src[index + 1] * weight;
                    b += src[index + 2] * weight;
                    a += src[index + 3] * weight;
                }
            }
            var inv = total ? 1 / total : 1;
            var alpha = a * inv;
            var outIndex = (y * dstWidth + x) * 4;
            if (alpha >= 254.5) {
                out[outIndex] = clampByte(r * inv);
                out[outIndex + 1] = clampByte(g * inv);
                out[outIndex + 2] = clampByte(b * inv);
                out[outIndex + 3] = 255;
            } else {
                var alphaNorm = alpha / 255;
                var invAlpha = 1 - alphaNorm;
                out[outIndex] = clampByte(r * inv * alphaNorm + bg.r * invAlpha);
                out[outIndex + 1] = clampByte(g * inv * alphaNorm + bg.g * invAlpha);
                out[outIndex + 2] = clampByte(b * inv * alphaNorm + bg.b * invAlpha);
                out[outIndex + 3] = clampByte(alpha);
            }
        }
    }
    return { width: dstWidth, height: dstHeight, data: out };
}

/* -----------------------------------------------------------------------
 * Codificador JPEG base (YCbCr 4:2:0, tablas estándar Annex K)
 * --------------------------------------------------------------------- */

var ZIGZAG = [
    0, 1, 8, 16, 9, 2, 3, 10,
    17, 24, 32, 25, 18, 11, 4, 5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63
];

var QUANT_LUMA = [
    16, 11, 10, 16, 24, 40, 51, 61,
    12, 12, 14, 19, 26, 58, 60, 55,
    14, 13, 16, 24, 40, 57, 69, 56,
    14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77,
    24, 35, 55, 64, 81, 104, 113, 92,
    49, 64, 78, 87, 103, 121, 120, 101,
    72, 92, 95, 98, 112, 100, 103, 99
];

var QUANT_CHROMA = [
    17, 18, 24, 47, 99, 99, 99, 99,
    18, 21, 26, 66, 99, 99, 99, 99,
    24, 26, 56, 99, 99, 99, 99, 99,
    47, 66, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99
];

var DC_LUMA_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
var DC_LUMA_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
var DC_CHROMA_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
var DC_CHROMA_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

var AC_LUMA_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
var AC_LUMA_VALS = [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
    0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
    0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
    0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
    0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
    0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
    0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
    0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
    0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
    0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
    0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
    0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa
];

var AC_CHROMA_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
var AC_CHROMA_VALS = [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
    0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
    0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
    0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
    0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
    0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
    0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
    0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
    0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
    0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
    0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
    0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
    0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
    0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
    0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
    0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa
];

function buildHuffman(bits, values) {
    var codes = new Uint16Array(256);
    var lengths = new Uint8Array(256);
    var code = 0;
    var index = 0;
    for (var len = 1; len <= 16; len++) {
        var count = bits[len - 1];
        for (var i = 0; i < count; i++) {
            var symbol = values[index++];
            codes[symbol] = code;
            lengths[symbol] = len;
            code++;
        }
        code <<= 1;
    }
    return { codes: codes, lengths: lengths, bits: bits, values: values };
}

var HUFF_DC_LUMA = buildHuffman(DC_LUMA_BITS, DC_LUMA_VALS);
var HUFF_DC_CHROMA = buildHuffman(DC_CHROMA_BITS, DC_CHROMA_VALS);
var HUFF_AC_LUMA = buildHuffman(AC_LUMA_BITS, AC_LUMA_VALS);
var HUFF_AC_CHROMA = buildHuffman(AC_CHROMA_BITS, AC_CHROMA_VALS);

var COS = new Float64Array(64);
for (var cu = 0; cu < 8; cu++) {
    for (var cx = 0; cx < 8; cx++) {
        COS[cu * 8 + cx] = Math.cos(((2 * cx + 1) * cu * Math.PI) / 16);
    }
}
var SCALE = new Float64Array(8);
for (var su = 0; su < 8; su++) {
    SCALE[su] = (su === 0 ? Math.SQRT1_2 : 1) / 2;
}

function scaleQuantTable(base, quality) {
    var q = Math.max(1, Math.min(100, Math.round(quality || 72)));
    var scale = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
    var table = new Int32Array(64);
    for (var i = 0; i < 64; i++) {
        var value = Math.floor((base[i] * scale + 50) / 100);
        if (value < 1) value = 1;
        if (value > 255) value = 255;
        table[i] = value;
    }
    return table;
}

/**
 * FDCT 8×8 + cuantización. Entrada: 64 muestras con nivel desplazado (-128)
 * en natural (fila*8+col). Salida: 64 coeficientes cuantizados en orden
 * natural (listos para recorrer con ZIGZAG).
 */
function transformBlock(samples, out, quant) {
    var tmp = transformBlock.tmp || (transformBlock.tmp = new Float64Array(64));
    var i, u, v, x, y;
    for (y = 0; y < 8; y++) {
        var rowBase = y * 8;
        for (u = 0; u < 8; u++) {
            var sum = 0;
            var cosBase = u * 8;
            for (x = 0; x < 8; x++) sum += samples[rowBase + x] * COS[cosBase + x];
            tmp[rowBase + u] = sum;
        }
    }
    for (u = 0; u < 8; u++) {
        var cu = SCALE[u];
        for (v = 0; v < 8; v++) {
            var total = 0;
            var cosBaseV = v * 8;
            for (y = 0; y < 8; y++) total += tmp[y * 8 + u] * COS[cosBaseV + y];
            var value = total * cu * SCALE[v];
            var natural = v * 8 + u;
            var q = quant[natural];
            out[natural] = value >= 0 ? ((value + q * 0.5) / q) | 0 : -((-value + q * 0.5) / q) | 0;
        }
    }
    return out;
}

function encodeJpeg(rgba, width, height, quality) {
    if (!(width > 0) || !(height > 0)) throw new Error('jpeg_dimensiones');
    var q = Math.max(1, Math.min(100, Math.round(quality || 72)));
    var lumaQuant = scaleQuantTable(QUANT_LUMA, q);
    var chromaQuant = scaleQuantTable(QUANT_CHROMA, q);

    var mcuCols = Math.ceil(width / 16);
    var mcuRows = Math.ceil(height / 16);
    var padWidth = mcuCols * 16;
    var padHeight = mcuRows * 16;
    var yPlane = new Uint8Array(padWidth * padHeight);
    var cbPlane = new Uint8Array(padWidth * padHeight);
    var crPlane = new Uint8Array(padWidth * padHeight);

    // RGB → YCbCr con repetición del borde para completar los MCU.
    for (var py = 0; py < padHeight; py++) {
        var srcY = py < height ? py : height - 1;
        var srcRow = srcY * width * 4;
        var dstRow = py * padWidth;
        for (var px = 0; px < padWidth; px++) {
            var srcX = px < width ? px : width - 1;
            var si = srcRow + srcX * 4;
            var r = rgba[si];
            var g = rgba[si + 1];
            var b = rgba[si + 2];
            var yy = 0.299 * r + 0.587 * g + 0.114 * b;
            var cb = -0.168736 * r - 0.299 * g + 0.5 * b + 128;
            var cr = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
            yPlane[dstRow + px] = yy < 0 ? 0 : yy > 255 ? 255 : (yy + 0.5) | 0;
            cbPlane[dstRow + px] = cb < 0 ? 0 : cb > 255 ? 255 : (cb + 0.5) | 0;
            crPlane[dstRow + px] = cr < 0 ? 0 : cr > 255 ? 255 : (cr + 0.5) | 0;
        }
    }

    var out = [];
    function writeByte(value) { out.push(value & 0xff); }
    function writeWord(value) { out.push((value >> 8) & 0xff, value & 0xff); }
    function writeMarker(marker) { out.push(0xff, marker & 0xff); }

    // Cabeceras.
    writeMarker(0xd8); // SOI
    writeMarker(0xe0); // APP0 JFIF
    writeWord(16);
    out.push(0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);

    writeMarker(0xdb); // DQT luma
    writeWord(67);
    writeByte(0x00);
    for (var qi = 0; qi < 64; qi++) writeByte(lumaQuant[ZIGZAG[qi]]);
    writeMarker(0xdb); // DQT chroma
    writeWord(67);
    writeByte(0x01);
    for (var qj = 0; qj < 64; qj++) writeByte(chromaQuant[ZIGZAG[qj]]);

    writeMarker(0xc0); // SOF0
    writeWord(17);
    writeByte(8);
    writeWord(height);
    writeWord(width);
    writeByte(3);
    writeByte(1); writeByte(0x22); writeByte(0);
    writeByte(2); writeByte(0x11); writeByte(1);
    writeByte(3); writeByte(0x11); writeByte(1);

    function writeDht(tableClass, tableId, table) {
        writeMarker(0xc4);
        writeWord(2 + 1 + 16 + table.values.length);
        writeByte((tableClass << 4) | tableId);
        for (var i = 0; i < 16; i++) writeByte(table.bits[i]);
        for (var j = 0; j < table.values.length; j++) writeByte(table.values[j]);
    }
    writeDht(0, 0, HUFF_DC_LUMA);
    writeDht(1, 0, HUFF_AC_LUMA);
    writeDht(0, 1, HUFF_DC_CHROMA);
    writeDht(1, 1, HUFF_AC_CHROMA);

    writeMarker(0xda); // SOS
    writeWord(12);
    writeByte(3);
    writeByte(1); writeByte(0x00);
    writeByte(2); writeByte(0x11);
    writeByte(3); writeByte(0x11);
    writeByte(0); writeByte(63); writeByte(0);

    // Escritor de bits con relleno 0xFF → 0xFF 0x00.
    var bitAcc = 0;
    var bitCount = 0;
    function putBits(value, count) {
        bitAcc = (bitAcc << count) | (value & ((1 << count) - 1));
        bitCount += count;
        while (bitCount >= 8) {
            bitCount -= 8;
            var byteValue = (bitAcc >>> bitCount) & 0xff;
            out.push(byteValue);
            if (byteValue === 0xff) out.push(0x00);
        }
        bitAcc &= (1 << bitCount) - 1;
    }

    var zz = new Int32Array(64);
    var samples = new Float64Array(64);
    var block = new Int32Array(64);
    var dcPred = [0, 0, 0];

    function emitBlock(comp) {
        var dcTable = comp === 0 ? HUFF_DC_LUMA : HUFF_DC_CHROMA;
        var acTable = comp === 0 ? HUFF_AC_LUMA : HUFF_AC_CHROMA;
        var dc = block[0];
        var diff = dc - dcPred[comp];
        dcPred[comp] = dc;
        var cat = diff === 0 ? 0 : 32 - Math.clz32(diff < 0 ? -diff : diff);
        putBits(dcTable.codes[cat], dcTable.lengths[cat]);
        if (cat > 0) putBits(diff < 0 ? diff + (1 << cat) - 1 : diff, cat);
        var run = 0;
        for (var k = 1; k < 64; k++) {
            var value = zz[k];
            if (value === 0) {
                run++;
                continue;
            }
            while (run >= 16) {
                putBits(acTable.codes[0xf0], acTable.lengths[0xf0]);
                run -= 16;
            }
            var abs = value < 0 ? -value : value;
            var size = 32 - Math.clz32(abs);
            var symbol = (run << 4) | size;
            putBits(acTable.codes[symbol], acTable.lengths[symbol]);
            putBits(value < 0 ? value + (1 << size) - 1 : value, size);
            run = 0;
        }
        if (run > 0) putBits(acTable.codes[0x00], acTable.lengths[0x00]);
    }

    function encodeComponentBlock(plane, stride, x0, y0, quant, comp) {
        for (var by = 0; by < 8; by++) {
            var rowBase = (y0 + by) * stride + x0;
            for (var bx = 0; bx < 8; bx++) {
                samples[by * 8 + bx] = plane[rowBase + bx] - 128;
            }
        }
        transformBlock(samples, block, quant);
        for (var k = 0; k < 64; k++) zz[k] = block[ZIGZAG[k]];
        emitBlock(comp);
    }

    function encodeChromaBlock(plane, x0, y0, quant, comp) {
        for (var by = 0; by < 8; by++) {
            var sy = (y0 + by) * 2;
            var rowBase0 = sy * padWidth + x0 * 2;
            var rowBase1 = rowBase0 + padWidth;
            for (var bx = 0; bx < 8; bx++) {
                var sx = x0 * 2 + bx * 2;
                var sum = plane[rowBase0 + sx] + plane[rowBase0 + sx + 1] +
                    plane[rowBase1 + sx] + plane[rowBase1 + sx + 1];
                samples[by * 8 + bx] = Math.round(sum / 4) - 128;
            }
        }
        transformBlock(samples, block, quant);
        for (var k = 0; k < 64; k++) zz[k] = block[ZIGZAG[k]];
        emitBlock(comp);
    }

    for (var my = 0; my < mcuRows; my++) {
        for (var mx = 0; mx < mcuCols; mx++) {
            var bx0 = mx * 16;
            var by0 = my * 16;
            encodeComponentBlock(yPlane, padWidth, bx0, by0, lumaQuant, 0);
            encodeComponentBlock(yPlane, padWidth, bx0 + 8, by0, lumaQuant, 0);
            encodeComponentBlock(yPlane, padWidth, bx0, by0 + 8, lumaQuant, 0);
            encodeComponentBlock(yPlane, padWidth, bx0 + 8, by0 + 8, lumaQuant, 0);
            encodeChromaBlock(cbPlane, mx * 8, my * 8, chromaQuant, 1);
            encodeChromaBlock(crPlane, mx * 8, my * 8, chromaQuant, 2);
        }
    }

    if (bitCount > 0) {
        var pad = 8 - bitCount;
        putBits((1 << pad) - 1, pad);
    }
    writeMarker(0xd9); // EOI
    return Buffer.from(out);
}

/* -----------------------------------------------------------------------
 * API de alto nivel
 * --------------------------------------------------------------------- */

/**
 * Transforma una imagen de origen (PNG/JPEG) a la miniatura pedida.
 * - PNG: decodifica, recorta «cover» al tamaño pedido (o escala a ancho si
 *   no hay alto) y codifica JPEG.
 * - JPEG u otros formatos ya ligeros: se devuelven sin tocar.
 * Devuelve { buffer, contentType, width, height, format, resized }.
 */
function transformImage(source, options) {
    options = options || {};
    if (!Buffer.isBuffer(source) || !source.length) throw new Error('imagen_vacia');
    var format = sniffFormat(source);
    if (!format) throw new Error('formato_desconocido');
    if (format === 'jpeg' || format === 'webp' || format === 'gif') {
        return {
            buffer: source,
            contentType: contentTypeFor(format),
            width: 0,
            height: 0,
            format: format,
            resized: false
        };
    }
    var targetWidth = Math.round(Number(options.width) || 0);
    var targetHeight = Math.round(Number(options.height) || 0);
    if (targetWidth < 1) targetWidth = 264;
    var quality = options.quality || 72;

    var decoded = decodePng(source);
    var result = targetHeight > 0
        ? resizeCover(decoded, targetWidth, targetHeight, options.background)
        : resizeToWidth(decoded, targetWidth, options.background);
    var jpeg = encodeJpeg(result.data, result.width, result.height, quality);
    return {
        buffer: jpeg,
        contentType: 'image/jpeg',
        width: result.width,
        height: result.height,
        format: 'jpeg',
        resized: true,
        sourceWidth: decoded.width,
        sourceHeight: decoded.height
    };
}

/** Dimensiones de un JPEG/PNG por sus cabeceras (sin decodificar). */
function parseImageInfo(buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
    var format = sniffFormat(buffer);
    try {
        if (format === 'png') {
            var info = readPngInfo(buffer);
            return { format: 'png', width: info.width, height: info.height, bitDepth: info.bitDepth, colorType: info.colorType };
        }
        if (format === 'jpeg') {
            var pos = 2;
            while (pos + 4 <= buffer.length) {
                if (buffer[pos] !== 0xff) { pos++; continue; }
                var marker = buffer[pos + 1];
                if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
                if (marker === 0xd9 || marker === 0xda) break;
                if (pos + 4 > buffer.length) break;
                var length = buffer.readUInt16BE(pos + 2);
                if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
                    (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
                    if (pos + 9 <= buffer.length) {
                        return {
                            format: 'jpeg',
                            height: buffer.readUInt16BE(pos + 5),
                            width: buffer.readUInt16BE(pos + 7),
                            components: buffer[pos + 9]
                        };
                    }
                    break;
                }
                if (length < 2) break;
                pos += 2 + length;
            }
        }
    } catch (e) {
        return null;
    }
    return format ? { format: format, width: 0, height: 0 } : null;
}

module.exports = {
    sniffFormat: sniffFormat,
    contentTypeFor: contentTypeFor,
    decodePng: decodePng,
    resizeCover: resizeCover,
    resizeToWidth: resizeToWidth,
    encodeJpeg: encodeJpeg,
    transformImage: transformImage,
    parseImageInfo: parseImageInfo
};
