// What the eraser does to a certificate: takes a mark out and fills in what belongs under it

const PIECE = 900; // a long stroke is worked through in pieces of about this size, in pixels

// Splits a stroke { size, points } into short runs of points [x, y, x, y, ...] in page pixels
function strokePieces({ points }, { width, height }) {
    const pieces = [];
    let piece = [], left, right, top, bottom;
    for (let i = 0; i < points.length; i += 2) {
        const x = points[i] * width, y = points[i + 1] * height;
        if (piece.length) {
            const wider = Math.max(right, x) - Math.min(left, x), taller = Math.max(bottom, y) - Math.min(top, y);
            if (Math.max(wider, taller) > PIECE && piece.length > 2) {
                pieces.push(piece);
                piece = piece.slice(-2); // go on from the last point
                left = right = piece[0];
                top = bottom = piece[1];
            }
        } else {
            left = right = x;
            top = bottom = y;
        }
        piece.push(x, y);
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    if (piece.length) pieces.push(piece);
    return pieces;
}

// Works out what to paint for one piece of a stroke. ctx holds the page as it is now;
// polished tells whether its paper is pure white. Everything under the brush is replaced by
// what belongs there. quick: a rough result, for showing the stroke while it is being drawn.
// Returns { image, x, y } to draw on the page.
function healPiece(ctx, points, radius, polished, quick = false, wide = 0) {
    const page = ctx.canvas;
    const unit = Math.max(1, Math.max(page.width, page.height) / 2500);
    const xs = points.filter((_, i) => i % 2 === 0), ys = points.filter((_, i) => i % 2);
    const margin = Math.ceil(quick ? radius * 2 + 30 * unit : Math.max(radius, wide) * 3 + 150 * unit); // to see whole marks and what is around them
    const x0 = Math.max(0, Math.floor(Math.min(...xs) - margin)), y0 = Math.max(0, Math.floor(Math.min(...ys) - margin));
    const width = Math.min(page.width, Math.ceil(Math.max(...xs) + margin)) - x0;
    const height = Math.min(page.height, Math.ceil(Math.max(...ys) + margin)) - y0;
    if (width < 1 || height < 1) return null;
    const { data } = ctx.getImageData(x0, y0, width, height);
    const length = width * height;

    // The area under the brush
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const draw = canvas.getContext('2d', { willReadFrequently: true });
    draw.lineCap = draw.lineJoin = 'round';
    draw.lineWidth = radius * 2;
    draw.beginPath();
    draw.moveTo(points[0] - x0, points[1] - y0);
    for (let i = 0; i < points.length; i += 2) draw.lineTo(points[i] - x0 + (points.length === 2 ? 0.01 : 0), points[i + 1] - y0);
    draw.stroke();
    const drawn = draw.getImageData(0, 0, width, height).data;
    const brush = new Uint8Array(length);
    for (let i = 0; i < length; i++) brush[i] = drawn[i * 4 + 3] > 0 ? 1 : 0;

    // What isn't clean paper: 2 for ink and dark dirt, 1 for anything paler, such as a stain or
    // the soft edge of a mark. The bright colors of the watermark don't count.
    const paper = polished ? 255 : paperLevel(data);
    const mark = new Uint8Array(length);
    for (let i = 0, p = 0; i < length; i++, p += 4) {
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const high = Math.max(r, g, b), low = Math.min(r, g, b);
        if (0.299 * r + 0.587 * g + 0.114 * b < paper * 0.5 || high < paper * 0.72) mark[i] = 2;
        else if (low < paper * (polished ? 0.975 : 0.88) && !(high > paper * 0.86 && high - low > 42)) mark[i] = 1;
    }

    // A spot goes completely, also the part that sticks out from under the brush. Letters and
    // lines are only erased where the brush has been.
    const take = new Uint8Array(length);
    const spot = Math.max(...[1, 2].map(least => takeSpots(mark, least, brush, take, width, height, unit)));
    for (let i = 0; i < length; i++) if (mark[i] && brush[i]) take[i] = 1;
    if (spot) takeCrumbs(mark, take, width, height, Math.round(2 * unit + spot * 0.6), Math.max(3 * unit, spot * 0.25));
    // Ink that stays, with its own soft edge, is left alone. The shadow of what goes is not.
    const stays = grow(mark.map((level, i) => level === 2 && !take[i]), width, height, Math.round(2 * unit));
    spreadOver(take, i => mark[i] === 1 && !stays[i], width, height, Math.round(3 * unit + spot));
    const hole = grow(take, width, height, Math.round(2 * unit + Math.min(spot * 0.35, 12 * unit)));
    for (let i = 0; i < length; i++) hole[i] = brush[i] || (hole[i] && !stays[i]) ? 1 : 0;

    // A spot much larger than the brush needs a wider look around
    if (!quick && spot > Math.max(radius, wide)) return healPiece(ctx, points, radius, polished, false, spot);

    // On plain white paper there is nothing to rebuild
    const pixels = new Uint8ClampedArray(data);
    const around = grow(hole, width, height, Math.round(7 * unit));
    let clean = 0, seen = 0;
    for (let i = 0, p = 0; i < length; i++, p += 4) {
        if (!around[i] || hole[i] || stays[i]) continue;
        seen++;
        if (Math.min(data[p], data[p + 1], data[p + 2]) > 247) clean++;
    }
    if (polished && clean >= seen * 0.985) {
        for (let i = 0; i < length; i++) if (hole[i]) pixels.fill(255, i * 4, i * 4 + 4);
    } else {
        const ink = grow(mark.map(level => level === 2), width, height, Math.round(1.5 * unit));
        if (quick || !rebuild(pixels, hole, ink, width, height)) smoothOver(pixels, hole, ink, width, height, paper);
    }

    // Only the part that changes, and nothing outside it
    let left = width, right = -1, top = height, bottom = -1;
    for (let i = 0; i < length; i++) {
        pixels[i * 4 + 3] = hole[i] ? 255 : 0;
        if (!hole[i]) continue;
        const x = i % width, y = (i - x) / width;
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    if (right < 0) return null;
    const image = document.createElement('canvas');
    image.width = right - left + 1;
    image.height = bottom - top + 1;
    image.getContext('2d').putImageData(new ImageData(pixels, width, height), -left, -top);
    return { image, x: x0 + left, y: y0 + top };
}

// The brightness of the paper in a scan that isn't polished
function paperLevel(data) {
    const counts = new Uint32Array(256);
    for (let p = 0; p < data.length; p += 16) counts[Math.max(data[p], data[p + 1], data[p + 2])]++;
    let level = 255;
    for (let seen = counts[255]; level > 1 && seen < data.length / 16 * 0.2; seen += counts[level]) level--;
    return level;
}

// Adds the spots that the brush is meant for to take: specks, round blots and pale stains, but
// nothing shaped like a letter or a line. Returns the radius of the largest one.
function takeSpots(mark, least, brush, take, width, height, unit) {
    const seen = new Uint8Array(mark.length);
    const queue = [];
    let spot = 0;
    for (let start = 0; start < mark.length; start++) {
        if (seen[start] || mark[start] < least || !brush[start]) continue;
        queue.length = 0;
        queue.push(start);
        seen[start] = 1;
        let under = 0, dark = 0, cut = false, sumX = 0, sumY = 0;
        let left = width, right = 0, top = height, bottom = 0;
        for (let k = 0; k < queue.length; k++) {
            const i = queue[k], x = i % width, y = (i - x) / width;
            under += brush[i];
            if (mark[i] === 2) dark++;
            sumX += x; sumY += y;
            left = Math.min(left, x); right = Math.max(right, x);
            top = Math.min(top, y); bottom = Math.max(bottom, y);
            if (x === 0 || y === 0 || x === width - 1 || y === height - 1) { cut = true; continue; }
            for (let dy = -width; dy <= width; dy += width) {
                for (let dx = -1; dx <= 1; dx++) {
                    const n = i + dy + dx;
                    if (!seen[n] && mark[n] >= least) { seen[n] = 1; queue.push(n); }
                }
            }
        }
        if (cut) continue;
        const size = queue.length, w = right - left + 1, h = bottom - top + 1;
        const solid = size > w * h * 0.6;
        const isSpeck = Math.max(w, h) <= 7 * unit;
        const isBlot = solid && Math.max(w, h) < Math.min(w, h) * 2;
        const isStain = !dark && size > w * h * 0.4;
        const inMiddle = brush[Math.round(sumY / size) * width + Math.round(sumX / size)];
        if (!(isSpeck || isBlot || isStain) || under < size * (inMiddle ? 0.12 : 0.5)) continue;
        queue.forEach(i => { take[i] = 1; });
        if (solid) spot = Math.max(spot, Math.sqrt(size / Math.PI));
    }
    return spot;
}

// Adds the dark crumbs around a spot: too small to be a full stop or the dot of a letter
function takeCrumbs(mark, take, width, height, reach, limit) {
    const near = grow(take, width, height, reach);
    const seen = new Uint8Array(mark.length);
    for (let start = 0; start < mark.length; start++) {
        if (!near[start] || seen[start] || take[start] || mark[start] !== 2) continue;
        const queue = [start];
        seen[start] = 1;
        let left = width, right = 0, top = height, bottom = 0;
        for (let k = 0; k < queue.length; k++) {
            const i = queue[k], x = i % width, y = (i - x) / width;
            left = Math.min(left, x); right = Math.max(right, x);
            top = Math.min(top, y); bottom = Math.max(bottom, y);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
                    const n = i + dy * width + dx;
                    if (!seen[n] && !take[n] && mark[n] === 2) { seen[n] = 1; queue.push(n); }
                }
            }
        }
        if (Math.max(right - left, bottom - top) + 1 <= limit) queue.forEach(i => { take[i] = 1; });
    }
}

