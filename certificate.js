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
    const grid = inkGrid(pixels);
    const erase = new Uint8Array(grid.ink.length);
    markScanEdges(grid, erase);
    const inkLevel = findInkLevel(pixels, grid, erase);
    const removed = markSmudges(grid, erase, inkLevel);
    eraseCells(pixels, grid, erase);
    deepenInk(pixels, inkLevel);
    sharpen(pixels, 0.3);

    ctx.putImageData(pixels, 0, 0);
    return { canvas, removed };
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
    const print = around(shapes.filter(s => s && s.solid && !isBlob(s)));
    shapes.forEach(s => {
        if (!s || !s.solid || !print || !isBlob(s)) return;
        s.hole = s.right < print.left || s.left > print.right || s.bottom < print.top || s.top > print.bottom;
        if (s.hole) s.solid = false;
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
        && (!besidePrint[id] || s.hole || (s.faint && s.size >= 15)));

    // Include the pale rim of each mark, but nothing of a neighbouring shape
    const RIM = 3;
    for (let i = 0; i < owner.length; i++) {
        if (!smudge[owner[i]]) continue;
        const x = i % cols, y = (i - x) / cols;
        for (let ny = Math.max(0, y - RIM); ny <= Math.min(rows - 1, y + RIM); ny++) {
            for (let nx = Math.max(0, x - RIM); nx <= Math.min(cols - 1, x + RIM); nx++) {
                const next = ny * cols + nx;
                if (!owner[next] || smudge[owner[next]]) erase[next] = 1;
            }
        }
    }
    return shapes.some((s, id) => smudge[id] && s.size > 3);
}

// Where the certificate's own print is on a cleaned scan, in pixels, or null for a blank page
function findPrint(canvas) {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const grid = inkGrid(pixels);
    const nothing = new Uint8Array(grid.ink.length);
    const { box } = findShapes(grid, nothing, findInkLevel(pixels, grid, nothing));
    return box && {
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
