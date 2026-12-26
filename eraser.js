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
// polished tells whether its paper is pure white. Returns { image, x, y } to draw on the page.
function healPiece(ctx, points, radius, polished) {
    const page = ctx.canvas;
    const unit = Math.max(1, Math.max(page.width, page.height) / 2500);
    const xs = points.filter((_, i) => i % 2 === 0), ys = points.filter((_, i) => i % 2);
    const margin = Math.ceil(radius * 2 + 110 * unit); // enough to see a whole mark and what is around it
    const x0 = Math.max(0, Math.floor(Math.min(...xs) - margin)), y0 = Math.max(0, Math.floor(Math.min(...ys) - margin));
    const width = Math.min(page.width, Math.ceil(Math.max(...xs) + margin)) - x0;
    const height = Math.min(page.height, Math.ceil(Math.max(...ys) + margin)) - y0;
    if (width < 1 || height < 1) return null;
    const { data } = ctx.getImageData(x0, y0, width, height);
    const length = width * height;

    // The area under the brush
    const image = document.createElement('canvas');
    image.width = width;
    image.height = height;
    const draw = image.getContext('2d', { willReadFrequently: true });
    draw.lineCap = draw.lineJoin = 'round';
    draw.lineWidth = radius * 2;
    draw.beginPath();
    draw.moveTo(points[0] - x0, points[1] - y0);
    for (let i = 0; i < points.length; i += 2) draw.lineTo(points[i] - x0 + (points.length === 2 ? 0.01 : 0), points[i + 1] - y0);
    draw.stroke();
    const result = draw.getImageData(0, 0, width, height);
    const brush = new Uint8Array(length);
    for (let i = 0; i < length; i++) brush[i] = result.data[i * 4 + 3];

    // Ink, dirt and their gray fringes. The paper and the pale watermark are neither.
    const paper = polished ? 255 : paperLevel(data);
    const mark = new Uint8Array(length);
    for (let i = 0, p = 0; i < length; i++, p += 4) {
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const high = Math.max(r, g, b), low = Math.min(r, g, b);
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        if (luma < paper * 0.5 || high < paper * 0.75) mark[i] = 2;
        else if (high - low < 18 && low < paper * (polished ? 0.97 : 0.88)) mark[i] = 1;
    }

    // A mark mostly under the brush goes completely, also the part that sticks out, and so does
    // a round spot brushed in its middle. A mark that is only touched, such as a letter next to
    // a spot, stays as it is outside the brush.
    const take = new Uint8Array(length);
    const spot = Math.max(...[1, 2].map(least => takeMarks(mark, least, brush, take, width, height)));
    for (let i = 0; i < length; i++) if (mark[i] && brush[i] > 127) take[i] = 1;
    const reach = Math.round(2.5 * unit + Math.max(radius * 0.12, Math.min(spot * 0.35, 12 * unit)));
    // Ink that stays, with its own soft edge, is left alone
    const stays = grow(mark.map((level, i) => level === 2 && !take[i]), width, height, Math.round(2 * unit));
    // The gray shadow around a mark goes with it, however far it reaches
    spreadOver(take, i => mark[i] === 1 && !stays[i], width, height, Math.round(3 * unit + spot));
    const near = grow(take, width, height, reach);
    for (let i = 0; i < length; i++) if (stays[i] && brush[i] < 128) near[i] = 0;

    // What the clean surroundings suggest for every spot that has to be filled
    const fill = new Float32Array(length * 4);
    const hasMarks = take.includes(1);
    for (let i = 0, p = 0; i < length; i++, p += 4) {
        if (mark[i] || near[i] || (!hasMarks && brush[i])) continue;
        fill[p] = data[p];
        fill[p + 1] = data[p + 1];
        fill[p + 2] = data[p + 2];
        fill[p + 3] = 1;
    }
    if (!fillGaps(fill, width, height)) fill.fill(paper);
    const hole = hasMarks ? near : brush.map(value => value > 0);
    copyPattern(data, fill, hole, mark, width, height, Math.round(130 * unit));

    for (let i = 0, p = 0; i < length; i++, p += 4) {
        const low = Math.min(fill[p], fill[p + 1], fill[p + 2]), high = Math.max(fill[p], fill[p + 1], fill[p + 2]);
        const isPaper = high - low < 14;
        // On the watermark only the marks are filled in, so its pattern stays. Brushing where
        // there is no mark, over a pale stain for example, smooths everything under the brush.
        const alpha = near[i] ? 255 : isPaper || !hasMarks ? brush[i] : 0;
        const white = polished && isPaper && low > 225;
        for (let c = 0; c < 3; c++) result.data[p + c] = white ? 255 : fill[p + c];
        result.data[p + 3] = alpha;
    }
    draw.putImageData(result, 0, 0);
    return { image, x: x0, y: y0 };
}

// The brightness of the paper in a scan that isn't polished
function paperLevel(data) {
    const counts = new Uint32Array(256);
    for (let p = 0; p < data.length; p += 16) counts[Math.max(data[p], data[p + 1], data[p + 2])]++;
    let level = 255;
    for (let seen = counts[255]; level > 1 && seen < data.length / 16 * 0.2; seen += counts[level]) level--;
    return level;
}