// Lets an area grow, a pixel at a time, into the connected pixels that are allowed
function spreadOver(area, allowed, width, height, steps) {
    let front = [];
    for (let i = 0; i < area.length; i++) if (area[i]) front.push(i);
    for (; steps > 0 && front.length; steps--) {
        const next = [];
        front.forEach(i => {
            const x = i % width;
            [x > 0 && i - 1, x < width - 1 && i + 1, i - width, i + width].forEach(n => {
                if (n === false || n < 0 || n >= area.length || area[n] || !allowed(n)) return;
                area[n] = 1;
                next.push(n);
            });
        });
        front = next;
    }
}

// The area within a distance of the given pixels
function grow(area, width, height, reach) {
    const rows = new Uint8Array(area.length), out = new Uint8Array(area.length);
    for (let y = 0; y < height; y++) {
        for (let x = 0, last = -Infinity; x < width; x++) {
            if (area[y * width + x]) last = x;
            if (x - last <= reach) rows[y * width + x] = 1;
        }
        for (let x = width - 1, last = Infinity; x >= 0; x--) {
            if (area[y * width + x]) last = x;
            if (last - x <= reach) rows[y * width + x] = 1;
        }
    }
    for (let x = 0; x < width; x++) {
        for (let y = 0, last = -Infinity; y < height; y++) {
            if (rows[y * width + x]) last = y;
            if (y - last <= reach) out[y * width + x] = 1;
        }
        for (let y = height - 1, last = Infinity; y >= 0; y--) {
            if (rows[y * width + x]) last = y;
            if (last - y <= reach) out[y * width + x] = 1;
        }
    }
    return out;
}

