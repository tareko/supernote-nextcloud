/**
 * Supernote file format library — pure JS port of the .note/.mark container
 * parser and RATTA_RLE bitmap decoder (reference: supernotelib, Apache-2.0,
 * https://github.com/jya-dev/supernote-tool; verified pixel-exact against it).
 *
 * Works in the browser (ArrayBuffer in, canvas-ready RGBA out) and in node
 * (for tests).
 */
(function (root, factory) {
	if (typeof module === 'object' && module.exports) { module.exports = factory(); }
	else { root.SupernoteFormat = factory(); }
}(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	var MAGIC_NOTE = 'note';
	var MAGIC_MARK = 'mark';
	var SIGNATURE_OFFSET = 4;
	var SIGNATURE_RE = /^SN_FILE_VER_\d{8}$/;
	var LENGTH_FIELD_SIZE = 4;
	var ADDRESS_SIZE = 4;
	var PAGE_WIDTH_DEFAULT = 1404, PAGE_HEIGHT_DEFAULT = 1872;
	var PAGE_WIDTH_A5X2 = 1920, PAGE_HEIGHT_A5X2 = 2560;

	// ---- low-level readers ----
	function u32le(buf, off) {
		return buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24);
	}

	/** Read a block: [len:4LE][payload] at address; returns Uint8Array or null. */
	function block(buf, address) {
		if (!address || address <= 0 || address + 4 > buf.length) return null;
		var len = u32le(buf, address);
		if (len < 0 || address + 4 + len > buf.length) return null;
		return buf.subarray(address + 4, address + 4 + len);
	}

	/** Parse `<KEY:VALUE>` metadata into {key: value|value[]}. */
	function metaParams(bytes) {
		var s = '';
		for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
		var out = {};
		var re = /<([^:<>]+):([^<>]*)>/g, m;
		while ((m = re.exec(s))) {
			if (Object.prototype.hasOwnProperty.call(out, m[1])) {
				if (!Array.isArray(out[m[1]])) out[m[1]] = [out[m[1]]];
				out[m[1]].push(m[2]);
			} else {
				out[m[1]] = m[2];
			}
		}
		return out;
	}

	// ---- RATTA_RLE decoder (X2 color codes + compat) ----
	var CC = {
		BLACK: 0x61, BACKGROUND: 0x62, DARK_GRAY: 0x9d, GRAY: 0xc9, WHITE: 0x65,
		MARKER_BLACK: 0x66, MARKER_DARK_GRAY: 0x9e, MARKER_GRAY: 0xca,
		DARK_GRAY_COMPAT: 0x63, GRAY_COMPAT: 0x64,
	};
	var SPECIAL_LENGTH_MARKER = 0xff, SPECIAL_LENGTH = 0x4000, SPECIAL_LENGTH_FOR_BLANK = 0x400;

	/**
	 * Decode a RATTA_RLE layer to RGBA (Uint8ClampedArray, w*h*4).
	 * 0x62 (BACKGROUND) decodes to transparent — that's how layers composite.
	 */
	function decodeRattaRle(data, width, height, opts) {
		opts = opts || {};
		var w = width, h = height;
		if (opts.horizontal) { var t = w; w = h; h = t; }
		var out = new Uint8ClampedArray(w * h * 4); // zero = transparent

		var COLORS = {};
		COLORS[CC.BACKGROUND] = [0, 0, 0, 0]; // transparent — layers composite through it
		COLORS[CC.BLACK] = [0, 0, 0, 255];
		COLORS[CC.DARK_GRAY] = [157, 157, 157, 255];
		COLORS[CC.GRAY] = [201, 201, 201, 255];
		COLORS[CC.WHITE] = [254, 254, 254, 255];
		COLORS[CC.MARKER_BLACK] = [0, 0, 0, 255];
		COLORS[CC.MARKER_DARK_GRAY] = [157, 157, 157, 255];
		COLORS[CC.MARKER_GRAY] = [201, 201, 201, 255];
		COLORS[CC.DARK_GRAY_COMPAT] = [48, 48, 48, 255];
		COLORS[CC.GRAY_COMPAT] = [80, 80, 80, 255];

		var pos = 0; // pixel position
		function emit(code, length) {
			var c = COLORS[code];
			if (!c) {
				// unknown code: the Manta writes literal gray levels (0x00-0xff)
				// for anti-aliased ink — render the value as grayscale.
				c = [code, code, code, 255];
			}
			var end = Math.min(pos + length, w * h);
			for (var p = pos; p < end; p++) {
				out[p * 4] = c[0]; out[p * 4 + 1] = c[1]; out[p * 4 + 2] = c[2]; out[p * 4 + 3] = c[3];
			}
			pos += length;
		}

		var i = 0;
		var holderCode = -1, holderLen = -1, held = false;
		while (i + 1 < data.length) {
			var code = data[i++], length = data[i++];
			var pushed = false;
			if (held) {
				held = false;
				if (code === holderCode) {
					length = 1 + length + (((holderLen & 0x7f) + 1) << 7);
					emit(code, length);
					pushed = true;
				} else {
					emit(holderCode, ((holderLen & 0x7f) + 1) << 7);
				}
			}
			if (!pushed) {
				if (length === SPECIAL_LENGTH_MARKER) {
					emit(code, opts.allBlank ? SPECIAL_LENGTH_FOR_BLANK : SPECIAL_LENGTH);
				} else if (length & 0x80) {
					holderCode = code; holderLen = length; held = true;
				} else {
					emit(code, length + 1);
				}
			}
		}
		if (held) {
			// tail: pick the largest shift that still fits
			var gap = w * h - pos;
			var len = 0;
			for (var s = 7; s >= 0; s--) {
				var l = ((holderLen & 0x7f) + 1) << s;
				if (l <= gap) { len = l; break; }
			}
			if (len > 0) emit(holderCode, len);
		}
		return { width: w, height: h, rgba: out };
	}

	// ---- container parser ----
	/**
	 * Parse a .note or .mark file.
	 * Returns {type, width, height, pages:[{style, orientation, layers:[{name,
	 * protocol, bitmap:Uint8Array}]}], annotationJson (mark only)}.
	 */
	function parse(buf) {
		buf = new Uint8Array(buf);
		if (buf.length < 64) throw new Error('file too small');
		var type = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
		if (type !== MAGIC_NOTE && type !== MAGIC_MARK) throw new Error('not a Supernote file');
		var sig = '';
		for (var si = SIGNATURE_OFFSET; si < SIGNATURE_OFFSET + 24; si++) sig += String.fromCharCode(buf[si]);
		if (!SIGNATURE_RE.test(sig.slice(0, 20).replace(/_?\d{8}.*$/, function (m) { return m; }))) {
			// loose check: starts with SN_FILE_VER_
			if (sig.indexOf('SN_FILE_VER_') !== 0) throw new Error('unknown signature');
		}

		var footerAddr = u32le(buf, buf.length - ADDRESS_SIZE);
		var footer = metaParams(block(buf, footerAddr) || new Uint8Array(0));
		var headerAddr = footer.FILE_FEATURE ? parseInt(footer.FILE_FEATURE, 10) : 0;
		var header = metaParams(block(buf, headerAddr) || new Uint8Array(0));

		var width = PAGE_WIDTH_DEFAULT, height = PAGE_HEIGHT_DEFAULT;
		if (header.APPLY_EQUIPMENT === 'N5') { width = PAGE_WIDTH_A5X2; height = PAGE_HEIGHT_A5X2; }

		// mark files: first TLV payload after the magic is base64 JSON of
		// {page: [annotations]} with mupdfRectList in PDF coordinates.
		var annotationJson = null;
		if (type === MAGIC_MARK) {
			var firstLen = u32le(buf, 24);
			var first = buf.subarray(28, 28 + firstLen);
			try {
				var b64 = '';
				for (var bi = 0; bi < first.length; bi++) b64 += String.fromCharCode(first[bi]);
				if (typeof atob === 'function') {
					var bin = atob(b64);
					annotationJson = JSON.parse(bin);
				} else if (typeof Buffer !== 'undefined') {
					annotationJson = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
				}
			} catch (e) { /* no annotations payload */ }
		}

		// pages
		var pageKeys = [];
		Object.keys(footer).forEach(function (k) {
			if (/^PAGE/.test(k)) pageKeys.push(k);
		});
		pageKeys.sort(function (a, b) {
			return (parseInt(a.slice(4), 10) || 0) - (parseInt(b.slice(4), 10) || 0);
		});

		var LAYER_KEYS = { MAINLAYER: 0, LAYER1: 1, LAYER2: 2, LAYER3: 3, BGLAYER: 4 };
		var pages = pageKeys.map(function (pk) {
			var pageAddr = parseInt(footer[pk], 10);
			var p = metaParams(block(buf, pageAddr) || new Uint8Array(0));
			var layers = [];
			Object.keys(LAYER_KEYS).forEach(function (lk) {
				if (!p[lk]) return;
				var lmeta = metaParams(block(buf, parseInt(p[lk], 10)) || new Uint8Array(0));
				var bmAddr = lmeta.LAYERBITMAP ? parseInt(lmeta.LAYERBITMAP, 10) : 0;
				var bitmap = bmAddr ? block(buf, bmAddr) : null;
				layers.push({
					name: lk,
					protocol: lmeta.LAYERPROTOCOL || null,
					bitmap: bitmap,
				});
			});
			return {
				style: p.PAGESTYLE || null,
				orientation: p.ORIENTATION || null,
				layerSeq: p.LAYERSEQ || null,
				layers: layers,
			};
		});

		return {
			type: type,
			width: width,
			height: height,
			pages: pages,
			annotations: annotationJson,
		};
	}

	/** Decode + composite all layers of a page into one RGBA image. */
	function renderPage(notebook, pageIndex) {
		var page = notebook.pages[pageIndex];
		if (!page) throw new Error('no such page');
		var horizontal = /HORIZONTAL/i.test(String(page.orientation || ''));
		var w = notebook.width, h = notebook.height;
		if (horizontal) { var t = w; w = h; h = t; }

		var out = new Uint8ClampedArray(w * h * 4); // transparent base

		// composite order: reverse of LAYERSEQ (bottom-most first)
		var order = (page.layerSeq ? page.layerSeq.split(',') : ['BGLAYER', 'LAYER3', 'LAYER2', 'LAYER1', 'MAINLAYER']);
		var byName = {};
		page.layers.forEach(function (l) { byName[l.name] = l; });
		for (var oi = order.length - 1; oi >= 0; oi--) {
			var layer = byName[order[oi]];
			if (!layer || !layer.bitmap) continue;
			var isBg = layer.name === 'BGLAYER';
			var allBlank = isBg && page.style === 'style_white' && layer.bitmap.length <= 4;
			var img = decodeRattaRle(layer.bitmap, notebook.width, notebook.height, { horizontal: horizontal, allBlank: allBlank });
			// composite src-over
			for (var p = 0; p < w * h; p++) {
				var a = img.rgba[p * 4 + 3];
				if (a === 0) continue;
				var sa = a / 255, da = out[p * 4 + 3] / 255;
				var oa = sa + da * (1 - sa);
				if (oa === 0) continue;
				out[p * 4] = (img.rgba[p * 4] * sa + out[p * 4] * da * (1 - sa)) / oa;
				out[p * 4 + 1] = (img.rgba[p * 4 + 1] * sa + out[p * 4 + 1] * da * (1 - sa)) / oa;
				out[p * 4 + 2] = (img.rgba[p * 4 + 2] * sa + out[p * 4 + 2] * da * (1 - sa)) / oa;
				out[p * 4 + 3] = oa * 255;
			}
		}
		// white background for display (notebook paper)
		for (var q = 0; q < w * h; q++) {
			if (out[q * 4 + 3] < 255) {
				var alpha = out[q * 4 + 3] / 255;
				out[q * 4] = out[q * 4] * alpha + 255 * (1 - alpha);
				out[q * 4 + 1] = out[q * 4 + 1] * alpha + 255 * (1 - alpha);
				out[q * 4 + 2] = out[q * 4 + 2] * alpha + 255 * (1 - alpha);
				out[q * 4 + 3] = 255;
			}
		}
		return { width: w, height: h, rgba: out };
	}

	return {
		parse: parse,
		renderPage: renderPage,
		decodeRattaRle: decodeRattaRle,
	};
}));
