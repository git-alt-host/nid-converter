// Cleans up a raw certificate scan: even white paper, dark ink, richer colors and no
// dark scan edges or smudges in the margins. Works on canvases only, so nothing here
// depends on the page around it.

const CLEAN_CELLS = 1000; // the scan is searched for marks on a grid this long

function cleanScan(scan) {
    const { width, height } = scan;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(scan, 0, 0);
    const pixels = ctx.getImageData(0, 0, width, height);

    evenLighting(pixels);
    const folds = liftFolds(pixels);
    const grid = inkGrid(pixels);
    const erase = new Uint8Array(grid.ink.length);
    markScanEdges(grid, erase);
    const inkLevel = findInkLevel(pixels, grid, erase);
    const removed = markSmudges(grid, erase, inkLevel);
    eraseCells(pixels, grid, erase);
    deepenInk(pixels, inkLevel);
    blackenText(pixels);
    enrichColors(pixels, 1.45);
    sharpen(pixels, 0.3);

    ctx.putImageData(pixels, 0, 0);
    return { canvas, removed: removed || folds > 0 };
}

// ---- Lighting and paper color ----

// Divides every pixel by the color of the paper around it, which removes shadows,
// yellowed paper and color casts. Tiles without visible paper (inside the watermark,
// on a dark scan edge) take the paper color of their neighbours.
function evenLighting({ data, width, height }) {
    const size = Math.max(8, Math.round(Math.max(width, height) / 45));
    const cols = Math.ceil(width / size), rows = Math.ceil(height / size);
    const tiles = [];
    for (let ty = 0; ty < rows; ty++) {
        for (let tx = 0; tx < cols; tx++) tiles.push(tilePaper(tx * size, ty * size));
    }

    // Average of the brightest quarter of a tile
    function tilePaper(x0, y0) {
        const x1 = Math.min(width, x0 + size), y1 = Math.min(height, y0 + size);
        const step = Math.max(1, Math.round(size / 30));
        const counts = new Uint32Array(256);
        let total = 0;
        const luma = p => (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
        for (let y = y0; y < y1; y += step) {
            for (let x = x0; x < x1; x += step) { counts[luma((y * width + x) * 4)]++; total++; }
        }
        let level = 255;
        for (let seen = counts[255]; seen < total / 4 && level > 0;) seen += counts[--level];
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = y0; y < y1; y += step) {
            for (let x = x0; x < x1; x += step) {
                const p = (y * width + x) * 4;
                if (luma(p) < level) continue;
                r += data[p]; g += data[p + 1]; b += data[p + 2]; n++;
            }
        }
        const light = Math.max(1, (0.299 * r + 0.587 * g + 0.114 * b) / n);
        return { r: r / n, g: g / n, b: b / n, light, red: r / n / light, blue: b / n / light };
    }

    // The paper is the tint that most of the bright tiles share
    const lights = tiles.map(t => t.light).sort((a, b) => a - b);
    const bright = lights[Math.floor(lights.length * 0.75)];
    const groups = new Map();
    tiles.filter(t => t.light > bright * 0.6).forEach(t => {
        const key = `${Math.round(t.red / 0.05)},${Math.round(t.blue / 0.05)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
    });
    const common = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    const mean = (list, key) => list.reduce((sum, t) => sum + t[key], 0) / list.length;
    const paper = { red: mean(common, 'red'), blue: mean(common, 'blue') };
    const isPaper = t => t.light > bright * 0.5
        && Math.abs(t.red - paper.red) < 0.05 && Math.abs(t.blue - paper.blue) < 0.05;

    // In a black and white scan a gray watermark looks just like shaded paper,
    // so there the whole page shares one paper color
    let colored = 0, checked = 0;
    for (let p = 0; p < data.length; p += 4 * 97) {
        checked++;
        if (Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]) > 24) colored++;
    }
    const whole = { r: mean(common, 'r'), g: mean(common, 'g'), b: mean(common, 'b') };
    let map = colored / checked < 0.002
        ? tiles.map(() => whole)
        : tiles.map(t => isPaper(t) ? t : null);

    const around = (list, i, reach) => {
        const x = i % cols, y = (i - x) / cols;
        const found = [];
        for (let ny = Math.max(0, y - reach); ny <= Math.min(rows - 1, y + reach); ny++) {
            for (let nx = Math.max(0, x - reach); nx <= Math.min(cols - 1, x + reach); nx++) {
                if (list[ny * cols + nx]) found.push(list[ny * cols + nx]);
            }
        }
        return found.length ? { r: mean(found, 'r'), g: mean(found, 'g'), b: mean(found, 'b') } : null;
    };
    if (!map.some(Boolean)) map = tiles.map(() => whole);
    while (map.some(t => !t)) {
        const known = map;
        map = known.map((t, i) => t || around(known, i, 1));
    }
    const rough = map;
    map = rough.map((_, i) => around(rough, i, 1));

    // Blend between tile centers, so no tile borders show
    const left = new Uint16Array(width), mixX = new Float32Array(width);
    for (let x = 0; x < width; x++) {
        const at = Math.min(cols - 1, Math.max(0, (x + 0.5) / size - 0.5));
        left[x] = Math.min(Math.max(0, cols - 2), Math.floor(at));
        mixX[x] = at - left[x];
    }
    const stepX = cols > 1 ? 1 : 0;
    ['r', 'g', 'b'].forEach((key, channel) => {
        const values = Float32Array.from(map, t => t[key]);
        const line = new Float32Array(cols);
        for (let y = 0; y < height; y++) {
            const at = Math.min(rows - 1, Math.max(0, (y + 0.5) / size - 0.5));
            const top = Math.min(Math.max(0, rows - 2), Math.floor(at));
            const below = Math.min(rows - 1, top + 1);
            for (let c = 0; c < cols; c++) {
                line[c] = values[top * cols + c] * (1 - at + top) + values[below * cols + c] * (at - top);
            }
            for (let x = 0, p = y * width * 4 + channel; x < width; x++, p += 4) {
                const c = left[x];
                data[p] = data[p] * 255 / (line[c] + (line[c + stepX] - line[c]) * mixX[x]);
            }
        }
    });
}

// ---- Folds and shadow lines across the page ----

// Finds lines that run from one end of the scan to the other, nearly upright or level:
// folds, creases and the shadow of a paper edge. Printed boxes, rules and underlines end
// before the paper does, so they don't count. Returns { upright, middle, slope } in cells,
// where a line is at middle + slope * (distance along the page from its center).
function findFolds({ cols, rows, ink }) {
    const folds = [];
    [true, false].forEach(upright => {
        const across = upright ? cols : rows, along = upright ? rows : cols;
        const at = upright ? (u, v) => ink[v * cols + u] : (u, v) => ink[u * cols + v];
        const value = (u, v) => u < 0 || u >= across ? 1 : at(u, v);

        // Spots that are darker than what lies on both sides of them
        const steps = Math.floor(along / 2);
        const ridge = new Uint8Array(across * steps);
        for (let n = 0; n < steps; n++) {
            for (let u = 0; u < across; u++) {
                const here = at(u, n * 2);
                if (here > 0.96) continue;
                const dip = d => Math.min(value(u - d, n * 2), value(u + d, n * 2)) - here > 0.05;
                if (!dip(4) && !dip(12)) continue;
                for (let k = Math.max(0, u - 1); k <= Math.min(across - 1, u + 1); k++) ridge[n * across + k] = 1;
            }
        }

        const found = [];
        for (let slope = -0.06; slope <= 0.06; slope += 2 / along) {
            const hits = new Uint16Array(across);
            for (let n = 0; n < steps; n++) {
                const shift = Math.round(slope * (n * 2 - along / 2));
                for (let u = Math.max(0, -shift); u < Math.min(across, across - shift); u++) hits[u] += ridge[n * across + u + shift];
            }
            hits.forEach((count, middle) => { if (count > steps * 0.6) found.push({ upright, middle, slope, count }); });
        }
        found.sort((a, b) => b.count - a.count);
        const kept = [];
        found.forEach(fold => {
            if (kept.length >= 6 || kept.some(k => Math.abs(k.middle - fold.middle) < across * 0.03)) return;
            // Present all the way, up to both ends of the scan
            const parts = new Array(10).fill(0);
            for (let n = 0; n < steps; n++) {
                const u = Math.round(fold.middle + fold.slope * (n * 2 - along / 2));
                if (u >= 0 && u < across && ridge[n * across + u]) parts[Math.min(9, Math.floor(n * 10 / steps))]++;
            }
            const share = parts.map(count => count / (steps / 10));
            const reaches = [0, steps - Math.ceil(steps * 0.025)].every(from => {
                let count = 0;
                for (let n = from; n < from + steps * 0.025 && n < steps; n++) {
                    const u = Math.round(fold.middle + fold.slope * (n * 2 - along / 2));
                    if (u >= 0 && u < across && ridge[n * across + u]) count++;
                }
                return count > steps * 0.025 * 0.4;
            });
            if (reaches && share.every(p => p > 0.25) && share[0] > 0.6 && share[9] > 0.6) kept.push(fold);
        });
        folds.push(...kept);
    });

    // Lines along three or four sides are a printed frame, not folds
    const sideOf = ({ upright, middle }) => {
        const at = middle / (upright ? cols : rows);
        return at < 0.12 ? (upright ? 'left' : 'top') : at > 0.88 ? (upright ? 'right' : 'bottom') : null;
    };
    const framed = new Set(folds.map(sideOf).filter(Boolean)).size >= 3;
    return framed ? folds.filter(fold => !sideOf(fold)) : folds;
}

// Takes folds out by undoing how much they darken the page: whatever is printed under
// them, such as the watermark, shows again. Text and pen strokes that cross a fold are
// much darker than the fold and are left as they are. Returns how many were taken out.
function liftFolds(pixels) {
    const { data, width, height } = pixels;
    const grid = inkGrid(pixels);
    const { cell } = grid;
    let lifted = 0;
    findFolds(grid).forEach(({ upright, middle, slope }) => {
        const across = upright ? width : height, along = upright ? height : width;
        const index = (u, v) => (upright ? v * width + u : u * width + v) * 4;
        const center = v => Math.round((middle + slope * (v / cell - along / cell / 2) + 0.5) * cell);
        const reach = 14 * cell;
        const size = reach * 2 + 1;

        // The fold is measured only where it crosses blank paper: bright on both sides,
        // with nothing but one smooth dip in between
        const blank = [];
        const line = new Float32Array(size);
        for (let v = 0; v < along; v += 2) {
            const from = center(v) - reach;
            for (let k = 0; k < size; k++) {
                const u = from + k;
                const p = u >= 0 && u < across ? index(u, v) : -1;
                line[k] = p < 0 ? 1 : Math.min(data[p], data[p + 1], data[p + 2]) / 255;
            }
            let low = 0;
            for (let k = 1; k < size; k++) if (line[k] < line[low]) low = k;
            if (Math.abs(low - reach) > cell * 5 || line[0] < 0.93 || line[size - 1] < 0.93) continue;
            let smooth = true;
            for (const way of [-1, 1]) {
                let highest = line[low];
                for (let k = low; k >= 0 && k < size && smooth; k += way) {
                    if (line[k] < highest - 0.08) smooth = false;
                    highest = Math.max(highest, line[k]);
                }
            }
            if (smooth) blank.push(v);
        }
        if (blank.length < Math.max(30, along * 0.02)) return; // too little to go by

        // Its darkness at each distance from the center, from the nearest blank places
        const stride = 12;
        const stations = Math.ceil(along / stride) + 1;
        const shade = new Float32Array(stations * size * 3).fill(1);
        const samples = new Array(25);
        let first = 0;
        for (let s = 0; s < stations; s++) {
            const v = s * stride;
            while (first + 25 < blank.length && blank[first + 25] - v < v - blank[first]) first++;
            const near = blank.slice(first, first + 25);
            for (let k = 0; k < size; k++) {
                for (let c = 0; c < 3; c++) {
                    near.forEach((place, i) => {
                        const u = center(place) + k - reach;
                        samples[i] = u >= 0 && u < across ? data[index(u, place) + c] : 255;
                    });
                    shade[(s * size + k) * 3 + c] = samples.sort((x, y) => x - y)[12] / 255;
                }
            }
        }

        lifted++;
        for (let v = 0; v < along; v++) {
            const s = Math.floor(v / stride), mix = v / stride - s;
            for (let k = 0; k < size; k++) {
                const u = center(v) + k - reach;
                if (u < 0 || u >= across) continue;
                const p = index(u, v);
                const here = (s * size + k) * 3, next = here + size * 3;
                const r = shade[here] + (shade[next] - shade[here]) * mix;
                const g = shade[here + 1] + (shade[next + 1] - shade[here + 1]) * mix;
                const b = shade[here + 2] + (shade[next + 2] - shade[here + 2]) * mix;
                if (Math.min(r, g, b) > 0.985) continue;
                const clean = [data[p] / Math.max(0.1, r), data[p + 1] / Math.max(0.1, g), data[p + 2] / Math.max(0.1, b)];
                // 0 for ink over the fold, 1 for the fold on paper or on the pale watermark
                const lift = Math.min(1, Math.max(0, (Math.max(...clean) / 255 - 0.5) / 0.2));
                const paper = Math.min(...clean) > 205; // what is left there is only grain
                for (let c = 0; c < 3; c++) {
                    data[p + c] += ((paper ? 255 : Math.min(255, clean[c])) - data[p + c]) * lift;
                }
            }
        }
    });
    return lifted;
}

// ---- Marks that don't belong to the certificate ----

// Shrinks the scan to cells holding their darkest value (0 = black, 1 = paper) and
// how colorful that spot is
function inkGrid({ data, width, height }) {
    const cell = Math.max(1, Math.round(Math.max(width, height) / CLEAN_CELLS));
    const cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
    const ink = new Float32Array(cols * rows).fill(1);
    const color = new Float32Array(cols * rows);
    for (let y = 0, p = 0; y < height; y++) {
        const row = Math.floor(y / cell) * cols;
        for (let x = 0; x < width; x++, p += 4) {
            const low = Math.min(data[p], data[p + 1], data[p + 2]) / 255;
            const i = row + Math.floor(x / cell);
            if (low < ink[i]) {
                ink[i] = low;
                color[i] = Math.max(data[p], data[p + 1], data[p + 2]) / 255 - low;
            }
        }
    }
    return { cell, cols, rows, ink, color };
}

// Marks dark areas at the edge of the scan: punch holes, folded corners and the
// scanner's own background. Pen strokes that reach the edge are thinner than
// that and stay.
function markScanEdges({ cols, rows, ink }, erase) {
    const THICK = 3; // cells on each side that must be dark as well
    const dark = (x, y) => x < 0 || y < 0 || x >= cols || y >= rows || ink[y * cols + x] < 0.75;
    const thick = (x, y) => {
        for (let dy = -THICK; dy <= THICK; dy++) {
            for (let dx = -THICK; dx <= THICK; dx++) if (!dark(x + dx, y + dy)) return false;
        }
        return true;
    };
    let front = [];
    const visit = (x, y, test) => {
        if (x < 0 || y < 0 || x >= cols || y >= rows || erase[y * cols + x] || !test(x, y)) return;
        erase[y * cols + x] = 1;
        front.push(y * cols + x);
    };
    const spread = (test) => {
        const from = front;
        front = [];
        from.forEach(i => {
            const x = i % cols, y = (i - x) / cols;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) visit(x + dx, y + dy, test);
        });
    };
    const depth = Math.round(Math.max(cols, rows) * 0.01); // about 3 mm on A4
    for (let d = 0; d < depth; d++) {
        for (let x = 0; x < cols; x++) { visit(x, d, thick); visit(x, rows - 1 - d, thick); }
        for (let y = 0; y < rows; y++) { visit(d, y, thick); visit(cols - 1 - d, y, thick); }
    }
    const core = [];
    while (front.length) {
        for (const i of front) core.push(i);
        spread(thick);
    }
    // Grow back to the real outline, then over the soft shadow around it
    front = core;
    for (let n = 0; n < THICK * 3; n++) spread((x, y) => ink[y * cols + x] < 0.95);

    // Thin dark lines all along an edge are the rim of the paper
    const sides = [
        [cols, (n, d) => d * cols + n], [cols, (n, d) => (rows - 1 - d) * cols + n],
        [rows, (n, d) => n * cols + d], [rows, (n, d) => n * cols + cols - 1 - d]
    ];
    sides.forEach(([length, at]) => {
        let last = -1;
        for (let d = 0; d < depth; d++) {
            let count = 0;
            for (let n = 0; n < length; n++) if (ink[at(n, d)] < 0.85) count++;
            if (count > length / 2) last = d;
        }
        for (let d = 0; d <= last + 1 && last >= 0; d++) {
            for (let n = 0; n < length; n++) erase[at(n, d)] = 1;
        }
    });
}

// How dark the printed text is, from 0 (black) to 1 (paper)
function findInkLevel({ data, width, height }, { cell, cols }, erase) {
    const counts = new Uint32Array(256);
    for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width; x += 2) {
            if (erase[Math.floor(y / cell) * cols + Math.floor(x / cell)]) continue;
            const p = (y * width + x) * 4;
            counts[(data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8]++;
        }
    }
    // Even a badly faded page has some text, so look among lighter pixels if need be
    const enough = width * height / 4 * 0.003;
    const total = [150, 175, 200].map(limit => counts.subarray(0, limit).reduce((a, b) => a + b, 0)).find(n => n > enough);
    if (!total) return 0.27; // almost no text: treat it as an average scan
    let level = 0;
    for (let seen = counts[0]; seen < total * 0.1; level++) seen += counts[level + 1];
    return level / 255;
}

// Finds every connected shape. Text, stamps and pen strokes are mostly as dark as the
// ink, or have a color; smudges are faint and gray all over, and dust is tiny.
function findShapes({ cols, rows, ink, color }, skip, inkLevel) {
    const darkEnough = inkLevel + (1 - inkLevel) * 0.25;
    const visible = inkLevel + (1 - inkLevel) * 0.73; // lighter than this is paper
    const owner = new Int32Array(ink.length); // number of the shape each cell belongs to
    const shapes = [null];
    const stack = [];
    for (let i = 0; i < ink.length; i++) {
        if (owner[i] || skip[i] || ink[i] >= visible) continue;
        const id = shapes.length;
        const s = { left: cols, right: 0, top: rows, bottom: 0, cells: 0, dark: 0, color: 0 };
        owner[i] = id;
        stack.push(i);
        while (stack.length) {
            const c = stack.pop();
            const x = c % cols, y = (c - x) / cols;
            s.left = Math.min(s.left, x); s.right = Math.max(s.right, x);
            s.top = Math.min(s.top, y); s.bottom = Math.max(s.bottom, y);
            s.cells++;
            s.color += color[c];
            if (ink[c] < darkEnough) s.dark++;
            for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++) {
                for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++) {
                    const next = ny * cols + nx;
                    if (!owner[next] && !skip[next] && ink[next] < visible) { owner[next] = id; stack.push(next); }
                }
            }
        }
        s.size = Math.max(s.right - s.left, s.bottom - s.top) + 1;
        s.faint = s.dark < s.cells * 0.2 && s.color < s.cells * 0.25;
        s.solid = s.size > 3 && !s.faint;
        shapes.push(s);
    }

    // Small print can look faint too, above all in a small scan. Unlike a smudge, a word
    // fills most of its outline, and single letters stand in a row.
    const faint = shapes.filter(s => s && s.faint && s.size > 3);
    const inRow = (a, b) => (Math.abs(a.top - b.top) <= 1 || Math.abs(a.bottom - b.bottom) <= 1)
        && b.left - a.right < 30 && a.left - b.right < 30;
    faint.filter(s => s.size >= 15
        ? s.cells > (s.right - s.left + 1) * (s.bottom - s.top + 1) * 0.35
        : shapes.filter(other => other && other !== s && other.size > 3 && inRow(s, other)).length >= 3
    ).forEach(s => { s.faint = false; s.solid = true; });

    // A thick black blob near the edge with no print in line with it is a punch hole
    const around = list => list.length ? list.reduce((b, s) => ({
        left: Math.min(b.left, s.left), right: Math.max(b.right, s.right),
        top: Math.min(b.top, s.top), bottom: Math.max(b.bottom, s.bottom)
    })) : null;
    const isBlob = s => {
        const w = s.right - s.left + 1, h = s.bottom - s.top + 1;
        return Math.min(w, h) >= 8 && s.size <= 40 && s.cells > w * h * 0.55
            && s.dark > s.cells * 0.7 && s.color < s.cells * 0.15
            && (s.right < cols * 0.1 || s.left > cols * 0.9 || s.bottom < rows * 0.07 || s.top > rows * 0.93);
    };
    // A long thin gray line beside the print is the edge of the paper or a shadow
    const isStripe = s => {
        const w = s.right - s.left + 1, h = s.bottom - s.top + 1;
        return Math.max(w, h) >= Math.min(w, h) * 8 && s.color < s.cells * 0.25
            && (h > w ? h > rows * 0.06 : w > cols * 0.3);
    };
    // A tiny dark mark is dust or a scrap of such a line, if it is well away from all print
    const isScrap = s => s.size <= 6 && s.color < s.cells * 0.25;
    const print = around(shapes.filter(s => s && s.solid && !isBlob(s) && !isStripe(s) && !isScrap(s)));
    const sideOf = s => s.right < print.left + 2 ? 'left' : s.left > print.right - 2 ? 'right'
        : s.bottom < print.top + 2 ? 'top' : s.top > print.bottom - 2 ? 'bottom' : null;
    const strayed = print ? shapes.filter(s => s && s.solid && (isBlob(s) || isStripe(s)) && sideOf(s)) : [];
    const apart = s => s.right < print.left - 10 || s.left > print.right + 10
        || s.bottom < print.top - 10 || s.top > print.bottom + 10;
    if (print) shapes.forEach(s => { if (s && s.solid && isScrap(s) && apart(s)) { s.solid = false; s.faint = true; } });
    // Long lines on three or four sides are a printed frame
    const framed = new Set(strayed.filter(s => isStripe(s)
        && (s.bottom - s.top > rows * 0.5 || s.right - s.left > cols * 0.5)).map(sideOf)).size >= 3;
    strayed.forEach(s => {
        if (isBlob(s)) s.hole = true;
        else if (!framed) s.stripe = true;
        else return;
        s.solid = false;
    });

    // The certificate itself reaches as far as its solid shapes do
    return { owner, shapes, box: around(shapes.filter(s => s && s.solid)) };
}

// Marks smudges and dust in the margins. Anything between the text is left alone, and so
// is anything small next to print: it may be a full stop or the dot of a letter.
// Returns whether a visible mark was found.
function markSmudges(grid, erase, inkLevel) {
    const { cols, rows } = grid;
    const { owner, shapes, box } = findShapes(grid, erase, inkLevel);
    if (!box) return false;

    // Grow the solid shapes to find what lies close to them
    const NEAR = 10;
    let near = Uint8Array.from(owner, id => id && shapes[id].solid ? 1 : 0);
    [[1, cols], [cols, rows]].forEach(([step, length]) => {
        const grown = new Uint8Array(near.length);
        for (let i = 0; i < near.length; i++) {
            if (!near[i]) continue;
            const at = step === 1 ? i % cols : Math.floor(i / cols);
            for (let n = Math.max(-NEAR, -at); n <= Math.min(NEAR, length - 1 - at); n++) grown[i + n * step] = 1;
        }
        near = grown;
    });
    const besidePrint = new Uint8Array(shapes.length);
    owner.forEach((id, i) => { if (id && near[i]) besidePrint[id] = 1; });

    const bandX = cols * 0.04, bandY = rows * 0.04;
    const inMargin = s => s.left < box.left || s.right > box.right || s.top < box.top || s.bottom > box.bottom
        || s.right < bandX || s.left > cols - bandX || s.bottom < bandY || s.top > rows - bandY;
    const smudge = shapes.map((s, id) => !!s && !s.solid && inMargin(s)
        && (!besidePrint[id] || s.hole || s.stripe || (s.faint && s.size >= 15)));

    // Include the pale rim of each mark, but nothing of a neighbouring shape. The shadow
    // beside a paper edge is wider.
    for (let i = 0; i < owner.length; i++) {
        if (!smudge[owner[i]]) continue;
        const x = i % cols, y = (i - x) / cols;
        const RIM = shapes[owner[i]].stripe ? 8 : 3;
        for (let ny = Math.max(0, y - RIM); ny <= Math.min(rows - 1, y + RIM); ny++) {
            for (let nx = Math.max(0, x - RIM); nx <= Math.min(cols - 1, x + RIM); nx++) {
                const next = ny * cols + nx;
                if (!owner[next] || smudge[owner[next]]) erase[next] = 1;
            }
        }
    }
    return shapes.some((s, id) => smudge[id] && s.size > 3);
}

// ---- The line of small print at the bottom ----

// Returns a copy of a cleaned scan without the last line ("This certificate is generated
// from…"), or null when there is no such line. Only the letters are erased: seals, stamps
// and signatures that run over the line stay whole. angle = rotation that levels the page.
function cutBottomLine(scan, angle) {
    const { width, height } = scan;
    const pixels = scan.getContext('2d').getImageData(0, 0, width, height);
    const grid = inkGrid(pixels);
    const { cols, rows, color } = grid;
    const erase = new Uint8Array(cols * rows);
    const { owner, shapes } = findShapes(grid, erase, findInkLevel(pixels, grid, erase));

    // Measure along the level page, whatever the tilt of the scan
    const sin = Math.sin(angle * Math.PI / 180), cos = Math.cos(angle * Math.PI / 180);
    const levelX = (x, y) => x * cos - y * sin, levelY = (x, y) => x * sin + y * cos;
    const list = shapes.filter(Boolean);
    list.forEach(s => {
        const x = (s.left + s.right) / 2, y = (s.top + s.bottom) / 2;
        s.x = levelX(x, y);
        s.y = levelY(x, y);
        s.w = s.right - s.left + 1;
        s.tint = s.color / s.cells;
        s.small = s.bottom - s.top + 1 <= rows * 0.016 + s.w * Math.abs(sin);
    });
    const solid = list.filter(s => s.solid);
    if (!solid.length) return null;
    const left = Math.min(...solid.map(s => s.x - s.w / 2)), right = Math.max(...solid.map(s => s.x + s.w / 2));
    const top = Math.min(...solid.map(s => s.y)), bottom = Math.max(...solid.map(s => s.y));

    // The lowest row that runs across the page without a break. Rows of stamps and names
    // have wide gaps in between; a gap in the line itself has a seal in it.
    const letters = solid.filter(s => s.small && s.y > top + (bottom - top) * 0.88);
    // How far each large shape reaches in one row. Its outline as a whole says little,
    // since a seal may overlap the watermark and form one shape with it.
    const bridgesAt = (y) => {
        const found = new Map();
        for (let x = 0; x < cols; x++) {
            // Cells of this level row on the tilted page
            const middle = Math.round((y - x * sin) / cos);
            for (let cy = Math.max(0, middle - 4); cy <= Math.min(rows - 1, middle + 4); cy++) {
                const id = owner[cy * cols + x];
                if (!id || shapes[id].small) continue;
                const at = levelX(x, cy), span = found.get(id);
                if (span) { span[0] = Math.min(span[0], at); span[1] = Math.max(span[1], at); }
                else found.set(id, [at, at]);
            }
        }
        return [...found.values()];
    };
    const rowAt = y => letters.filter(s => Math.abs(s.y - y) <= rows * 0.005).sort((a, b) => a.x - b.x);
    const width100 = (right - left) / 100;
    const covered = row => row.reduce((sum, s) => sum + s.w, 0);
    const isLine = (y) => {
        const row = rowAt(y);
        if (covered(row) < width100 * 25) return false;
        const bridges = bridgesAt(y);
        let end = row[0].x - row[0].w / 2;
        const start = end;
        for (const s of row) {
            const next = s.x - s.w / 2;
            if (next - end > width100 * 4) {
                // Whatever is not under a seal must still be short
                const hidden = bridges.reduce((sum, [from, to]) =>
                    sum + Math.max(0, Math.min(next, to) - Math.max(end, from)), 0);
                if (next - end - hidden > width100 * 4) return false;
            }
            end = Math.max(end, s.x + s.w / 2);
        }
        return end - start > width100 * 45;
    };
    const lowest = letters.map(s => s.y).sort((a, b) => b - a).find(isLine);
    if (lowest === undefined) return null;
    const best = letters.map(s => s.y).filter(y => y <= lowest && y > lowest - rows * 0.01)
        .reduce((a, b) => covered(rowAt(b)) > covered(rowAt(a)) ? b : a);
    const tints = rowAt(best).map(s => s.tint).sort((a, b) => a - b);
    const tint = tints[tints.length >> 1];

    const likeLine = value => Math.abs(value - tint) < 0.2;
    const reach = rows * 0.008;

    // A seal is never touched: every letter that lies within its outline, row by row,
    // stays as it is. Letters merged into a colored seal don't widen that outline.
    const spans = new Map(); // shape number: { row: [first, last] column }
    owner.forEach((id, i) => {
        if (!id || shapes[id].small || (!likeLine(shapes[id].tint) && likeLine(color[i]))) return;
        const x = i % cols, y = (i - x) / cols;
        if (!spans.has(id)) spans.set(id, new Map());
        const span = spans.get(id).get(y);
        if (span) span[1] = x;
        else spans.get(id).set(y, [x, x]);
    });
    const inSeal = (s) => {
        for (const seal of spans.values()) {
            for (let y = s.top; y <= s.bottom; y++) {
                const span = seal.get(y);
                if (span && s.right >= span[0] - 2 && s.left <= span[1] + 2) return true;
            }
        }
        return false;
    };
    const cut = shapes.map(s => !!s && s.small && Math.abs(s.y - best) <= reach && likeLine(s.tint) && !inSeal(s));

    // Full stops and commas of a stamp may have lost their color, so they go by what is near
    const nearKept = (x, y, distance, test) => {
        for (let ny = Math.max(0, y - distance); ny <= Math.min(rows - 1, y + distance); ny++) {
            for (let nx = Math.max(0, x - distance); nx <= Math.min(cols - 1, x + distance); nx++) {
                const id = owner[ny * cols + nx];
                if (id && !cut[id] && test(shapes[id])) return true;
            }
        }
        return false;
    };
    const isStamp = s => !s.faint && !likeLine(s.tint);
    shapes.forEach((s, id) => {
        if (cut[id] && s.size <= 6 && nearKept(Math.round((s.left + s.right) / 2), Math.round((s.top + s.bottom) / 2), 8, isStamp)) {
            cut[id] = false;
        }
    });

    const RIM = 2;
    owner.forEach((id, i) => {
        if (!cut[id]) return;
        const x = i % cols, y = (i - x) / cols;
        erase[i] = 1;
        for (let ny = Math.max(0, y - RIM); ny <= Math.min(rows - 1, y + RIM); ny++) {
            for (let nx = Math.max(0, x - RIM); nx <= Math.min(cols - 1, x + RIM); nx++) {
                const next = ny * cols + nx;
                if (!owner[next] && !erase[next] && !nearKept(nx, ny, RIM, () => true)) erase[next] = 1;
            }
        }
    });

    eraseCells(pixels, grid, erase);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d', { willReadFrequently: true }).putImageData(pixels, 0, 0);
    return canvas;
}

// Where the certificate's own print is on a cleaned scan, in pixels, or null for a blank page
function findPrint(canvas) {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const grid = inkGrid(pixels);
    const nothing = new Uint8Array(grid.ink.length);
    // Dust must not shift the page, and a dot of real print always has larger print beside it
    const print = findShapes(grid, nothing, findInkLevel(pixels, grid, nothing)).shapes.filter(s => s && s.solid && s.size > 5);
    const box = print.length > 0 && {
        left: Math.min(...print.map(s => s.left)), right: Math.max(...print.map(s => s.right)),
        top: Math.min(...print.map(s => s.top)), bottom: Math.max(...print.map(s => s.bottom))
    };
    return !box ? null : {
        x: box.left * grid.cell,
        y: box.top * grid.cell,
        w: (box.right - box.left + 1) * grid.cell,
        h: (box.bottom - box.top + 1) * grid.cell
    };
}

function eraseCells({ data, width, height }, { cell, cols }, erase) {
    for (let y = 0, p = 0; y < height; y++) {
        const row = Math.floor(y / cell) * cols;
        for (let x = 0; x < width; x++, p += 4) {
            if (erase[row + Math.floor(x / cell)]) data[p] = data[p + 1] = data[p + 2] = 255;
        }
    }
}

// ---- Ink, color and sharpness ----

// Brings the text of every scan to the same near-black and its paper to pure white.
// The same curve on each color makes washed-out seals and stamps richer too.
function deepenInk({ data }, inkLevel) {
    const black = Math.min(0.6, Math.max(0, inkLevel - 0.11));
    // Scans that are dark already need little of this
    const gamma = 1 + 0.25 * Math.min(1, Math.max(0, (inkLevel - 0.08) / 0.19));
    const curve = Uint8ClampedArray.from({ length: 256 }, (_, v) =>
        255 * Math.pow(Math.min(1, Math.max(0, (v / 255 - black) / (0.98 - black))), gamma));
    for (let p = 0; p < data.length; p += 4) {
        data[p] = curve[data[p]];
        data[p + 1] = curve[data[p + 1]];
        data[p + 2] = curve[data[p + 2]];
    }
}

// Makes text and lines in black ink properly black with a firm edge, so they read easily.
// A pixel counts as ink by where it lies between the darkest and lightest spots around it,
// which also brings out thin strokes. It only ever darkens, and leaves colored ink alone.
function blackenText({ data, width, height }) {
    const length = width * height;
    const luma = new Uint8Array(length);
    for (let i = 0, p = 0; i < length; i++, p += 4) {
        luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    const unit = Math.max(width, height) / 2500;
    const near = Math.max(1, Math.round(2 * unit)), wide = Math.max(2, Math.round(5 * unit));
    const darkest = spread(luma, width, height, near, false);
    const lightest = spread(luma, width, height, wide, true);
    const ramp = (value, from, to) => Math.min(1, Math.max(0, (value - from) / (to - from)));

    const source = data.slice();
    for (let y = near; y < height - near; y++) {
        for (let x = near; x < width - near; x++) {
            const i = y * width + x;
            // Inside a large black area, such as in a QR code, no paper is in sight
            const low = darkest[i], light = Math.max(lightest[i], 190), range = light - low;
            if (low > 165 || luma[i] > 200 || range < 50) continue;
            const ink = ramp((light - luma[i]) / range, 0.42, 0.78);
            if (!ink) continue;

            // The color of the ink here, mostly from its darkest pixels: a scanner leaves
            // thin color fringes on black text, which even out over a few pixels
            let r = 0, g = 0, b = 0, total = 0;
            for (let v = y - near; v <= y + near; v++) {
                for (let u = x - near; u <= x + near; u++) {
                    const k = v * width + u;
                    const weight = Math.max(0, low + range * 0.5 - luma[k]);
                    r += source[k * 4] * weight;
                    g += source[k * 4 + 1] * weight;
                    b += source[k * 4 + 2] * weight;
                    total += weight;
                }
            }
            if (!total) continue;
            const color = (Math.max(r, g, b) - Math.min(r, g, b)) / total;
            const amount = ink * (1 - ramp(color, 28, 55)) * (1 - ramp(low, 115, 165));
            const p = i * 4;
            for (let c = 0; c < 3; c++) data[p + c] = Math.min(source[p + c], luma[i]) * amount * (1 - 0.9 * amount) + source[p + c] * (1 - amount);
        }
    }
}

// The largest or smallest value within a square around each pixel
function spread(values, width, height, radius, largest) {
    const flip = largest ? 0 : 255; // the smallest value is the largest one of the negative
    const rows = new Uint8Array(values.length), out = new Uint8Array(values.length);
    for (let y = 0; y < height; y++) {
        const start = y * width;
        for (let x = 0; x < width; x++) {
            const to = start + Math.min(width - 1, x + radius);
            let best = 0;
            for (let k = start + Math.max(0, x - radius); k <= to; k++) {
                const value = values[k] ^ flip;
                if (value > best) best = value;
            }
            rows[start + x] = best;
        }
    }
    for (let y = 0; y < height; y++) {
        const start = y * width, to = Math.min(height - 1, y + radius);
        for (let v = Math.max(0, y - radius); v <= to; v++) {
            const row = v * width;
            for (let x = 0; x < width; x++) if (rows[row + x] > out[start + x]) out[start + x] = rows[row + x];
        }
    }
    if (flip) for (let i = 0; i < out.length; i++) out[i] ^= flip;
    return out;
}

// Strengthens colors around their own brightness. Paper, black text and other nearly
// gray pixels keep their color, so they don't pick up a tint.
function enrichColors({ data }, amount) {
    for (let p = 0; p < data.length; p += 4) {
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const strength = Math.max(r, g, b) - Math.min(r, g, b);
        if (strength < 16) continue;
        const gain = 1 + (amount - 1) * Math.min(1, (strength - 16) / 24);
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        data[p] = gray + (r - gray) * gain;
        data[p + 1] = gray + (g - gray) * gain;
        data[p + 2] = gray + (b - gray) * gain;
    }
}

function sharpen({ data, width, height }, amount) {
    const luma = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
        luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    const radius = Math.max(1, Math.round(Math.max(width, height) / 2500));
    for (let y = radius; y < height - radius; y++) {
        for (let x = radius; x < width - radius; x++) {
            const i = y * width + x;
            const around = (luma[i - radius] + luma[i + radius] + luma[i - radius * width] + luma[i + radius * width]) / 4;
            const detail = luma[i] - around;
            if (detail > -6 && detail < 6) continue; // paper grain
            data[i * 4] += detail * amount;
            data[i * 4 + 1] += detail * amount;
            data[i * 4 + 2] += detail * amount;
        }
    }
}

// ---- Direction of the text ----

// True when the lines of text run from top to bottom, as in a page scanned sideways.
// The tilt has to be known, since the rows of a tilted page run into each other.
function isSideways(scan, tilt) {
    const scale = Math.min(1, 800 / Math.max(scan.width, scan.height));
    const canvas = document.createElement('canvas');
    const w = canvas.width = Math.max(1, Math.round(scan.width * scale));
    const h = canvas.height = Math.max(1, Math.round(scan.height * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-tilt * Math.PI / 180);
    ctx.drawImage(scan, -w / 2, -h / 2, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const rows = new Float32Array(h), columns = new Float32Array(w);
    for (let y = 0, p = 0; y < h; y++) {
        for (let x = 0; x < w; x++, p += 4) {
            if (Math.max(data[p], data[p + 1], data[p + 2]) < 140) { rows[y]++; columns[x]++; }
        }
    }
    // Lines of text and the gaps between them make the ink count jump from row to row
    const jumps = list => list.reduce((sum, v, i) => i ? sum + (v - list[i - 1]) ** 2 : 0, 0);
    return jumps(columns) > jumps(rows);
}

// ---- From a scan to a page on the A4 sheet ----

const PAGE_LIMIT = 4200; // longest side of a straightened page
const PAGE_MARGIN = 40; // white left around the certificate, a little over 3 mm

const fullPageScale = ({ w, h }) => Math.min((A4_WIDTH - PAGE_MARGIN * 2) / w, (A4_HEIGHT - PAGE_MARGIN * 2) / h);

function quarterTurn(source) {
    const canvas = document.createElement('canvas');
    canvas.width = source.height;
    canvas.height = source.width;
    const ctx = canvas.getContext('2d');
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, 0, 0);
    return canvas;
}

// White space around a scan, so that turning it cuts nothing off
function withWhiteEdge(source) {
    const edge = Math.round(Math.max(source.width, source.height) * 0.06);
    const canvas = document.createElement('canvas');
    canvas.width = source.width + edge * 2;
    canvas.height = source.height + edge * 2;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, edge, edge);
    return canvas;
}

// Places the printed part of the page in the middle of the A4 sheet, at its real size
// where possible, so that nothing at the edges is lost
function fitCertificate(scan, clean, level) {
    const whole = { x: 0, y: 0, w: clean.width, h: clean.height };
    const straight = level === 0 ? clean : turnImage(clean, whole, level, Math.min(1, PAGE_LIMIT / Math.max(whole.w, whole.h)));
    const print = findPrint(straight) || { x: 0, y: 0, w: straight.width, h: straight.height };
    const ratio = whole.w / straight.width; // the straightened copy may be smaller
    const content = { x: print.x * ratio, y: print.y * ratio, w: print.w * ratio, h: print.h * ratio };
    let scale = fullPageScale(content);
    let top = (A4_HEIGHT - content.h * scale) / 2;

    // A scan in the shape of an A4 sheet shows the real size, and a short text stays at the top
    if (Math.abs(scan.height / scan.width / (A4_HEIGHT / A4_WIDTH) - 1) < 0.06) {
        scale = Math.min(scale, A4_HEIGHT / scan.height * 1.2);
        const length = content.h * scale;
        top = (A4_HEIGHT - length) / 2;
        if (length < A4_HEIGHT * 0.85) {
            const edge = (whole.h - scan.height) / 2;
            top = Math.min(Math.max((content.y - edge) * scale, PAGE_MARGIN), A4_HEIGHT - PAGE_MARGIN - length);
        }
    }
    const inset = {
        left: content.x / whole.w,
        top: content.y / whole.h,
        right: 1 - (content.x + content.w) / whole.w,
        bottom: 1 - (content.y + content.h) / whole.h
    };
    const base = {
        x: (A4_WIDTH - content.w * scale) / 2 - content.x * scale,
        y: top - content.y * scale,
        w: whole.w * scale,
        h: whole.h * scale
    };
    return { clean, base, inset };
}

// Cleans, straightens and places a scan. Returns the page as it came in and cleaned, with
// and without its bottom line, the rotation that makes it level, and short notes on what
// was done. cut is null if there is no bottom line.
function prepareScan(scan, findDirection) {
    const notes = [];
    let turned = false;
    let { canvas: clean, removed } = cleanScan(scan);
    const tilt = detectTilt(clean, { x: 0, y: 0, w: clean.width, h: clean.height }); // the same for a sideways page
    if (findDirection && isSideways(clean, tilt ?? 0)) {
        scan = quarterTurn(scan);
        clean = quarterTurn(clean);
        turned = true;
        notes.push('Turned upright');
    }
    const level = tilt === null || Math.abs(tilt) < 0.05 ? 0 : Number((-tilt).toFixed(1));
    const withoutLine = cutBottomLine(clean, level);

    if (tilt === null) notes.push('Check the tilt');
    else if (level) notes.push(`Straightened ${Math.abs(level)}°`);
    if (removed) notes.push('Margin marks removed');
    if (withoutLine) notes.push('Bottom line cut');
    return {
        original: withWhiteEdge(scan),
        whole: fitCertificate(scan, withWhiteEdge(clean), level),
        cut: withoutLine && fitCertificate(scan, withWhiteEdge(withoutLine), level),
        level, notes, turned, tiltFound: tilt !== null
    };
}