// Fills the pixels without a weight (r, g, b, weight) smoothly from those around them, by
// way of ever smaller copies of the image. Returns false if there is nothing to go by.
function fillGaps(pixels, width, height) {
    if (width === 1 && height === 1) return pixels[3] > 0;
    const w = Math.ceil(width / 2), h = Math.ceil(height / 2);
    const small = new Float32Array(w * h * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = (y * width + x) * 4, q = ((y >> 1) * w + (x >> 1)) * 4, weight = pixels[p + 3];
            if (!weight) continue;
            for (let c = 0; c < 3; c++) small[q + c] += pixels[p + c] * weight;
            small[q + 3] += weight;
        }
    }
    for (let q = 0; q < small.length; q += 4) {
        const weight = small[q + 3];
        if (!weight) continue;
        for (let c = 0; c < 3; c++) small[q + c] /= weight;
        small[q + 3] = Math.min(1, weight);
    }
    if (!fillGaps(small, w, h)) return false;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = (y * width + x) * 4, weight = pixels[p + 3];
            if (weight === 1) continue;
            const u = Math.max(0, x / 2 - 0.25), v = Math.max(0, y / 2 - 0.25);
            const left = Math.floor(u), top = Math.floor(v), fx = u - left, fy = v - top;
            const right = Math.min(w - 1, left + 1), bottom = Math.min(h - 1, top + 1);
            for (let c = 0; c < 3; c++) {
                const upper = small[(top * w + left) * 4 + c] * (1 - fx) + small[(top * w + right) * 4 + c] * fx;
                const lower = small[(bottom * w + left) * 4 + c] * (1 - fx) + small[(bottom * w + right) * 4 + c] * fx;
                pixels[p + c] = pixels[p + c] * weight + (upper * (1 - fy) + lower * fy) * (1 - weight);
            }
            pixels[p + 3] = 1;
        }
    }
    return true;
}