// Adds the connected marks that the brush is meant for to take. Returns the radius of the
// largest round spot among them.
function takeMarks(mark, least, brush, take, width, height) {
    const seen = new Uint8Array(mark.length);
    const queue = [];
    let spot = 0;
    for (let start = 0; start < mark.length; start++) {
        if (seen[start] || mark[start] < least || brush[start] < 128) continue;
        queue.length = 0;
        queue.push(start);
        seen[start] = 1;
        let under = 0, cut = false, sumX = 0, sumY = 0;
        let left = width, right = 0, top = height, bottom = 0;
        for (let k = 0; k < queue.length; k++) {
            const i = queue[k], x = i % width, y = (i - x) / width;
            if (brush[i] > 127) under++;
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
        const round = size > w * h * 0.62 && Math.max(w, h) < Math.min(w, h) * 2.5;
        const middle = Math.round(sumY / size) * width + Math.round(sumX / size);
        if (under < size * 0.5 && !(round && under > size * 0.12 && brush[middle] > 127)) continue;
        queue.forEach(i => { take[i] = 1; });
        if (round) spot = Math.max(spot, Math.sqrt(size / Math.PI));
    }
    return spot;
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

// On the watermark, a smooth filling would show as a smudge. So take the pattern from the place
// nearby whose surroundings look most like those of the hole. Ink is never copied.
function copyPattern(data, fill, hole, mark, width, height, range) {
    const seen = new Uint8Array(hole.length);
    for (let start = 0; start < hole.length; start++) {
        if (!hole[start] || seen[start]) continue;
        const inside = [start], edge = new Set();
        seen[start] = 1;
        let colored = false;
        for (let k = 0; k < inside.length; k++) {
            const i = inside[k], x = i % width, y = (i - x) / width, p = i * 4;
            const low = Math.min(fill[p], fill[p + 1], fill[p + 2]), high = Math.max(fill[p], fill[p + 1], fill[p + 2]);
            if (high - low >= 14) colored = true;
            const next = [];
            if (x > 0) next.push(i - 1);
            if (x < width - 1) next.push(i + 1);
            if (y > 0) next.push(i - width);
            if (y < height - 1) next.push(i + width);
            next.forEach(n => {
                if (!hole[n]) edge.add(n);
                else if (!seen[n]) { seen[n] = 1; inside.push(n); }
            });
        }
        if (!colored) continue;

        // The clean pixels in a band around the hole have to match
        let band = new Set(edge), front = [...edge];
        for (let ring = 0; ring < 5; ring++) {
            const next = [];
            front.forEach(i => {
                const x = i % width;
                [x > 0 && i - 1, x < width - 1 && i + 1, i - width, i + width].forEach(n => {
                    if (n === false || n < 0 || n >= hole.length || hole[n] || band.has(n)) return;
                    band.add(n);
                    next.push(n);
                });
            });
            front = next;
        }
        const thin = (list, count) => list.filter((_, k) => k % Math.ceil(list.length / count) === 0);
        band = thin([...band].filter(i => !mark[i]), 240);
        const check = thin(inside, 200);
        if (band.length < 12) continue;

        const badness = (dx, dy, limit) => {
            const usable = i => {
                const x = i % width + dx, y = Math.floor(i / width) + dy;
                if (x < 0 || y < 0 || x >= width || y >= height) return -1;
                const from = y * width + x;
                return hole[from] || mark[from] === 2 ? -1 : from;
            };
            for (const i of check) if (usable(i) < 0) return Infinity;
            let sum = 0;
            for (const i of band) {
                const from = usable(i);
                if (from < 0) sum += 3 * 100 ** 2;
                else for (let c = 0; c < 3; c++) sum += (data[i * 4 + c] - data[from * 4 + c]) ** 2;
                if (sum > limit) return Infinity;
            }
            return sum;
        };
        let best = { sum: band.length * 3 * 75 ** 2 };
        const attempt = (dx, dy) => {
            const sum = badness(dx, dy, best.sum);
            if (sum < best.sum) best = { sum, dx, dy };
        };
        for (let dy = -range; dy <= range; dy += 3) for (let dx = -range; dx <= range; dx += 3) attempt(dx, dy);
        if (best.dx === undefined) continue;
        const { dx, dy } = best;
        for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) attempt(dx + x, dy + y);
        const offset = best.dy * width + best.dx;
        inside.forEach(i => {
            const from = i + offset;
            if (from < 0 || from >= hole.length || hole[from] || mark[from] === 2) return;
            for (let c = 0; c < 3; c++) fill[i * 4 + c] = data[from * 4 + c];
        });
    }
}

// Erases a whole stroke from the page
function eraseStroke(ctx, stroke, polished) {
    const { canvas } = ctx;
    strokePieces(stroke, canvas).forEach(points => {
        const patch = healPiece(ctx, points, stroke.size * canvas.width / 2, polished);
        if (patch) ctx.drawImage(patch.image, patch.x, patch.y);
    });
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