// Fills a hole smoothly from the clean pixels around it
function smoothOver(pixels, hole, ink, width, height, paper) {
    const fill = new Float32Array(hole.length * 4);
    for (let i = 0, p = 0; i < hole.length; i++, p += 4) {
        if (hole[i] || ink[i]) continue;
        for (let c = 0; c < 3; c++) fill[p + c] = pixels[p + c];
        fill[p + 3] = 1;
    }
    if (!fillGaps(fill, width, height)) fill.fill(paper);
    for (let i = 0; i < hole.length; i++) {
        if (hole[i]) for (let c = 0; c < 3; c++) pixels[i * 4 + c] = fill[i * 4 + c];
    }
}

const PATCH = 3; // the pattern is compared in squares of 7 x 7 pixels

// Rebuilds the pattern in a hole from similar places nearby, first roughly on a small copy and
// then in ever more detail (PatchMatch). Ink is never copied. Returns false if there is too
// little clean pattern around.
function rebuild(pixels, hole, ink, width, height) {
    let area = 0, rim = 0;
    for (let i = 0; i < hole.length; i++) {
        if (!hole[i]) continue;
        area++;
        if (!hole[i - 1] || !hole[i + 1] || !hole[i - width] || !hole[i + width]) rim++;
    }
    const color = new Float32Array(hole.length * 3);
    for (let i = 0; i < hole.length; i++) for (let c = 0; c < 3; c++) color[i * 3 + c] = pixels[i * 4 + c];
    const levels = [{ width, height, color, hole, ink: ink.map((value, i) => value && !hole[i] ? 1 : 0) }];
    for (let size = 2 * area / rim; size > 7 && levels.length < 7; size /= 2) {
        const half = halve(levels.at(-1));
        findSources(half);
        if (half.sources.length < 60) break;
        levels.push(half);
    }
    findSources(levels[0]);
    if (levels[0].sources.length < 200) return false;

    let seed = 1 + area; // the same stroke always gives the same result
    const random = limit => {
        seed = seed * 48271 % 2147483647;
        return seed % limit;
    };

    const piece = findPiece(levels[0]);
    let coarse = null;
    for (let l = levels.length - 1; l >= 0; l--) {
        const level = levels[l];
        const { width: w, height: h, usable, sources } = level;
        const cells = [];
        for (let i = 0; i < level.hole.length; i++) if (level.hole[i]) cells.push(i);
        const planned = new Uint8Array(level.hole.length); // already has the color of the piece
        const match = new Int32Array(level.hole.length).fill(-1); // where each pixel in the hole comes from
        const pieceOf = piece && pieceMap(level, piece, 2 ** l);
        cells.forEach(i => {
            const x = i % w, y = (i - x) / w;
            if (piece) {
                const from = pieceOf(i);
                if (from >= 0 && !level.hole[from] && !level.ink[from]) {
                    planned[i] = 1;
                    for (let c = 0; c < 3; c++) level.color[i * 3 + c] = level.color[from * 3 + c];
                    if (usable[from]) match[i] = from;
                }
            }
            const from = coarse?.match[(y >> 1) * coarse.width + (x >> 1)] ?? -1;
            if (match[i] < 0 && from >= 0) {
                const fx = from % coarse.width * 2 + x % 2, fy = Math.floor(from / coarse.width) * 2 + y % 2;
                if (fx < w && fy < h && usable[fy * w + fx]) match[i] = fy * w + fx;
            }
            if (match[i] < 0) match[i] = sources[random(sources.length)];
        });
        if (coarse || piece) cells.forEach(i => { if (!planned[i]) for (let c = 0; c < 3; c++) level.color[i * 3 + c] = level.color[match[i] * 3 + c]; });
        else {
            const start = new Uint8ClampedArray(level.hole.length * 4);
            for (let i = 0; i < level.hole.length; i++) for (let c = 0; c < 3; c++) start[i * 4 + c] = level.color[i * 3 + c];
            smoothOver(start, level.hole, level.ink, w, h, 255);
            cells.forEach(i => { for (let c = 0; c < 3; c++) level.color[i * 3 + c] = start[i * 4 + c]; });
        }

        const rounds = l === levels.length - 1 ? 8 : l > 1 ? 5 : l === 1 ? 3 : 2;
        for (let round = 0; round < rounds; round++) {
            improve(level, cells, match, round % 2 === 1, random);
            if (l === 0 && round === rounds - 1) {
                // At last every pixel is a plain copy, so the pattern stays as crisp as around it
                cells.forEach(i => { for (let c = 0; c < 3; c++) pixels[i * 4 + c] = pixels[match[i] * 4 + c]; });
            } else blend(level, cells, match);
        }
        coarse = { width: w, match };
    }
    return true;
}

// A copy at half the size, made from the clean pixels only
function halve({ width, height, color, hole, ink }) {
    const w = Math.ceil(width / 2), h = Math.ceil(height / 2);
    const half = { width: w, height: h, color: new Float32Array(w * h * 3), hole: new Uint8Array(w * h), ink: new Uint8Array(w * h) };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const to = y * w + x;
            let clean = 0, holes = 0, inks = 0;
            for (let dy = 0; dy < 2; dy++) {
                for (let dx = 0; dx < 2; dx++) {
                    if (x * 2 + dx >= width || y * 2 + dy >= height) continue;
                    const from = (y * 2 + dy) * width + x * 2 + dx;
                    if (hole[from]) holes++;
                    else if (ink[from]) inks++;
                    else {
                        clean++;
                        for (let c = 0; c < 3; c++) half.color[to * 3 + c] += color[from * 3 + c];
                    }
                }
            }
            if (holes) half.hole[to] = 1;
            else if (inks > 1 || !clean) half.ink[to] = 1;
            if (clean) for (let c = 0; c < 3; c++) half.color[to * 3 + c] /= clean;
        }
    }
    return half;
}

// How a piece { x, y, angle, dx, dy } in full size pixels maps onto a copy that is scale times
// smaller. Returns a function from a pixel in the hole to the pixel to copy, or -1.
function pieceMap({ width, height }, { x, y, angle, dx, dy }, scale) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return i => {
        const px = (i % width + 0.5) * scale - x, py = (Math.floor(i / width) + 0.5) * scale - y;
        const u = Math.floor((x + px * cos - py * sin + dx) / scale), v = Math.floor((y + px * sin + py * cos + dy) / scale);
        return u >= 0 && v >= 0 && u < width && v < height ? v * width + u : -1;
    };
}

// The piece nearby, turned a little if needed, that would fill the hole best as a whole, going
// by what surrounds both. It carries lines and rings on through the hole. Searches a small copy
// first and then sharpens the result. Returns null if nothing fits.
function findPiece(full) {
    const copies = [full];
    while (Math.max(copies.at(-1).width, copies.at(-1).height) > 110) copies.push(halve(copies.at(-1)));
    let sumX = 0, sumY = 0, count = 0;
    full.hole.forEach((value, i) => {
        if (!value) return;
        sumX += i % full.width;
        sumY += Math.floor(i / full.width);
        count++;
    });
    const center = { x: sumX / count, y: sumY / count };
    const degree = Math.PI / 180;
    const thin = (list, most) => list.filter((_, k) => k % Math.ceil(list.length / most) === 0);

    let found = null;
    for (let c = copies.length - 1; c >= 0; c--) {
        const copy = copies[c], scale = 2 ** c;
        const { width, height, color, hole, ink } = copy;
        const around = grow(hole, width, height, Math.max(3, Math.round(8 / scale)));
        let band = [], cells = [];
        for (let i = 0; i < hole.length; i++) {
            if (hole[i]) cells.push(i);
            else if (around[i] && !ink[i]) band.push(i);
        }
        band = thin(band, 200);
        cells = thin(cells, 40);
        // What a smooth filling would look like: a piece should not bring in something quite different
        const smooth = new Float32Array(hole.length * 4);
        for (let i = 0; i < hole.length; i++) {
            if (hole[i] || ink[i]) continue;
            for (let k = 0; k < 3; k++) smooth[i * 4 + k] = color[i * 3 + k];
            smooth[i * 4 + 3] = 1;
        }
        fillGaps(smooth, width, height);
        if (band.length < 12) return null;
        const LIMIT = 90 ** 2; // one wrong pixel only counts so much
        const last = found;
        let best = Infinity;
        found = null;
        // Tries a turned piece at several distances, given in pixels of this copy
        const tryAngle = (angle, shifts) => {
            const cos = Math.cos(angle), sin = Math.sin(angle);
            const turned = list => {
                const places = new Int32Array(list.length * 2);
                list.forEach((i, k) => {
                    const px = (i % width + 0.5) * scale - center.x, py = (Math.floor(i / width) + 0.5) * scale - center.y;
                    places[k * 2] = Math.floor((center.x + px * cos - py * sin) / scale);
                    places[k * 2 + 1] = Math.floor((center.y + px * sin + py * cos) / scale);
                });
                return places;
            };
            const inside = turned(cells), beside = turned(band);
            const blocked = (x, y) => x < 0 || y < 0 || x >= width || y >= height || hole[y * width + x] || ink[y * width + x];
            const tilt = Math.abs(angle / degree) * 10; // of equally good pieces, the one that is turned less
            shifts((sx, sy) => {
                let missing = 0, strange = 0;
                for (let k = 0; k < cells.length; k++) {
                    const x = inside[k * 2] + sx, y = inside[k * 2 + 1] + sy;
                    if (blocked(x, y)) {
                        if (++missing > cells.length * 0.3) return;
                        continue;
                    }
                    const p = cells[k] * 4, q = (y * width + x) * 3;
                    const r = smooth[p] - color[q], g = smooth[p + 1] - color[q + 1], u = smooth[p + 2] - color[q + 2];
                    strange += Math.min(LIMIT, r * r + g * g + u * u);
                }
                let sum = band.length * (tilt + strange / cells.length * 0.15); // and the plainer one
                for (let k = 0; k < band.length && sum < best; k++) {
                    const x = beside[k * 2] + sx, y = beside[k * 2 + 1] + sy;
                    if (blocked(x, y)) { sum += LIMIT; continue; }
                    const p = band[k] * 3, q = (y * width + x) * 3;
                    const r = color[p] - color[q], g = color[p + 1] - color[q + 1], u = color[p + 2] - color[q + 2];
                    sum += Math.min(LIMIT, r * r + g * g + u * u);
                }
                if (sum >= best) return;
                best = sum;
                found = { ...center, angle, dx: sx * scale, dy: sy * scale };
            });
        };
        if (!last) {
            for (let turn = 0; turn <= 20; turn += 5) {
                for (const angle of turn ? [turn, -turn] : [0]) {
                    tryAngle(angle * degree, attempt => {
                        const cx = Math.floor(center.x / scale), cy = Math.floor(center.y / scale);
                        for (let y = -cy; y < height - cy; y++) for (let x = -cx; x < width - cx; x++) attempt(x, y);
                    });
                }
            }
        } else {
            const turn = c === copies.length - 2 ? 3 : 1;
            const nearX = Math.round(last.dx / scale), nearY = Math.round(last.dy / scale);
            for (let t = -turn; t <= turn; t += turn / 2) {
                tryAngle(last.angle + t * degree, attempt => {
                    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) attempt(nearX + x, nearY + y);
                });
            }
        }
        if (!found || best > band.length * 70 ** 2) return null;
    }
    return found;
}

// The places to copy from: those with nothing but clean pattern around them
function findSources(level) {
    const { width, height, hole, ink } = level;
    const blocked = grow(hole.map((value, i) => value || ink[i]), width, height, PATCH);
    level.usable = new Uint8Array(hole.length);
    level.sources = [];
    for (let y = PATCH; y < height - PATCH; y++) {
        for (let x = PATCH; x < width - PATCH; x++) {
            const i = y * width + x;
            if (blocked[i]) continue;
            level.usable[i] = 1;
            level.sources.push(i);
        }
    }
}

// Looks for a better match for every pixel in the hole: next to those of its neighbors, and
// at random places ever closer to its present one
function improve({ width, height, color, hole, ink, usable }, cells, match, backward, random) {
    const difference = (to, from, limit) => {
        const x = to % width, y = (to - x) / width;
        const x1 = Math.max(-PATCH, -x), x2 = Math.min(PATCH, width - 1 - x);
        const y1 = Math.max(-PATCH, -y), y2 = Math.min(PATCH, height - 1 - y);
        let sum = 0, count = 0;
        for (let dy = y1; dy <= y2; dy++) {
            for (let dx = x1, a = to + dy * width + x1, b = from + dy * width + x1; dx <= x2; dx++, a++, b++) {
                if (ink[a]) continue;
                const r = color[a * 3] - color[b * 3], g = color[a * 3 + 1] - color[b * 3 + 1], u = color[a * 3 + 2] - color[b * 3 + 2];
                const weight = hole[a] ? 0.25 : 1; // what is really there counts more than a guess
                sum += (r * r + g * g + u * u) * weight;
                count += weight;
            }
            if (sum > limit * 49) return Infinity;
        }
        return count ? sum / count : 0;
    };
    const side = backward ? 1 : -1;
    for (let k = 0; k < cells.length; k++) {
        const i = cells[backward ? cells.length - 1 - k : k];
        let best = match[i], score = difference(i, best, Infinity);
        const attempt = from => {
            if (from < 0 || from >= usable.length || !usable[from] || from === best) return;
            const other = difference(i, from, score);
            if (other < score) { score = other; best = from; }
        };
        if (match[i + side] >= 0) attempt(match[i + side] - side);
        if (match[i + side * width] >= 0) attempt(match[i + side * width] - side * width);
        for (let reach = Math.max(width, height); reach >= 1; reach >>= 1) {
            const x = best % width + random(reach * 2 + 1) - reach, y = Math.floor(best / width) + random(reach * 2 + 1) - reach;
            if (x >= 0 && x < width) attempt(y * width + x);
        }
        match[i] = best;
    }
}

// Gives every pixel in the hole the average of what all the squares over it suggest
function blend({ width, height, color, hole }, cells, match) {
    const sums = new Map(cells.map((cell, k) => [cell, k]));
    const total = new Float32Array(cells.length * 4);
    cells.forEach(i => {
        const x = i % width, y = (i - x) / width, from = match[i];
        for (let dy = -PATCH; dy <= PATCH; dy++) {
            if (y + dy < 0 || y + dy >= height) continue;
            for (let dx = -PATCH; dx <= PATCH; dx++) {
                if (x + dx < 0 || x + dx >= width) continue;
                const to = i + dy * width + dx;
                if (!hole[to]) continue;
                const t = sums.get(to) * 4, s = (from + dy * width + dx) * 3;
                const weight = 1 / (1 + dx * dx + dy * dy);
                for (let c = 0; c < 3; c++) total[t + c] += color[s + c] * weight;
                total[t + 3] += weight;
            }
        }
    });
    cells.forEach((i, k) => { for (let c = 0; c < 3; c++) color[i * 3 + c] = total[k * 4 + c] / total[k * 4 + 3]; });
}

// Erases a whole stroke from the page. Returns what was painted, to do it again quickly.
function eraseStroke(ctx, stroke, polished) {
    const { canvas } = ctx;
    return strokePieces(stroke, canvas).map(points => {
        const patch = healPiece(ctx, points, stroke.size * canvas.width / 2, polished);
        if (patch) ctx.drawImage(patch.image, patch.x, patch.y);
        return patch;
    }).filter(Boolean);
}

// Looks for small marks that stand on their own, away from all print. Returns { x, y, size }
// in fractions of the page (size: of its width). Nothing is erased here: the user decides.
function findSpots(page, polished) {
    const { width, height } = page;
    const { data } = page.getContext('2d').getImageData(0, 0, width, height);
    const unit = Math.max(1, Math.max(width, height) / 2500);
    const paper = polished ? 255 : paperLevel(data);

    // Marks in cells of a few pixels: 1 for gray, 2 for dark
    const cell = Math.max(2, Math.round(2 * unit));
    const cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
    const mark = new Uint8Array(cols * rows);
    for (let y = 0, p = 0; y < height; y++) {
        const row = Math.floor(y / cell) * cols;
        for (let x = 0; x < width; x++, p += 4) {
            const r = data[p], g = data[p + 1], b = data[p + 2];
            const high = Math.max(r, g, b), low = Math.min(r, g, b);
            const dark = 0.299 * r + 0.587 * g + 0.114 * b < paper * 0.5;
            if (!dark && !(high - low < 18 && high < paper * (polished ? 0.93 : 0.8))) continue;
            const c = row + Math.floor(x / cell);
            mark[c] = Math.max(mark[c], dark ? 2 : 1);
        }
    }

    // Marks close together belong together: a word, or a cluster of specks
    const joined = grow(mark, cols, rows, 3);
    const seen = new Uint8Array(mark.length);
    const groups = [], queue = [];
    for (let start = 0; start < mark.length; start++) {
        if (!joined[start] || seen[start]) continue;
        queue.length = 0;
        queue.push(start);
        seen[start] = 1;
        const group = { left: cols, right: 0, top: rows, bottom: 0, cells: [], dark: 0 };
        for (let k = 0; k < queue.length; k++) {
            const i = queue[k], x = i % cols, y = (i - x) / cols;
            if (mark[i]) {
                group.left = Math.min(group.left, x); group.right = Math.max(group.right, x);
                group.top = Math.min(group.top, y); group.bottom = Math.max(group.bottom, y);
                group.cells.push(i);
                if (mark[i] === 2) group.dark++;
            }
            [x > 0 && i - 1, x < cols - 1 && i + 1, i - cols, i + cols].forEach(n => {
                if (n === false || n < 0 || n >= mark.length || !joined[n] || seen[n]) return;
                seen[n] = 1;
                queue.push(n);
            });
        }
        group.w = group.right - group.left + 1;
        group.h = group.bottom - group.top + 1;
        groups.push(group);
    }

    // A speck, or a larger blot without any holes: nothing that could be a letter, a dash or a colon
    const isBlot = g => {
        const middle = Math.round((g.top + g.bottom) / 2) * cols + Math.round((g.left + g.right) / 2);
        return Math.max(g.w, g.h) <= 45 && Math.max(g.w, g.h) <= Math.min(g.w, g.h) * 1.6
            && g.cells.length > g.w * g.h * 0.65 && mark[middle] > 0;
    };
    const isSmall = g => isBlot(g) || (Math.max(g.w, g.h) <= 9 && g.w <= g.h * 2.2 + 1);
    const isColon = g => {
        const lines = new Set(g.cells.map(i => Math.floor(i / cols)));
        return g.h >= 5 && g.h >= g.w * 1.6 && lines.size < g.h;
    };
    const print = groups.filter(g => !isSmall(g));
    const gap = (a, b) => Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom);
    return groups
        .filter(g => isSmall(g) && !isColon(g) && (g.dark || g.cells.length > 2)
            // Close to print, small dots may belong to it; a blot larger than any full stop doesn't
            && print.every(p => gap(g, p) > (isBlot(g) && Math.min(g.w, g.h) >= 9 ? 3 : 14)))
        .map(g => ({
            x: (g.left + g.right + 1) / 2 * cell / width,
            y: (g.top + g.bottom + 1) / 2 * cell / height,
            size: (Math.hypot(g.w, g.h) + 3) * cell / width
        }));
}
